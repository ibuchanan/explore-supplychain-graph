import { randomUUID } from "node:crypto";
import { createWebDispatcher, type WebOptions } from "@forge-ahead/rpc";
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
import { readDocs } from "./docs";
import {
  remediationActions,
  remediationDescriptions,
} from "./generated/remediation";
import { inputValidators, outputValidators } from "./generated/validators.js";
import { webPolicy } from "./generated/web-policy";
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
      (await readLifecycle(connection))?.payload.record,
      connection,
      "incoming",
    ),
  outgoingRevision: async ({ connection }) => {
    const lifecycle = await readLifecycle(connection);
    return activePeer(lifecycle?.payload.record, connection, "outgoing")
      ? lifecycle?.revision
      : undefined;
  },
  sendPeer: sendPeerDelivery,
  incomingRevision: async ({ connection }) => {
    const lifecycle = await readLifecycle(connection);
    return activePeer(lifecycle?.payload.record, connection, "incoming")
      ? lifecycle?.revision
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
  Object.entries(webPolicy).map(([method, { execution }]) => [
    method,
    execution,
  ]),
);

export const options: WebOptions<CommandContext> = {
  catalog: document,
  webPolicy,
  handlers: {
    "workdown.export": exportWorkdown,
    "docs.read": readDocs,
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
  remediationActions,
  remediationDescriptions,
  remediation: ({ method, kind, entry }) =>
    method === "workdown.export"
      ? exportRemediation(
          kind === "forbidden" ? -32001 : -32602,
          false,
          entry === "invoke" ? "scout" : "rpc",
        )
      : undefined,
  // Every reviewed web Command is exposed in its reviewed mode.
  selection: () => selection,
  authorize: () => true,
  // The handler uses the same Jira-verified credential, never Forge impersonation.
  canActAsUser: (context) =>
    !!context.principal.authorization && !!context.principal.accountId,
};

/**
 * Commands the HTTP RPC webtrigger admits only for a Site Admin (Jira global
 * `ADMINISTER`). Handlers that also check Site Admin keep doing so.
 */
export const siteAdminCommands: ReadonlySet<string> = new Set([
  "workdown.export",
  "logs.list",
  "connections.invite",
  "connections.import",
  "connections.list",
  "connections.accept",
  "connections.revoke",
  "webhooks.get",
  "webhooks.set",
]);

/** Audit records any denial; operational logs distinguish permission outages. */
export const authorizeWebCommand: NonNullable<
  WebOptions<CommandContext>["authorize"]
> = async (method, _mode, { installation, principal }) => {
  if (!siteAdminCommands.has(method)) return true;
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

export const { dispatch, invoke: invokeCommand } = createWebDispatcher(options);
