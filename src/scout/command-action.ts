import { randomUUID } from "node:crypto";
import api, { assumeTrustedRoute, getAppContext } from "@forge/api";
import { createWebDispatcher } from "@forge-ahead/rpc";
import { authenticate, installation } from "../adapters/jira/jira";
import { withJiraBudget } from "../adapters/jira/jira-budget";
import { bridgeAudit } from "../logging/audit";
import { logger } from "../logging/logging";
import { options } from "../rpc";

const dispatcher = createWebDispatcher(options, { requireAudit: true });

type ActionContext = {
  installContext?: string;
  principal?: { accountId?: string };
  installation?: {
    ari: { installationId: string };
    contexts: { cloudId?: string; toString(): string }[];
  };
};

function commandParams(payload: unknown, cloudId: string) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return {};
  const { context: pageContext, ...inputs } = payload as Record<
    string,
    unknown
  >;
  if (
    pageContext !== undefined &&
    (!pageContext ||
      typeof pageContext !== "object" ||
      ("cloudId" in pageContext && pageContext.cloudId !== cloudId))
  )
    return undefined;
  return inputs;
}

// Pre-dispatch refusals leave no audit event, so record only which gate fired.
// A fixed number, never an identity, ARI, or payload value.
function deny(gate: 1 | 2 | 3 | 4 | 5 | 6, method: string) {
  try {
    logger.warn({ gate, method }, "workdown.scout.denied");
  } catch {
    // Diagnostics must not change the refusal.
  }
  return { ok: false, code: -32001 } as const;
}

export async function runReadAction(
  method:
    | "workdown.export"
    | "exchange.status"
    | "publication.status"
    | "logs.list"
    | "connections.list",
  payload: unknown,
  context: ActionContext,
) {
  return withJiraBudget(async () => {
    try {
      const site = installation(context);
      const accountId = context.principal?.accountId;
      if (!site || typeof accountId !== "string" || !accountId.trim())
        return deny(1, method);
      if (context.installation) {
        if (
          context.installation.ari.installationId !==
          getAppContext().installationAri.installationId
        )
          return deny(2, method);
        // Match by the typed cloudId as well as the ARI string, which Forge may format differently.
        if (
          !context.installation.contexts.some(
            (entry) =>
              entry.cloudId === site.cloudId ||
              entry.toString() === context.installContext,
          )
        )
          return deny(6, method);
      }
      const params = commandParams(payload, site.cloudId);
      if (!params) return deny(3, method);
      const verified = await authenticate(
        (path, signal) =>
          api.asUser().requestJira(assumeTrustedRoute(`/rest/api/3/${path}`), {
            headers: { Accept: "application/json" },
            signal,
          }),
        site,
      );
      if (
        verified.kind !== "authenticated" ||
        verified.principal.accountId !== accountId
      )
        return deny(4, method);
      const result = await dispatcher.dispatch(
        { jsonrpc: "2.0", id: randomUUID(), method, params },
        { installation: site, principal: verified.principal },
        bridgeAudit(site, accountId),
      );
      if ("error" in result) {
        if (result.error.code === -32001) deny(5, method);
        return { ok: false, code: result.error.code };
      }
      return method === "workdown.export"
        ? { ok: true, workdown: result.result }
        : { ok: true, status: result.result };
    } catch {
      return { ok: false, code: -32603 };
    }
  });
}
