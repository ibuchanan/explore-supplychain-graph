import Resolver from "@forge/resolver";
import {
  defineResolvers,
  type ForgeResolverResponse,
} from "@forge-ahead/rpc/forge";
import { installation } from "../adapters/jira/jira";
import { presentReceivedBug } from "../exchange/received-workdown-resolver";
import { defineDiagnostics } from "../logging/log-resolver";
import {
  nativeOptions,
  refusal,
  refuseBeforeDispatch,
  requestsLoopback,
  withCommandInvocation,
} from "./native";

type Request = Parameters<Parameters<Resolver["define"]>[1]>[0];
type Invoke = (request: Request) => Promise<ForgeResolverResponse>;
type Binding = (
  method: string,
  invoke: Invoke,
) => (request: Request) => unknown;

const forbidden = { error: { code: -32001, message: "Forbidden" } };

/** Bind the Jira project page's own project, never one the browser names. */
const projectPage = (method: string, invoke: Invoke) => (request: Request) => {
  const projectId: unknown = request.context["extension"]?.project?.id;
  if (
    refuseBeforeDispatch("resolver", method, () =>
      typeof projectId === "string" ? undefined : refusal("binding"),
    )
  )
    return forbidden;
  const { payload } = request;
  const params =
    Object.getPrototypeOf(payload) === Object.prototype
      ? { ...payload, projectId }
      : payload;
  return invoke({ ...request, payload: params });
};

/** Present only a received Bug from a real Peer Connection. */
const receivedBugViewer =
  (method: string, invoke: Invoke) => async (request: Request) => {
    if (
      refuseBeforeDispatch("resolver", method, () =>
        requestsLoopback(request.payload) ? refusal("input") : undefined,
      )
    )
      return forbidden;
    const response = await invoke(request);
    return "result" in response
      ? presentReceivedBug(response.result)
      : response;
  };

const bindings: Partial<Record<string, Binding>> = {
  "bugSharing.get": projectPage,
  "bugSharing.set": projectPage,
  "document.get": receivedBugViewer,
};

const resolver = new Resolver();

defineResolvers(
  {
    define(method, invoke) {
      resolver.define(method, bindings[method]?.(method, invoke) ?? invoke);
    },
  },
  {
    ...nativeOptions("resolver"),
    installation(context) {
      if (!context || typeof context !== "object") return undefined;
      const site = installation(context);
      return "cloudId" in context && context.cloudId === site?.cloudId
        ? site
        : undefined;
    },
  },
);

defineDiagnostics(resolver);
const definitions = resolver.getDefinitions();
export const handler: typeof definitions = (...args) =>
  withCommandInvocation("resolver", () => definitions(...args));
