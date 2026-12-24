import {
  createWebDispatcher,
  type OpenRpcDocument,
  type WebOptions,
} from "@forge-ahead/rpc";
import type { CommandContext } from "../adapters/jira/jira";
import { isProjectAdmin } from "../adapters/jira/jira";
import { dispatchPublication, ingestWorkdown } from "../adapters/twg/graph";
import { commandErrors } from "../errors/command-errors";
import { bugSharing } from "../exchange/bug-sharing";
import { createExchangeCommands } from "../exchange/exchange-commands";
import { rememberExchange } from "../exchange/exchange-registry";
import { exchangeStore } from "../exchange/exchange-storage";
import { sendPeerDelivery } from "../exchange/peer-delivery";
import { documentConcurrencyKey, enqueueRetry } from "../exchange/retry-queue";
import { logger } from "../logging/logging";
import { listLogs } from "../logging/logs";
import { connectionCommands } from "../peer-connection/connection-commands";
import {
  activePeer,
  readLifecycle,
} from "../peer-connection/connection-storage";
import { webhookCommands } from "../publication/automation-webhook";
import { environmentType } from "../runtime-environment";
import { exportWorkdown, generateWorkdown } from "../workdown/workdown";
import { validateWorkdown } from "../workdown/workdown-validation";
import { readDocs } from "./docs";
import { webPolicy } from "./generated/policy";
import { inputValidators, outputValidators } from "./generated/validators.js";
import document from "./openrpc.json";

export const exchange = createExchangeCommands({
  store: exchangeStore,
  remember: rememberExchange,
  environment: environmentType,
  generate: exportWorkdown,
  generateBug: (issue, projectId, context) =>
    generateWorkdown({ issue, profile: "jira-bug" }, context, projectId),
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
    await enqueueRetry(body, {
      delayInSeconds,
      concurrencyKey: documentConcurrencyKey(body.connection, body.document),
    });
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
  catalog: document as unknown as OpenRpcDocument,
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

/**
 * Web authorization from Site Admin status resolved during authentication.
 * Audit records every denial as `denied`, so an unknown status is also logged
 * to tell a permission outage from a non-admin caller.
 */
export const authorizeWebCommand: NonNullable<
  WebOptions<CommandContext>["authorize"]
> = (method, _mode, { principal }) => {
  if (!siteAdminCommands.has(method)) return true;
  if (principal.siteAdmin === "unknown")
    try {
      logger.warn(
        { stage: "authorization", reason: "unavailable", method },
        "workdown.site-admin",
      );
    } catch {
      // Operational logging must not affect authorization.
    }
  return principal.siteAdmin === true;
};

// The dependency's discovery projection drops numeric bounds. Restore the
// approved public contract only after its authenticated, validated discovery.
export function completeDiscovery(response: unknown): unknown {
  if (!response || typeof response !== "object" || !("result" in response))
    return response;
  const result = response.result;
  if (!result || typeof result !== "object" || !("openrpc" in result))
    return response;
  return {
    ...response,
    result: {
      ...document,
      methods: document.methods.map(
        ({ "x-forge-ahead": _policy, examples: _examples, ...method }) =>
          method,
      ),
    },
  };
}

export const dispatch = async (request: unknown, context: CommandContext) =>
  completeDiscovery(
    await createWebDispatcher(options, { requireAudit: true }).dispatch(
      request,
      context,
    ),
  ) as Awaited<
    ReturnType<
      ReturnType<typeof createWebDispatcher<CommandContext>>["dispatch"]
    >
  >;
