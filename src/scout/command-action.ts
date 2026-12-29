import { randomUUID } from "node:crypto";
import { getAppContext } from "@forge/api";
import { withLogContext } from "@forge-ahead/logging";
import {
  authenticate,
  type CommandContext,
  installation,
  readSourceJiraResult,
} from "../adapters/jira/jira";
import { withJiraBudget } from "../adapters/jira/jira-budget";
import { userJiraReader } from "../adapters/jira/jira-user-reader";
import { commandErrors } from "../errors/command-errors";
import { resolverAudit } from "../logging/audit";
import { logger } from "../logging/logging";
import { invokeCommand } from "../rpc";
import type { Commands } from "../rpc/generated/contract";
import { exportRemediation } from "../workdown/export-remediation";
import { inferWorkdownProfile } from "../workdown/workdown";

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
  if (typeof reference !== "string") return {};
  const value = reference.trim();
  if (issueReference.test(value)) return { issue: value };
  const key = issueLink.exec(value)?.[1];
  if (!key) return {};
  const response = await readSourceJiraResult(context, "serverInfo");
  if (response.isErr()) return { transient: response.error.transient };
  try {
    const { baseUrl } = response.value;
    if (typeof baseUrl !== "string") return {};
    return new URL(baseUrl).origin === new URL(value).origin
      ? { issue: key }
      : {};
  } catch {
    return {};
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

type ReadStage = "context" | "input" | "authentication" | "preview" | "command";

function warnFailure(method: string, code: number, stage: ReadStage) {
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

function suggestsRetry(data: unknown): boolean {
  if (!data || typeof data !== "object" || !("remediation" in data))
    return false;
  const { remediation } = data;
  return (
    !!remediation &&
    typeof remediation === "object" &&
    "action" in remediation &&
    remediation.action === "retry_later"
  );
}

async function preparePreview(
  params: Record<string, unknown>,
  context: CommandContext,
) {
  const method = "workdown.export";
  const { issue, transient } =
    Object.keys(params).length === 1
      ? await localIssue(params["issue"], context)
      : {};
  if (!issue) {
    warnFailure(method, -32602, "preview");
    return actionFailure(method, -32602, transient);
  }
  const profile = await inferWorkdownProfile(issue, context);
  if ("error" in profile) {
    const { error } = profile;
    const name = typeof error === "string" ? error : error.name;
    if (name === "forbidden") return deny(5, method);
    const code = commandErrors[name].code;
    warnFailure(method, code, "preview");
    return actionFailure(method, code, typeof error !== "string");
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

export const createReadAction =
  (invoke: typeof invokeCommand) =>
  async (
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
  ) => {
    const requestId = randomUUID();
    return withLogContext({ operation: "scout", requestId }, () =>
      withJiraBudget(async () => {
        let stage: ReadStage = "context";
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
          const verified = await authenticate(userJiraReader(), site);
          if (
            verified.kind !== "authenticated" ||
            verified.principal.accountId !== accountId
          )
            return deny(4, method);
          const commandContext: CommandContext = {
            installation: site,
            principal: verified.principal,
          };
          if (method === "workdown.export") {
            stage = "preview";
            const preview = await preparePreview(params, commandContext);
            if (!preview.ok) return preview;
            params = preview.params;
          }
          stage = "command";
          const result = await invoke(
            method,
            params,
            commandContext,
            resolverAudit(site, verified.principal),
            { reader: verified.reader, callPath: "action" },
          );
          if (!result.isOk()) {
            if (result.error.code === -32001) return deny(5, method);
            warnFailure(method, result.error.code, stage);
            return actionFailure(
              method,
              result.error.code,
              suggestsRetry(result.error.data),
            );
          }
          return success(method, result.value);
        } catch {
          warnFailure(method, -32603, stage);
          return { ok: false, code: -32603 };
        }
      }),
    );
  };

export const runReadAction = createReadAction(invokeCommand);
