import { randomUUID } from "node:crypto";
import { err, ok } from "@forge-ahead/errors";
import {
  createReviewedDispatcher,
  type UserReader,
  type ReviewedOptions,
} from "@forge-ahead/rpc";
import type { CommandContext } from "../adapters/jira/jira";
import { isProjectAdmin, readSiteAdmin } from "../adapters/jira/jira";
import { dispatchPublication, ingestWorkdown } from "../adapters/twg/graph";
import { commandErrors } from "../errors/command-errors";
import { bugSharing } from "../exchange/bug-sharing";
import { createExchangeCommands } from "../exchange/exchange-commands";
import { rememberExchange } from "../exchange/exchange-registry";
import { exchangeStore } from "../exchange/exchange-storage";
import { sendPeerDelivery } from "../exchange/peer-delivery";
import { documentConcurrencyKey, enqueueRetry } from "../exchange/retry-queue";
import { backgroundLog, logger } from "../logging/logging";
import { listLogs } from "../logging/logs";
import { connectionCommands } from "../peer-connection/connection-commands";
import {
  activePeer,
  readLifecycle,
} from "../peer-connection/connection-storage";
import { webhookCommands } from "../publication/automation-webhook";
import { environmentType } from "../runtime-environment";
import { exportRemediation } from "../workdown/export-remediation";
import { exportWorkdown, generateSharedWorkdown } from "../workdown/workdown";
import { validateWorkdown } from "../workdown/workdown-validation";
import documents from "../generated/docs.json";
import { inputValidators, outputValidators } from "./generated/validators.js";
import { reviewedPolicy } from "./generated/reviewed-policy";
import document from "./openrpc.json";

export const exchange = createExchangeCommands({
  store: exchangeStore,
  remember: rememberExchange,
  environment: environmentType,
  generate: generateSharedWorkdown,
  generateBug: (issue, projectId, context) =>
    generateSharedWorkdown({ issue, profile: "jira-bug" }, context, projectId),
  isProjectAdmin,
  canReadIncoming: async ({ connection }) =>
    activePeer(
      await readLifecycle(connection),
      connection,
      "incoming",
      Date.now(),
    ),
  outgoingRevision: async ({ connection }) => {
    const lifecycle = await readLifecycle(connection);
    return activePeer(lifecycle, connection, "outgoing", Date.now())
      ? lifecycle.revision
      : undefined;
  },
  sendPeer: sendPeerDelivery,
  incomingRevision: async ({ connection }) => {
    const lifecycle = await readLifecycle(connection);
    return activePeer(lifecycle, connection, "incoming", Date.now())
      ? lifecycle.revision
      : undefined;
  },
  ingest: ingestWorkdown,
  notify: dispatchPublication,
  schedule: async (body, delayInSeconds) => {
    const handoffId = randomUUID();
    try {
      await enqueueRetry(
        { ...body, handoffId },
        {
          delayInSeconds,
          concurrencyKey: documentConcurrencyKey(
            body.connection,
            body.document,
          ),
        },
      );
    } catch (error) {
      backgroundLog(body.stage, "enqueue-unconfirmed", { handoffId });
      throw error;
    }
    backgroundLog(body.stage, "queued", { handoffId });
  },
  reportPublication: (stage, outcome) =>
    logger.info({ stage, outcome }, "workdown.publication"),
  reportPublicationSummary: (stage, outcome) =>
    logger.info({ stage, outcome }, "workdown.publication.summary"),
});

const selection = Object.fromEntries(
  Object.entries(reviewedPolicy).map(([method, { execution }]) => [
    method,
    execution,
  ]),
);

const bundledDocs = new Map(Object.entries(documents));

export const options: ReviewedOptions<CommandContext> = {
  catalog: document,
  handlers: {
    "workdown.export": exportWorkdown,
    "docs.read": async ({ path }: { path: string }) => {
      const text = bundledDocs.get(path);
      return text === undefined ? err("docs-not-found") : ok(text);
    },
    "exchange.start": exchange.start,
    "document.get": exchange.get,
    "publication.status": exchange.status,
    "exchange.status": exchange.sourceStatus,
    "logs.list": listLogs,
    "connections.invite": connectionCommands.invite,
    "connections.import": connectionCommands.import,
    "connections.list": connectionCommands.list,
    "connections.accept": connectionCommands.accept,
    "connections.revoke": connectionCommands.revoke,
    "webhooks.get": webhookCommands.get,
    "webhooks.set": webhookCommands.set,
    "bugSharing.get": bugSharing.get,
    "bugSharing.set": bugSharing.set,
  },
  inputValidators,
  outputValidators: {
    ...outputValidators,
    "workdown.export": (value) =>
      outputValidators["workdown.export"](value) && validateWorkdown(value),
  },
  errorCatalog: commandErrors,
  remediation: ({ method, kind, callPath }) =>
    method === "workdown.export"
      ? exportRemediation(
          kind === "forbidden" ? -32001 : -32602,
          false,
          callPath === "action" ? "scout" : "rpc",
        )
      : undefined,
  // Every reviewed Command is exposed in its reviewed mode on its declared paths.
  selection: () => selection,
  authorize: () => true,
  // The handler uses the same Jira-verified credential, never Forge impersonation.
  canActAsUser: (context) =>
    !!context.principal.authorization && !!context.principal.accountId,
};

/** Operational logs distinguish permission outages from Authority denials. */
export function loggedReader(reader: UserReader): UserReader {
  return async (path, signal) => {
    let status: number | undefined;
    try {
      const response = await reader(path, signal);
      status = response.status;
      return response;
    } finally {
      if (status !== 200)
        try {
          logger.warn(
            { stage: "authorization", reason: "unavailable" },
            "workdown.site-admin",
          );
        } catch {
          // Operational logging must not affect authorization.
        }
    }
  };
}

/**
 * The HTTP RPC webtrigger admits `workdown.export` only for a Site Admin (Jira
 * global `ADMINISTER`), while Scout lets any verified Jira user export.
 * Commands that require Site Admin on every entry point declare the
 * `jira:administer` Authority in the contract instead.
 */
export const authorizeWebCommand: NonNullable<
  ReviewedOptions<CommandContext>["authorize"]
> = async (method, _mode, { installation, principal }) => {
  if (method !== "workdown.export") return true;
  const allowed = await readSiteAdmin(
    principal.authorization,
    installation,
  ).catch(() => undefined);
  if (allowed === undefined)
    try {
      logger.warn(
        { stage: "authorization", reason: "unavailable", method },
        "workdown.site-admin",
      );
    } catch {
      // Operational logging must not affect authorization.
    }
  return allowed === true;
};

const web = createReviewedDispatcher(options);
export const { dispatch } = web;

/** Invoke a reviewed Command in process; pass the adapter's `callPath`. */
export const invokeCommand = (
  method: string,
  params: unknown,
  context: CommandContext,
  audit: Parameters<typeof web.invoke>[3],
  input: { reader?: UserReader; callPath: "resolver" | "action" },
) =>
  web.invoke(
    method,
    params,
    context,
    audit,
    input.reader ? { ...input, reader: loggedReader(input.reader) } : input,
  );
