import { randomUUID } from "node:crypto";
import api, { assumeTrustedRoute, getAppContext } from "@forge/api";
import { withLogContext } from "@forge-ahead/logging";
import { createWebDispatcher } from "@forge-ahead/rpc";
import { authenticate, installation } from "../adapters/jira/jira";
import { withJiraBudget } from "../adapters/jira/jira-budget";
import { bridgeAudit } from "../logging/audit";
import { logger } from "../logging/logging";
import { options } from "../rpc";
import type { Commands } from "../rpc/generated/contract";

const dispatcher = createWebDispatcher(options, { requireAudit: true });

type ActionContext = {
  installContext?: string;
  principal?: { accountId?: string };
  installation?: {
    ari: { installationId: string };
    contexts: { cloudId?: string; toString(): string }[];
  };
};

const jiraDocumentAri =
  /^ari:cloud:jira:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:issue\/[0-9]+$/i;

function commandParams(payload: unknown, cloudId: string, method: string) {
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
  // Let the dispatcher reject the missing document instead of looking up a
  // Source URL or issue key as an opaque document ID.
  if (
    method === "document.get" &&
    (typeof inputs["document"] !== "string" ||
      !jiraDocumentAri.test(inputs["document"]))
  )
    delete inputs["document"];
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

function warnFailure(method: string, code: number, stage: string) {
  try {
    logger.warn({ method, code, stage }, "workdown.scout.failed");
  } catch {
    // Diagnostics must not change the response.
  }
}

function success(method: string, result: unknown) {
  if (method === "docs.read") return { ok: true, text: result } as const;
  if (method === "workdown.export")
    return { ok: true, workdown: result } as const;
  if (method === "document.get")
    return {
      ok: true,
      ...(result as Commands["document.get"]["result"]),
    } as const;
  return { ok: true, status: result } as const;
}

export async function runReadAction(
  method:
    | "workdown.export"
    | "docs.read"
    | "exchange.status"
    | "publication.status"
    | "document.get"
    | "logs.list"
    | "connections.list",
  payload: unknown,
  context: ActionContext,
) {
  const requestId = randomUUID();
  return withLogContext({ operation: "scout", requestId }, () =>
    withJiraBudget(async () => {
      let stage = "context";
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
        stage = "input";
        const params = commandParams(payload, site.cloudId, method);
        if (!params) return deny(3, method);
        stage = "authentication";
        const verified = await authenticate(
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
          return deny(4, method);
        stage = "command";
        const result = await dispatcher.dispatch(
          { jsonrpc: "2.0", id: requestId, method, params },
          { installation: site, principal: verified.principal },
          bridgeAudit(site, accountId),
        );
        if ("error" in result) {
          if (result.error.code === -32001) return deny(5, method);
          warnFailure(method, result.error.code, stage);
          return { ok: false, code: result.error.code };
        }
        return success(method, result.result);
      } catch {
        warnFailure(method, -32603, stage);
        return { ok: false, code: -32603 };
      }
    }),
  );
}
