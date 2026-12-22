import { randomUUID } from "node:crypto";
import api, { assumeTrustedRoute, getAppContext, webTrigger } from "@forge/api";
import Resolver from "@forge/resolver";
import { withLogContext } from "@forge-ahead/logging";
import { createWebDispatcher } from "@forge-ahead/rpc";
import { authenticateAdmin, installation } from "../adapters/jira/jira";
import { withJiraBudget } from "../adapters/jira/jira-budget";
import {
  peerEndpointHostname,
  peerEndpointIssue,
} from "../peer-connection/peer-endpoint";
import { repairPeerEndpoint } from "../peer-connection/peer-endpoint-repair";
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

type DiagnosticMode = "inspection" | "repair";
type DiagnosticLog = (fields: Record<string, unknown>) => void;

async function runEndpointDiagnostic(
  mode: DiagnosticMode,
  runtime: ReturnType<typeof getAppContext>,
  cloudId: string,
  payload: unknown,
  setStage: (stage: string) => void,
  log: DiagnosticLog,
) {
  setStage("installation-context");
  const installationId = runtime.installationAri.installationId;
  if (
    runtime.installation &&
    (runtime.installation.ari.installationId !== installationId ||
      !runtime.installation.contexts.some(
        (context) => context.cloudId === cloudId,
      ))
  ) {
    log({ outcome: "denied" });
    return { ok: false, code: -32001 };
  }
  if (mode === "repair") {
    if (!runtime.installation) {
      log({ outcome: "denied" });
      return { ok: false, code: -32001 };
    }
    setStage("repair");
    return repairPeerEndpoint(installationId, payload, log);
  }
  setStage("query-urls");
  const urls = await webTrigger.queryUrls("workdown-peer");
  const endpoints = urls.map(({ url }) => ({
    hostname: peerEndpointHostname(url) ?? null,
    issue: peerEndpointIssue(url, installationId) ?? null,
  }));
  log({
    outcome: "completed",
    runtimeInstallationId: installationId,
    endpointCount: endpoints.length,
    endpoints: endpoints.slice(0, 10),
  });
  return {
    ok: true,
    result: { runtimeInstallationId: installationId, endpoints },
  };
}

for (const method of [
  ...peerCommands,
  "connections.siteDetails",
  "diagnostics.peerEndpoint.inspect",
  "diagnostics.peerEndpoint.repair",
] as const) {
  resolver.define(method, async ({ payload, context }) => {
    const requestId = randomUUID();
    const mode: DiagnosticMode | undefined =
      method === "diagnostics.peerEndpoint.repair"
        ? "repair"
        : method === "diagnostics.peerEndpoint.inspect"
          ? "inspection"
          : undefined;
    return withOperationalLogs(() =>
      withLogContext({ operation: "connection-resolver", requestId }, () =>
        withJiraBudget(async () => {
          let logInspection: DiagnosticLog | undefined;
          let inspectionStage = "resolver-context";
          try {
            const runtime = mode ? getAppContext() : undefined;
            if (runtime) {
              if (runtime.environmentType !== "DEVELOPMENT")
                return { ok: false, code: -32001 };
              logInspection = (fields) =>
                console.info(
                  JSON.stringify({
                    event: `workdown.connection.peer-endpoint-${mode}`,
                    requestId,
                    stage: inspectionStage,
                    ...fields,
                  }),
                );
              logInspection({ outcome: "started" });
            }
            const site = installation({
              installContext: context["installContext"],
            });
            const accountId: unknown = context["accountId"];
            if (
              !site ||
              site.cloudId !== context["cloudId"] ||
              typeof accountId !== "string" ||
              !accountId.trim()
            ) {
              logInspection?.({ outcome: "denied" });
              return { ok: false, code: -32001 };
            }
            inspectionStage = "jira-admin-check";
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
            ) {
              logInspection?.({ outcome: "denied" });
              return { ok: false, code: -32001 };
            }
            if (method === "connections.siteDetails") {
              return {
                ok: true,
                result: {
                  cloudId: site.cloudId,
                  environmentId: getAppContext().environmentAri.environmentId,
                },
              };
            }
            if (mode && runtime && logInspection) {
              return await runEndpointDiagnostic(
                mode,
                runtime,
                site.cloudId,
                payload,
                (stage) => {
                  inspectionStage = stage;
                },
                logInspection,
              );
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
            logInspection?.({ outcome: "failed" });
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
