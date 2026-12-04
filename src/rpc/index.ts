import { getAppContext } from "@forge/api";
import { Queue } from "@forge/events";
import {
  createWebDispatcher,
  type OpenRpcDocument,
  type WebOptions,
} from "@forge-ahead/rpc";
import type { CommandContext } from "../adapters/jira/jira";
import { isProjectAdmin } from "../adapters/jira/jira";
import { dispatchPublication, ingestWorkdown } from "../adapters/twg/graph";
import { webhookCommands } from "../publication/automation-webhook";
import { connectionCommands } from "../peer-connection/connection-commands";
import { readLifecycle } from "../peer-connection/connection-storage";
import { commandErrors } from "../errors/command-errors";
import { createExchangeCommands } from "../exchange";
import { rememberExchange } from "../exchange/exchange-registry";
import { exchangeStore } from "../exchange-storage";
import { logger } from "../logging/logging";
import { listLogs } from "../logging/logs";
import { realPeerDeliveryEnabled } from "../peer-delivery-config";
import { activePeer, sendPeerDelivery } from "../peer-handshake";
import { exportWorkdown } from "../workdown/workdown";
import { validateWorkdown } from "../workdown/workdown-validation";
import { webPolicy } from "./generated/policy";
import { inputValidators, outputValidators } from "./generated/validators.js";
import document from "./openrpc.json";

const retryQueue = new Queue({ key: "workdown-retries" });
export const exchange = createExchangeCommands({
  store: exchangeStore,
  remember: rememberExchange,
  environment: () => {
    try {
      return getAppContext().environmentType;
    } catch {
      return "UNKNOWN";
    }
  },
  generate: exportWorkdown,
  isProjectAdmin,
  canReadIncoming: async ({ connection }) =>
    realPeerDeliveryEnabled() &&
    activePeer(
      (await readLifecycle(connection))?.payload.record,
      connection,
      "incoming",
    ),
  outgoingRevision: async ({ connection }) => {
    if (!realPeerDeliveryEnabled()) return;
    const lifecycle = await readLifecycle(connection);
    return activePeer(lifecycle?.payload.record, connection, "outgoing")
      ? lifecycle?.revision
      : undefined;
  },
  sendPeer: sendPeerDelivery,
  incomingRevision: async ({ connection }) => {
    if (!realPeerDeliveryEnabled()) return;
    const lifecycle = await readLifecycle(connection);
    return activePeer(lifecycle?.payload.record, connection, "incoming")
      ? lifecycle?.revision
      : undefined;
  },
  ingest: ingestWorkdown,
  notify: dispatchPublication,
  schedule: async (body, delayInSeconds) => {
    await retryQueue.push({
      body,
      delayInSeconds,
      concurrency: {
        key: JSON.stringify([body.connection, body.document]),
        limit: 1,
      },
    });
  },
  reportPublication: (stage, outcome) =>
    logger.info({ stage, outcome }, "workdown.publication"),
  reportPublicationSummary: (stage, outcome) =>
    logger.info({ stage, outcome }, "workdown.publication.summary"),
});

export const options: WebOptions<CommandContext> = {
  catalog: document as unknown as OpenRpcDocument,
  webPolicy,
  handlers: {
    "workdown.export": exportWorkdown,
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
  },
  inputValidators,
  outputValidators: {
    ...outputValidators,
    "workdown.export": (value) =>
      outputValidators["workdown.export"](value) && validateWorkdown(value),
  },
  errorCatalog: commandErrors,
  selection: () => ({
    "workdown.export": "asUser",
    "exchange.start": "asUser",
    "exchange.status": "asUser",
    "document.get": "asApp",
    "publication.status": "asApp",
    "logs.list": "asApp",
    "connections.invite": "asApp",
    "connections.import": "asApp",
    "connections.list": "asApp",
    "connections.accept": "asApp",
    "connections.revoke": "asApp",
    "webhooks.get": "asApp",
    "webhooks.set": "asApp",
  }),
  authorize: () => true,
  // The handler uses the same Jira-verified credential, never Forge impersonation.
  canActAsUser: (context) =>
    !!context.principal.authorization && !!context.principal.accountId,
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
