import { randomUUID } from "node:crypto";
import api, { assumeTrustedRoute, getAppContext } from "@forge/api";
import { createWebDispatcher } from "@forge-ahead/rpc";
import { authenticate, installation } from "../adapters/jira/jira";
import { withJiraBudget } from "../adapters/jira/jira-budget";
import { bridgeAudit } from "../logging/audit";
import { options } from "../rpc";

const dispatcher = createWebDispatcher(options, { requireAudit: true });

type ActionContext = {
  installContext?: string;
  principal?: { accountId?: string };
  installation?: {
    ari: { installationId: string };
    contexts: { toString(): string }[];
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
        return { ok: false, code: -32001 };
      if (
        context.installation &&
        (context.installation.ari.installationId !==
          getAppContext().installationAri.installationId ||
          !context.installation.contexts.some(
            (entry) => entry.toString() === context.installContext,
          ))
      )
        return { ok: false, code: -32001 };
      const params = commandParams(payload, site.cloudId);
      if (!params) return { ok: false, code: -32001 };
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
        return { ok: false, code: -32001 };
      const result = await dispatcher.dispatch(
        { jsonrpc: "2.0", id: randomUUID(), method, params },
        { installation: site, principal: verified.principal },
        bridgeAudit(site, accountId),
      );
      if ("error" in result) return { ok: false, code: result.error.code };
      return method === "workdown.export"
        ? { ok: true, workdown: result.result }
        : { ok: true, status: result.result };
    } catch {
      return { ok: false, code: -32603 };
    }
  });
}
