import Resolver from "@forge/resolver";
import { defineResolvers } from "@forge-ahead/rpc/forge";
import { installation } from "../adapters/jira/jira";
import { presentReceivedBug } from "../exchange/received-workdown-resolver";
import { logCommandRefusal } from "../logging/command-observation";
import { defineDiagnostics } from "../logging/log-resolver";
import { nativeOptions, withCommandInvocation } from "./native";

const forbidden = { error: { code: -32001, message: "Forbidden" } };
const resolver = new Resolver();

defineResolvers(
  {
    define(method, invoke) {
      if (method === "bugSharing.get" || method === "bugSharing.set") {
        resolver.define(method, ({ payload, context }) => {
          const startedAt = performance.now();
          const projectId: unknown = context["extension"]?.project?.id;
          if (typeof projectId !== "string") {
            logCommandRefusal("resolver", method, "binding", startedAt);
            return forbidden;
          }
          const params =
            Object.getPrototypeOf(payload) === Object.prototype
              ? { ...payload, projectId }
              : payload;
          return invoke({ payload: params, context });
        });
      } else if (method === "document.get") {
        resolver.define(method, async (request) => {
          const startedAt = performance.now();
          if (request.payload?.connection === "development-loopback") {
            logCommandRefusal("resolver", method, "input", startedAt);
            return forbidden;
          }
          const response = await invoke(request);
          return "result" in response
            ? presentReceivedBug(response.result)
            : response;
        });
      } else {
        resolver.define(method, invoke);
      }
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
