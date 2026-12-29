import { getAppContext } from "@forge/api";
import { installation } from "../adapters/jira/jira";
import { createAction } from "@forge-ahead/rpc/forge";
import type { Commands } from "../rpc/generated/contract";
import {
  nativeOptions,
  refusal,
  refuseBeforeDispatch,
  withCommandInvocation,
} from "../rpc/native";
import { exportRemediation } from "../workdown/export-remediation";

type ActionContext = {
  installContext?: string;
  principal?: { accountId?: string };
  installation?: {
    ari: { installationId: string };
    contexts: { cloudId?: string; toString(): string }[];
  };
};

type ReadMethod =
  | "workdown.export"
  | "docs.read"
  | "exchange.status"
  | "publication.status"
  | "document.get"
  | "logs.list"
  | "connections.list";

function installationMatches(context: ActionContext, cloudId: string) {
  const trusted = context.installation;
  return (
    !trusted ||
    (trusted.ari.installationId ===
      getAppContext().installationAri.installationId &&
      trusted.contexts.some(
        (entry) =>
          entry.cloudId === cloudId ||
          entry.toString() === context.installContext,
      ))
  );
}

function pageMatches(payload: unknown, cloudId: string): boolean {
  if (!payload || typeof payload !== "object" || !("context" in payload))
    return true;
  const page = payload.context;
  if (page === undefined) return true;
  if (!page || typeof page !== "object") return false;
  return !("cloudId" in page) || page.cloudId === cloudId;
}

function presentResult(method: ReadMethod, result: unknown) {
  if (method === "docs.read") return { ok: true, text: result };
  if (method === "workdown.export") return { ok: true, workdown: result };
  if (method === "document.get")
    return { ok: true, ...(result as Commands["document.get"]["result"]) };
  return { ok: true, status: result };
}

function hasCaller(context: ActionContext) {
  const accountId = context.principal?.accountId;
  return typeof accountId === "string" && Boolean(accountId.trim());
}

function scoutRefusal(payload: unknown, context: ActionContext) {
  const site = context && installation(context);
  if (!site) return refusal("installation");
  if (!hasCaller(context)) return refusal("identity");
  if (!installationMatches(context, site.cloudId))
    return refusal("installation");
  if (!pageMatches(payload, site.cloudId)) return refusal("input");
  return undefined;
}

/**
 * Bind one Scout action to a fixed read Command. `params` narrows the model's
 * input to what the Command may receive, before any check sees it.
 */
export function createReadAction(
  method: ReadMethod,
  params: (payload: unknown) => unknown = (payload) => payload,
) {
  const invoke = createAction(method, {
    ...nativeOptions("action"),
    installation: (context) =>
      context && typeof context === "object"
        ? installation(context)
        : undefined,
    present: (response) => {
      if ("error" in response) {
        const { code, data } = response.error;
        const remediation =
          data && typeof data === "object" && "remediation" in data
            ? data.remediation
            : method === "workdown.export" && code === -32602
              ? exportRemediation(code, false)
              : undefined;
        return { ok: false, code, ...(remediation ? { remediation } : {}) };
      }
      return presentResult(method, response.result);
    },
  });
  return (payload: unknown, context: ActionContext) =>
    withCommandInvocation("scout", async () => {
      const inputs = params(payload);
      if (
        refuseBeforeDispatch("action", method, () =>
          scoutRefusal(inputs, context),
        )
      )
        return { ok: false, code: -32001 } as const;
      return invoke(inputs ?? {}, context);
    });
}
