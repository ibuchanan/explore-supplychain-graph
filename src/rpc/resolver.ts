import Resolver from "@forge/resolver";
import {
  defineResolvers,
  type ForgeResolverResponse,
} from "@forge-ahead/rpc/forge";
import { installation } from "../adapters/jira/jira";
import { defineDiagnostics } from "../peer-connection/diagnostics-resolver";
import type { Commands } from "./generated/contract";
import {
  nativeOptions,
  refusal,
  refuseBeforeDispatch,
  requestsLoopback,
  resolverError,
  withCommandInvocation,
} from "./native";
import { presentReceivedBug } from "./received-bug";

type Request = Parameters<Parameters<Resolver["define"]>[1]>[0];
type Invoke = (request: Request) => Promise<ForgeResolverResponse>;
type Binding = (
  method: string,
  invoke: Invoke,
) => (request: Request) => unknown;

/** Bind the Jira project page's own project, never one the browser names. */
const projectPage = (method: string, invoke: Invoke) => (request: Request) => {
  const projectId: unknown = request.context["extension"]?.project?.id;
  if (
    refuseBeforeDispatch("resolver", method, () =>
      typeof projectId === "string" ? undefined : refusal("binding"),
    )
  )
    return resolverError.forbidden;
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
      return resolverError.forbidden;
    const response = await invoke(request);
    // The library has already validated the result against the contract.
    return "result" in response
      ? presentReceivedBug(
          response.result as Commands["document.get"]["result"],
        )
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
