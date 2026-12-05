import { getAppContext } from "@forge/api";
import { kvs } from "@forge/kvs";
import { graph } from "@forge/teamwork-graph";
import { err, ok, type Result } from "@forge-ahead/errors";
import { createForgeLogger } from "@forge-ahead/logging";
import { type Binding, exchangeDocumentKey } from "../../exchange";
import {
  type DeliveryFence,
  exchangeStore,
  recordGraphWrite,
} from "../../exchange-storage";
import { realPeerDeliveryEnabled } from "../../peer-delivery-config";
import { notifyAutomation } from "../../publication/automation-webhook";
import {
  createGraphPublisher,
  createPublicationDispatcher,
  type IngestionFailure,
} from "../../publication/publication";
import { classifyFailure } from "../../retry";
import { installation } from "../jira/jira";
import { createDeletionProbe } from "./twg-deletion-probe";

async function claimDeletion(document: string) {
  // The validated Jira ARI contains one slash, which Forge KVS keys disallow.
  const key = `workdown-deletion-probe:${document.replace("/", ":")}`;
  if ((await kvs.get(key)) !== undefined) return false;
  await kvs.set(key, true, { keyPolicy: "FAIL_IF_EXISTS" });
  return true;
}

// Not declared in the shipped manifest. Enable only for the approved disposable fixture.
export async function onDeletionProbe(
  _event: unknown,
  context: { installContext?: string },
) {
  const outcome = await createDeletionProbe({
    runtime: () => {
      const site = installation(context);
      if (!site) return undefined;
      const runtime = getAppContext();
      if (
        !runtime.installation?.contexts.some(
          ({ cloudId }) => cloudId === site.cloudId,
        )
      )
        return undefined;
      return { environment: runtime.environmentType, cloudId: site.cloudId };
    },
    target: () => process.env["WORKDOWN_DELETION_PROBE_DOCUMENT"],
    read: (cloudId, document) =>
      exchangeStore.read(
        exchangeDocumentKey(
          "destination",
          { cloudId, connection: "development-loopback" },
          document,
        ),
      ),
    connector: (cloudId) => kvs.get<string>(connectionKey(cloudId)),
    claim: claimDeletion,
    remove: (request) => graph.deleteObjectsByExternalId(request),
  })();
  logger.info({ outcome }, "workdown.graph.deletion-probe");
}

const logger = createForgeLogger({ name: "workdown", pretty: false });
const connectionKey = (cloudId: string) =>
  `workdown-graph:${cloudId}:development-loopback`;
export function createGraphConnectionHandler(deps: {
  environment: () => string;
  realPeerEnabled?: () => boolean;
  get: (key: string) => Promise<string | undefined>;
  set: (key: string, value: string) => Promise<void>;
  remove: (key: string) => Promise<void>;
  report?: (
    outcome:
      | "invalid-context"
      | "invalid-request"
      | "inactive-environment"
      | "binding-conflict"
      | "bound"
      | "deleted"
      | "deletion-ignored",
  ) => void;
}) {
  return async (
    request: { action?: unknown; connectionId?: unknown },
    context: { installContext?: string },
  ) => {
    const local = installation(context);
    if (!local) {
      deps.report?.("invalid-context");
      return { success: false };
    }
    if (deps.environment() !== "DEVELOPMENT" && !deps.realPeerEnabled?.()) {
      deps.report?.("inactive-environment");
      return { success: false };
    }
    if (
      typeof request.connectionId !== "string" ||
      !request.connectionId ||
      !["CREATED", "UPDATED", "DELETED"].includes(String(request.action))
    ) {
      deps.report?.("invalid-request");
      return { success: false };
    }
    const key = connectionKey(local.cloudId);
    const current = await deps.get(key);
    if (request.action === "DELETED") {
      if (current === request.connectionId) {
        await deps.remove(key);
        deps.report?.("deleted");
      } else deps.report?.("deletion-ignored");
    } else {
      if (current && current !== request.connectionId) {
        deps.report?.("binding-conflict");
        return { success: false };
      }
      await deps.set(key, request.connectionId);
      deps.report?.("bound");
    }
    return { success: true };
  };
}
export const onGraphConnectionChange = createGraphConnectionHandler({
  environment: () => getAppContext().environmentType,
  realPeerEnabled: realPeerDeliveryEnabled,
  get: (key) => kvs.get<string>(key),
  set: (key, value) => kvs.set(key, value),
  remove: (key) => kvs.delete(key),
  report: (outcome) =>
    logger.info(
      { stage: "graph-connection", outcome },
      "workdown.graph.connection",
    ),
});
const publisherDependencies: Parameters<typeof createGraphPublisher>[0] = {
  connectionId: async (binding: Binding) => {
    const runtime = getAppContext();
    if (
      binding.connection === "development-loopback"
        ? runtime.environmentType !== "DEVELOPMENT"
        : !realPeerDeliveryEnabled()
    ) {
      logger.info(
        {
          stage: "graph-binding",
          outcome: "inactive-environment-or-connection",
        },
        "workdown.graph.binding",
      );
      return undefined;
    }
    if (
      !runtime.installation?.contexts.some(
        (context) => context.cloudId === binding.cloudId,
      )
    ) {
      logger.info(
        {
          stage: "graph-binding",
          outcome: runtime.installation
            ? "installation-mismatch"
            : "installation-context-unavailable",
        },
        "workdown.graph.binding",
      );
      return undefined;
    }
    const connectionId = await kvs.get<string>(connectionKey(binding.cloudId));
    logger.info(
      {
        stage: "graph-binding",
        outcome: connectionId ? "bound" : "binding-unavailable",
      },
      "workdown.graph.binding",
    );
    return connectionId;
  },
  setObjects: (request) => graph.setObjects(request),
  report: ((outcome, details) =>
    logger.info(
      { stage: "graph-ingestion", outcome, ...details },
      "workdown.graph.ingestion",
    )) as NonNullable<Parameters<typeof createGraphPublisher>[0]["report"]>,
};
export async function ingestWorkdown(
  record: Parameters<ReturnType<typeof createGraphPublisher>>[0],
  binding: Binding,
  fence?: DeliveryFence,
): Promise<Result<void, IngestionFailure>> {
  let failure: IngestionFailure | undefined;
  let dispatchedConnector: string | undefined;
  const key = exchangeDocumentKey("destination", binding, record.document);
  const accepted = await createGraphPublisher({
    ...publisherDependencies,
    setObjects: async (request) => {
      if (fence) {
        await recordGraphWrite(key, request.connectionId, fence);
        dispatchedConnector = request.connectionId;
      }
      return graph.setObjects(request);
    },
    failure: (value) => {
      failure = value;
    },
  })(record, binding);
  if (!accepted) return err(failure ?? { kind: "unknown" });
  if (dispatchedConnector) {
    // Keep an ambiguous journal entry conservative without retrying an upsert
    // the provider already acknowledged.
    await recordGraphWrite(key, dispatchedConnector).catch(() => undefined);
  }
  return ok(undefined);
}
export async function removeWorkdownObject(
  connector: string,
  externalId: string,
): Promise<Result<void, IngestionFailure>> {
  const result = await graph.deleteObjectsByExternalId({
    objectType: "atlassian:document",
    connectionId: connector,
    externalIds: [externalId],
  });
  return result.success
    ? ok(undefined)
    : err(classifyFailure(result.originalError));
}

// Destination-local application handlers attach here; no HTTP receiver or
// Forge App Event is implied. External notification belongs to its own adapter.
export const dispatchPublication = createPublicationDispatcher([
  notifyAutomation,
]);
