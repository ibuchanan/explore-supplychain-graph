import { randomUUID } from "node:crypto";
import api, { assumeTrustedRoute, getAppContext, webTrigger } from "@forge/api";
import Resolver from "@forge/resolver";
import { withLogContext } from "@forge-ahead/logging";
import { createWebDispatcher } from "@forge-ahead/rpc";
import { authenticateAdmin, installation } from "../adapters/jira/jira";
import { withJiraBudget } from "../adapters/jira/jira-budget";
import { peerEndpointHostname, peerEndpointIssue } from "../peer-handshake";
import { options } from "../rpc";
import type { Commands } from "../rpc/generated/contract";
import { bridgeAudit } from "./audit";
import { withOperationalLogs } from "./logging";
import { listLogs } from "./logs";

const resolver = new Resolver();
const peerCommands = [
  "connections.list",
  "connections.invite",
  "connections.import",
  "connections.accept",
  "connections.revoke",
] as const;
const dispatcher = createWebDispatcher(options, { requireAudit: true });

for (const method of [
  ...peerCommands,
  "connections.siteDetails",
  "diagnostics.peerEndpoint.inspect",
] as const) {
  resolver.define(method, async ({ payload, context }) => {
    const requestId = randomUUID();
    return withOperationalLogs(() =>
      withLogContext({ operation: "connection-resolver", requestId }, () =>
        withJiraBudget(async () => {
          try {
            const site = installation({
              installContext: context["installContext"],
            });
            const accountId: unknown = context["accountId"];
            if (
              !site ||
              site.cloudId !== context["cloudId"] ||
              typeof accountId !== "string" ||
              !accountId.trim()
            )
              return { ok: false, code: -32001 };
            const verified = await authenticateAdmin(
              (path, signal) =>
                api
                  .asUser()
                  .requestJira(assumeTrustedRoute(`/rest/api/3/${path}`), {
                    headers: { Accept: "application/json" },
                    signal,
                  }),
              site,
            );
            if (
              verified.kind !== "authenticated" ||
              verified.principal.accountId !== accountId
            )
              return { ok: false, code: -32001 };
            if (method === "connections.siteDetails") {
              return {
                ok: true,
                result: {
                  cloudId: site.cloudId,
                  environmentId: getAppContext().environmentAri.environmentId,
                },
              };
            }
            if (method === "diagnostics.peerEndpoint.inspect") {
              const runtime = getAppContext();
              const installationId = runtime.installationAri.installationId;
              if (
                runtime.environmentType !== "DEVELOPMENT" ||
                (runtime.installation &&
                  (runtime.installation.ari.installationId !== installationId ||
                    !runtime.installation.contexts.some(
                      ({ cloudId }) => cloudId === site.cloudId,
                    )))
              )
                return { ok: false, code: -32001 };
              const urls = await webTrigger.queryUrls("workdown-peer");
              return {
                ok: true,
                result: {
                  runtimeInstallationId: installationId,
                  endpoints: urls.map(({ url }) => ({
                    hostname: peerEndpointHostname(url) ?? null,
                    issue: peerEndpointIssue(url, installationId) ?? null,
                  })),
                },
              };
            }
            const result = await dispatcher.dispatch(
              { jsonrpc: "2.0", id: requestId, method, params: payload },
              { installation: site, principal: verified.principal },
              bridgeAudit(site, verified.principal.accountId),
            );
            return "error" in result
              ? { ok: false, code: result.error.code }
              : { ok: true, result: result.result };
          } catch {
            return { ok: false, code: -32603 };
          }
        }),
      ),
    );
  });
}
resolver.define<Commands["logs.list"]["params"]>(
  "logs.list",
  async ({ payload, context }) =>
    withJiraBudget(async () => {
      try {
        const site = installation({
          installContext: context["installContext"],
        });
        const accountId: unknown = context["accountId"];
        if (
          !site ||
          site.cloudId !== context["cloudId"] ||
          typeof accountId !== "string" ||
          !accountId.trim()
        )
          return { ok: false, error: "forbidden" };
        const result = await listLogs(payload, {
          installation: site,
          principal: {
            accountId,
            // Only business-owned Jira paths reach this reader; never browser URLs.
            authorization: (path, signal) =>
              api
                .asUser()
                .requestJira(assumeTrustedRoute(`/rest/api/3/${path}`), {
                  headers: { Accept: "application/json" },
                  signal,
                }),
          },
        });
        if (result.isOk()) return { ok: true, page: result.value };
        return {
          ok: false,
          error:
            result.error === "forbidden" || result.error === "invalid-params"
              ? result.error
              : "logs-unavailable",
        };
      } catch {
        return { ok: false, error: "logs-unavailable" };
      }
    }),
);
export const handler = resolver.getDefinitions();
