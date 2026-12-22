import { randomUUID } from "node:crypto";
import api, { assumeTrustedRoute, getAppContext } from "@forge/api";
import { withLogContext } from "@forge-ahead/logging";
import { createWebDispatcher } from "@forge-ahead/rpc";
import {
  authenticate,
  type CommandContext,
  installation,
  readSourceJira,
} from "../adapters/jira/jira";
import { withJiraBudget } from "../adapters/jira/jira-budget";
import { commandErrors } from "../errors/command-errors";
import { bridgeAudit } from "../logging/audit";
import { logger } from "../logging/logging";
import { options } from "../rpc";
import type { Commands } from "../rpc/generated/contract";
import { exportRemediation } from "../workdown/export-remediation";
import { inferWorkdownProfile } from "../workdown/workdown";

const dispatcher = createWebDispatcher(options, { requireAudit: true });

type ActionContext = {
  installContext?: string;
  principal?: { accountId?: string };
  installation?: {
    ari: { installationId: string };
    contexts: { cloudId?: string; toString(): string }[];
  };
};

function installationGate(context: ActionContext, cloudId: string) {
  const trusted = context.installation;
  if (!trusted) return undefined;
  if (
    trusted.ari.installationId !==
    getAppContext().installationAri.installationId
  )
    return 2;
  // Match by cloud ID as well as the ARI string, which Forge may format differently.
  if (
    !trusted.contexts.some(
      (entry) =>
        entry.cloudId === cloudId ||
        entry.toString() === context.installContext,
    )
  )
    return 6;
  return undefined;
}

const jiraDocumentAri =
  /^ari:cloud:jira:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:issue\/[0-9]+$/i;

const issueReference = /^(?:[A-Z][A-Z0-9_]*-\d+|\d+)$/i;
const issueLink = /^https:\/\/[^/\\?#\s@]+\/browse\/([A-Z][A-Z0-9_]*-\d+)$/i;

async function localIssue(reference: unknown, context: CommandContext) {
  if (typeof reference !== "string") return undefined;
  const value = reference.trim();
  if (issueReference.test(value)) return value;
  const key = issueLink.exec(value)?.[1];
  if (!key) return undefined;
  try {
    const response = await readSourceJira(context, "serverInfo");
    if (!response.ok) return undefined;
    const { baseUrl } = await response.json();
    if (typeof baseUrl !== "string") return undefined;
    return new URL(baseUrl).origin === new URL(value).origin ? key : undefined;
  } catch {
    return undefined;
  }
}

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
  return gate === 5
    ? actionFailure(method, -32001)
    : ({ ok: false, code: -32001 } as const);
}

function warnFailure(method: string, code: number, stage: string) {
  try {
    logger.warn({ method, code, stage }, "workdown.scout.failed");
  } catch {
    // Diagnostics must not change the response.
  }
}

function actionFailure(method: string, code: number, transient = false) {
  const remediation =
    method === "workdown.export"
      ? exportRemediation(code, transient, "scout")
      : undefined;
  return { ok: false, code, ...(remediation && { remediation }) } as const;
}

async function preparePreview(
  params: Record<string, unknown>,
  context: CommandContext,
  read: { transient: boolean },
) {
  const method = "workdown.export";
  const issue =
    Object.keys(params).length === 1
      ? await localIssue(params["issue"], context)
      : undefined;
  if (!issue) {
    warnFailure(method, -32602, "preview");
    return actionFailure(method, -32602, read.transient);
  }
  const profile = await inferWorkdownProfile(issue, context);
  if ("error" in profile) {
    if (profile.error === "forbidden") return deny(5, method);
    const code = commandErrors[profile.error].code;
    warnFailure(method, code, "preview");
    return actionFailure(method, code, read.transient);
  }
  return { ok: true, params: { issue, profile: profile.value } } as const;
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
        const gate = installationGate(context, site.cloudId);
        if (gate) return deny(gate, method);
        stage = "input";
        let params = commandParams(payload, site.cloudId, method);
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
        const read = { transient: false };
        const commandContext: CommandContext = {
          installation: site,
          principal: verified.principal,
        };
        if (method === "workdown.export") {
          commandContext.onTransientJiraRead = () => {
            read.transient = true;
          };
          stage = "preview";
          const preview = await preparePreview(params, commandContext, read);
          if (!preview.ok) return preview;
          params = preview.params;
          read.transient = false;
        }
        stage = "command";
        const result = await dispatcher.dispatch(
          { jsonrpc: "2.0", id: requestId, method, params },
          commandContext,
          bridgeAudit(site, accountId),
        );
        if ("error" in result) {
          if (result.error.code === -32001) return deny(5, method);
          warnFailure(method, result.error.code, stage);
          return actionFailure(method, result.error.code, read.transient);
        }
        return success(method, result.result);
      } catch {
        warnFailure(method, -32603, stage);
        return { ok: false, code: -32603 };
      }
    }),
  );
}
