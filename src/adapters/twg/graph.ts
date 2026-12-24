import { getAppContext } from "@forge/api";
import { kvs } from "@forge/kvs";
import { graph } from "@forge/teamwork-graph";
import { err, ok, type Result } from "@forge-ahead/errors";
import { createForgeLogger } from "@forge-ahead/logging";
import type { DeliveryFence } from "../../exchange/delivery-receipts";
import { pageLoopbackDocuments } from "../../exchange/exchange-registry";
import { exchangeStore } from "../../exchange/exchange-storage";
import { recordGraphWrite } from "../../exchange/graph-write-journal";
import {
  type Binding,
  exchangeDocumentKey,
  validRetainedDocument,
} from "../../exchange/retained-state";
import { classifyFailure, nativeRetry } from "../../exchange/retry";
import { enqueueRetry } from "../../exchange/retry-queue";
import { fail } from "../../exchange/retry-stage";
import { saveStage } from "../../exchange/stage-storage";
import { nextReplayDocument } from "../../exchange/withdrawal-inventory";
import {
  activePeer,
  pageConnections,
  readLifecycle,
} from "../../peer-connection/connection-storage";
import { uuid } from "../../peer-connection/peer-wire";
import { notifyAutomation } from "../../publication/automation-webhook";
import {
  createGraphPublisher,
  createPublicationDispatcher,
  type IngestionFailure,
} from "../../publication/publication";
import { installation } from "../jira/jira";
import { receivedWorkdownUrl } from "../jira/received-workdown-url";

const logger = createForgeLogger({ name: "workdown", pretty: false });
const connectionKey = (cloudId: string) =>
  `workdown-graph:${cloudId}:development-loopback`;
export function createGraphConnectionHandler(deps: {
  get: (key: string) => Promise<string | undefined>;
  set: (key: string, value: string) => Promise<void>;
  remove: (key: string) => Promise<void>;
  replay?: (cloudId: string, connector: string) => Promise<void>;
  report?: (
    outcome:
      | "invalid-context"
      | "invalid-request"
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
      if (!current || request.action === "CREATED")
        await deps.replay?.(local.cloudId, request.connectionId);
      deps.report?.("bound");
    }
    return { success: true };
  };
}
async function enqueueReplay(body: ReplayJob) {
  await enqueueRetry(
    { kind: "graph-replay", ...body },
    { concurrencyKey: `graph-replay:${body.cloudId}` },
  );
}

type ReplayJob = {
  cloudId: string;
  connector: string;
  phase?: "loopback" | "peers" | "inventory" | "document";
  cursor?: string;
  connection?: string;
  document?: string;
};

export const onGraphConnectionChange = createGraphConnectionHandler({
  replay: (cloudId, connector) => enqueueReplay({ cloudId, connector }),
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
      binding.connection === "development-loopback" &&
      runtime.environmentType !== "DEVELOPMENT"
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
async function checkReplayDispatch(
  binding: Binding,
  key: string,
  record: { updateSequenceNumber: number; revision?: string },
  connector: string,
  requested: string,
  fence?: DeliveryFence,
) {
  if (
    requested !== connector ||
    (await kvs.get(connectionKey(binding.cloudId))) !== connector
  )
    throw { kind: "unavailable" };
  if (fence) return;
  const latest = await exchangeStore.readProgress(key);
  if (
    latest?.updateSequenceNumber !== record.updateSequenceNumber ||
    latest.revision !== record.revision
  )
    throw { kind: "unavailable" };
}

export async function ingestWorkdown(
  record: Parameters<ReturnType<typeof createGraphPublisher>>[0],
  binding: Binding,
  fence?: DeliveryFence,
  replayConnector?: string,
): Promise<
  Result<{ connector: string; receivedBugViewer?: true }, IngestionFailure>
> {
  let failure: IngestionFailure | undefined;
  let dispatchedConnector: string | undefined;
  let receivedBugViewer: true | undefined;
  const key = exchangeDocumentKey("destination", binding, record.document);
  const accepted = await createGraphPublisher({
    ...publisherDependencies,
    receivedBugUrl:
      !replayConnector || record.graphProjection?.receivedBugViewer
        ? async (binding, document) => {
            const url = await receivedWorkdownUrl(binding, document);
            receivedBugViewer = true;
            return url;
          }
        : undefined,
    setObjects: async (request) => {
      if (replayConnector)
        await checkReplayDispatch(
          binding,
          key,
          record,
          replayConnector,
          request.connectionId,
          fence,
        );
      if (fence)
        await recordGraphWrite(
          key,
          request.connectionId,
          fence,
          replayConnector ? record.revision : undefined,
        );
      dispatchedConnector = request.connectionId;
      return graph.setObjects(request);
    },
    failure: (value) => {
      failure = value;
    },
  })(record, binding);
  if (!accepted || !dispatchedConnector)
    return err(failure ?? { kind: "unknown" });
  if (fence) {
    // Keep an ambiguous journal entry conservative without retrying an upsert
    // the provider already acknowledged.
    await recordGraphWrite(key, dispatchedConnector).catch(() => undefined);
  }
  return ok({
    connector: dispatchedConnector,
    ...(receivedBugViewer && { receivedBugViewer }),
  });
}

export async function consumeGraphReplay(
  body: Record<string, unknown>,
  cloudId: string,
  retryCount: number,
) {
  const { connector, phase, cursor, connection, document } = body;
  if (
    body["cloudId"] !== cloudId ||
    typeof connector !== "string" ||
    !connector ||
    (cursor !== undefined && typeof cursor !== "string")
  )
    return;
  const runtime = getAppContext();
  if (!runtime.installation?.contexts.some((site) => site.cloudId === cloudId))
    return;
  if ((await kvs.get(connectionKey(cloudId))) !== connector) return;
  const target = { cloudId, connector };
  const development = runtime.environmentType === "DEVELOPMENT";
  switch (phase) {
    case undefined:
    case "loopback":
      return scanLoopback(target, development, cursor);
    case "peers":
      return scanPeers(target, cursor);
    case "inventory":
    case "document":
      if (typeof connection !== "string") return;
      return replayCandidate(
        target,
        development,
        connection,
        phase,
        cursor,
        document,
        retryCount,
      );
  }
}

type ReplayTarget = Pick<ReplayJob, "cloudId" | "connector">;

async function scanLoopback(
  target: ReplayTarget,
  development: boolean,
  cursor?: string,
) {
  if (development) {
    const page = await pageLoopbackDocuments(target.cloudId, cursor);
    for (const document of page.documents)
      await enqueueReplay({
        ...target,
        phase: "document",
        connection: "development-loopback",
        document,
      });
    if (page.nextCursor && page.nextCursor !== cursor)
      return enqueueReplay({
        ...target,
        phase: "loopback",
        cursor: page.nextCursor,
      });
  }
  return enqueueReplay({ ...target, phase: "peers" });
}

async function scanPeers(target: ReplayTarget, cursor?: string) {
  const page = await pageConnections(10, cursor);
  for (const { value } of page.results)
    if (
      value &&
      uuid.test(value.connectionId) &&
      activePeer(value, value.connectionId, "incoming")
    )
      await enqueueReplay({
        ...target,
        phase: "inventory",
        connection: value.connectionId,
      });
  if (page.nextCursor && page.nextCursor !== cursor)
    await enqueueReplay({ ...target, phase: "peers", cursor: page.nextCursor });
}

async function scanInventory(
  target: ReplayTarget,
  binding: Binding,
  cursor?: string,
) {
  const item = await nextReplayDocument(binding, cursor);
  const job = { ...target, connection: binding.connection };
  if (item?.document)
    await enqueueReplay({ ...job, phase: "document", document: item.document });
  if (item?.next && item.next !== cursor)
    await enqueueReplay({ ...job, phase: "inventory", cursor: item.next });
}

async function replayCandidate(
  target: ReplayTarget,
  development: boolean,
  connection: string,
  phase: "inventory" | "document",
  cursor: string | undefined,
  document: unknown,
  retryCount: number,
) {
  const binding = { cloudId: target.cloudId, connection };
  const loopback = connection === "development-loopback";
  const fence = loopback ? undefined : await replayPeerFence(connection);
  if (loopback ? !development : !fence) return;
  if (phase === "inventory") {
    if (fence) return scanInventory(target, binding, cursor);
    return;
  }
  if (typeof document === "string")
    return replayDocument(
      binding,
      target.connector,
      document,
      retryCount,
      fence,
    );
}

async function replayPeerFence(connection: string) {
  if (!uuid.test(connection)) return;
  const lifecycle = await readLifecycle(connection);
  return lifecycle &&
    activePeer(lifecycle.payload.record, connection, "incoming")
    ? { connection, revision: lifecycle.revision }
    : undefined;
}

async function readReplayDocument(
  key: string,
  document: string,
  connector: string,
) {
  const progress = await exchangeStore.readProgress(key);
  if (!progress || !currentPublishedDocument(progress, document))
    return undefined;
  if (alreadyProjected(progress, connector)) return undefined;
  const record = await exchangeStore.read(key);
  if (!record || record.revision !== progress.revision) return undefined;
  return currentPublishedDocument(record, document) &&
    validRetainedDocument(record)
    ? record
    : undefined;
}

function alreadyProjected(
  record: {
    graphProjection?: { connector: string; sequence: number };
    updateSequenceNumber: number;
  },
  connector: string,
) {
  return (
    record.graphProjection?.connector === connector &&
    record.graphProjection.sequence === record.updateSequenceNumber
  );
}

function currentPublishedDocument(
  record: {
    document: string;
    publishedSequence?: number;
    updateSequenceNumber: number;
  },
  document: string,
) {
  return (
    record.document === document &&
    record.publishedSequence === record.updateSequenceNumber
  );
}

async function replayDocument(
  binding: Binding,
  connector: string,
  document: string,
  retryCount: number,
  fence?: DeliveryFence,
) {
  const key = exchangeDocumentKey("destination", binding, document);
  const record = await readReplayDocument(key, document, connector);
  if (!record) return;
  const outcome = await ingestWorkdown(record, binding, fence, connector);
  if ("error" in outcome) {
    const now = Date.now();
    const status = fail(
      outcome.error,
      { sequence: record.updateSequenceNumber, attempts: retryCount + 1 },
      { now, random: Math.random() },
    );
    logger.info(
      { stage: "graph-replay", outcome: status.state },
      "workdown.graph.replay",
    );
    return nativeRetry(status, now);
  }
  const { workdown: _workdown, ...current } = record;
  await saveStage(
    exchangeStore,
    key,
    record,
    {
      ...current,
      graphProjection: {
        ...outcome.value,
        sequence: record.updateSequenceNumber,
      },
    },
    fence,
  );
  return undefined;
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
