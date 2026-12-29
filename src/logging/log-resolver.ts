import { randomUUID } from "node:crypto";
import { getAppContext, webTrigger } from "@forge/api";
import Resolver from "@forge/resolver";
import { withLogContext } from "@forge-ahead/logging";
import {
  authenticateAdmin,
  type Installation,
  installation,
} from "../adapters/jira/jira";
import { withJiraBudget } from "../adapters/jira/jira-budget";
import { userJiraReader } from "../adapters/jira/jira-user-reader";
import { commandErrors } from "../errors/command-errors";
import { listConnectionsForVerifiedAdmin } from "../peer-connection/connection-commands";
import {
  peerEndpointHostname,
  peerEndpointIssue,
} from "../peer-connection/peer-endpoint";
import { repairPeerEndpoint } from "../peer-connection/peer-endpoint-repair";
import { invokeCommand } from "../rpc";
import type { Commands } from "../rpc/generated/contract";
import { resolverAudit } from "./audit";
import { withOperationalLogs } from "./logging";

const peerCommands = [
  "connections.list",
  "connections.invite",
  "connections.import",
  "connections.accept",
  "connections.revoke",
] as const;

type DiagnosticMode = "inspection" | "repair";
type DiagnosticStage =
  | "resolver-context"
  | "jira-admin-check"
  | "installation-context"
  | "query-urls"
  | "repair";
type DiagnosticLog = (
  fields: Record<string, unknown> & { stage?: never },
) => void;

async function runEndpointDiagnostic(
  mode: DiagnosticMode,
  runtime: ReturnType<typeof getAppContext>,
  cloudId: string,
  payload: unknown,
  setStage: (stage: DiagnosticStage) => void,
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

function connectionSiteDetails(cloudId: string) {
  try {
    return {
      ok: true,
      result: {
        cloudId,
        environmentId: getAppContext().environmentAri.environmentId,
      },
    };
  } catch {
    return { ok: false, code: -32603 };
  }
}

async function connectionOverview(site: Installation) {
  const details = connectionSiteDetails(site.cloudId);
  const page = await listConnectionsForVerifiedAdmin({}, site);
  return {
    ok: true,
    result: {
      site: details,
      page:
        "error" in page
          ? {
              ok: false,
              code:
                page.error === "invalid-params"
                  ? -32602
                  : commandErrors[page.error].code,
            }
          : { ok: true, result: page.value },
    },
  };
}

function defineConnectionResolvers(
  resolver: Resolver,
  invoke: typeof invokeCommand,
) {
  for (const method of [
    ...peerCommands,
    "webhooks.get",
    "webhooks.set",
    "connections.overview",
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
            let inspectionStage: DiagnosticStage = "resolver-context";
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
                      ...fields,
                      stage: inspectionStage,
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
              const verified = await authenticateAdmin(userJiraReader(), site);
              if (
                verified.kind !== "authenticated" ||
                verified.principal.accountId !== accountId
              ) {
                logInspection?.({ outcome: "denied" });
                return { ok: false, code: -32001 };
              }
              if (method === "connections.overview")
                return await connectionOverview(site);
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
              const { principal, reader } = verified;
              const result = await invoke(
                method,
                payload,
                { installation: site, principal },
                resolverAudit(site, principal),
                { reader, callPath: "resolver" },
              );
              return result.isOk()
                ? { ok: true, result: result.value }
                : { ok: false, code: result.error.code };
            } catch {
              logInspection?.({ outcome: "failed" });
              return { ok: false, code: -32603 };
            }
          }),
        ),
      );
    });
  }
}

function logError(code: number) {
  if (code === -32001) return "forbidden";
  if (code === -32602) return "invalid-params";
  return "logs-unavailable";
}

export function createLogResolver(invoke: typeof invokeCommand) {
  const resolver = new Resolver();
  defineConnectionResolvers(resolver, invoke);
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
          const verified = await authenticateAdmin(userJiraReader(), site);
          if (verified.kind === "unavailable")
            return { ok: false, error: "logs-unavailable" };
          if (
            verified.kind !== "authenticated" ||
            verified.principal.accountId !== accountId
          )
            return { ok: false, error: "forbidden" };
          const { principal, reader } = verified;
          const result = await invoke(
            "logs.list",
            payload,
            { installation: site, principal },
            resolverAudit(site, principal),
            { reader, callPath: "resolver" },
          );
          if (result.isOk()) return { ok: true, page: result.value };
          return { ok: false, error: logError(result.error.code) };
        } catch {
          return { ok: false, error: "logs-unavailable" };
        }
      }),
  );
  return resolver.getDefinitions();
}

export const handler = createLogResolver(invokeCommand);
