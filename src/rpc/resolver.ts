import { randomUUID } from "node:crypto";
import api, { assumeTrustedRoute } from "@forge/api";
import Resolver from "@forge/resolver";
import { withLogContext } from "@forge-ahead/logging";
import { defineResolvers } from "@forge-ahead/rpc/forge";
import {
  assertJiraRelativePath,
  type CommandContext,
  installation,
} from "../adapters/jira/jira";
import { countJiraRequest, withJiraBudget } from "../adapters/jira/jira-budget";
import { userJiraReader } from "../adapters/jira/jira-user-reader";
import { presentReceivedBug } from "../exchange/received-workdown-resolver";
import { auditFor } from "../logging/audit";
import {
  commandObservation,
  logCommandRefusal,
} from "../logging/command-observation";
import { defineDiagnostics } from "../logging/log-resolver";
import { withOperationalLogs } from "../logging/logging";
import { loggedReader, options } from "./index";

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
    ...options,
    installation(context) {
      if (!context || typeof context !== "object") return undefined;
      const site = installation(context);
      return "cloudId" in context && context.cloudId === site?.cloudId
        ? site
        : undefined;
    },
    asUser() {
      const client = api.asUser();
      return {
        async requestJira(path, init) {
          const prefix = "/rest/api/3/";
          if (!path.startsWith(prefix))
            throw new TypeError("Unsupported Jira path");
          assertJiraRelativePath(path.slice(prefix.length));
          countJiraRequest();
          const response = await client.requestJira(assumeTrustedRoute(path), {
            method: "GET",
            redirect: "error",
            headers: { Accept: "application/json" },
            signal: init.signal ?? AbortSignal.timeout(10_000),
          });
          return response as unknown as Response;
        },
      };
    },
    wrap: loggedReader,
    context: (installation, { accountId }, callPath): CommandContext => ({
      installation,
      principal: { accountId, authorization: userJiraReader() },
      callPath,
    }),
    audit: auditFor({ callPath: "resolver" }),
    observe: commandObservation,
  },
);

defineDiagnostics(resolver);
const definitions = resolver.getDefinitions();
export const handler: typeof definitions = (...args) =>
  withOperationalLogs(() =>
    withLogContext(
      { operation: "connection-resolver", requestId: randomUUID() },
      () => withJiraBudget(() => definitions(...args)),
    ),
  );
