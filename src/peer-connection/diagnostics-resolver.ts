import { randomUUID } from "node:crypto";
import { getAppContext, webTrigger } from "@forge/api";
import type Resolver from "@forge/resolver";
import {
  authenticateAdmin,
  type Installation,
  installation,
} from "../adapters/jira/jira";
import { userJiraReader } from "../adapters/jira/jira-user-reader";
import { commandErrors } from "../errors/command-errors";
import { resolverError } from "../rpc/native";
import { listConnectionsForVerifiedAdmin } from "./connection-commands";
import { peerEndpointHostname, peerEndpointIssue } from "./peer-endpoint";
import { repairPeerEndpoint } from "./peer-endpoint-repair";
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

function nativeContext(context: Record<string, unknown>) {
  const installContext = context["installContext"];
  if (typeof installContext !== "string") return undefined;
  const site = installation({ installContext });
  const accountId = context["accountId"];
  if (
    !site ||
    site.cloudId !== context["cloudId"] ||
    typeof accountId !== "string" ||
    !accountId.trim()
  )
    return undefined;
  return { site, accountId };
}

async function verifyAdmin(site: Installation, accountId: string) {
  const verified = await authenticateAdmin(userJiraReader(), site);
  if (verified.kind === "unavailable") return "unavailable";
  if (
    verified.kind !== "authenticated" ||
    verified.principal.accountId !== accountId
  )
    return "denied";
  return "verified";
}

export function defineDiagnostics(resolver: Resolver) {
  // Replies in the library's resolver shape; `site` and `page` are Results.
  resolver.define("connections.overview", async ({ context }) => {
    const caller = nativeContext(context);
    if (!caller) return resolverError.forbidden;
    const result = await verifyAdmin(caller.site, caller.accountId).catch(
      () => "unavailable" as const,
    );
    if (result === "unavailable") return resolverError.identityUnavailable;
    if (result === "denied") return resolverError.forbidden;
    try {
      return await connectionOverview(caller.site);
    } catch {
      return resolverError.internal;
    }
  });
  for (const [method, mode] of [
    ["diagnostics.peerEndpoint.inspect", "inspection"],
    ["diagnostics.peerEndpoint.repair", "repair"],
  ] as const) {
    resolver.define(method, async ({ payload, context }) => {
      const requestId = randomUUID();
      let stage: DiagnosticStage = "resolver-context";
      const log: DiagnosticLog = (fields) =>
        console.info(
          JSON.stringify({
            event: `workdown.connection.peer-endpoint-${mode}`,
            requestId,
            ...fields,
            stage,
          }),
        );
      try {
        const runtime = getAppContext();
        if (runtime.environmentType !== "DEVELOPMENT")
          return { ok: false, code: -32001 };
        log({ outcome: "started" });
        const caller = nativeContext(context);
        if (!caller) {
          log({ outcome: "denied" });
          return { ok: false, code: -32001 };
        }
        stage = "jira-admin-check";
        if ((await verifyAdmin(caller.site, caller.accountId)) !== "verified") {
          log({ outcome: "denied" });
          return { ok: false, code: -32001 };
        }
        return await runEndpointDiagnostic(
          mode,
          runtime,
          caller.site.cloudId,
          payload,
          (next) => {
            stage = next;
          },
          log,
        );
      } catch {
        log({ outcome: "failed" });
        return { ok: false, code: -32603 };
      }
    });
  }
}
