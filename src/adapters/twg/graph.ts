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
import { backgroundLog, withOperationalLogs } from "../../logging/logging";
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
import {
  loopbackConnection,
  parseReplayJob,
  planReplay,
  type ReplayJob,
} from "./graph-replay-job";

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
  try {
    await enqueueRetry(
      { kind: "graph-replay", ...body },
      { concurrencyKey: `graph-replay:${body.cloudId}` },
    );
    backgroundLog("graph-replay", "queued");
  } catch (error) {
    backgroundLog("graph-replay", "enqueue-unconfirmed");
    throw error;
  }
}

const handleGraphConnectionChange = createGraphConnectionHandler({
  replay: (cloudId, connector) =>
    enqueueReplay({ cloudId, connector, phase: "loopback" }),
  get: (key) => graphConnectionStorage(() => kvs.get<string>(key)),
  set: async (key, value) => {
    await graphConnectionStorage(() => kvs.set(key, value));
    backgroundLog("graph-connection", "bound");
  },
  remove: (key) => graphConnectionStorage(() => kvs.delete(key)),
  report: (outcome) => {
    logger.info(
      { stage: "graph-connection", outcome },
      "workdown.graph.connection",
    );
    switch (outcome) {
      case "deleted":
        backgroundLog("graph-connection", "completed");
        break;
      case "deletion-ignored":
        backgroundLog("graph-connection", "skipped", { reason: "stale" });
        break;
      case "binding-conflict":
        backgroundLog("graph-connection", "storage-conflict", {
          reason: outcome,
        });
        break;
      case "invalid-context":
        backgroundLog("graph-connection", "skipped", {
          reason: "installation-context-unavailable",
        });
        break;
      case "invalid-request":
        backgroundLog("graph-connection", "skipped", { reason: "validation" });
        break;
    }
  },
});

export const onGraphConnectionChange: typeof handleGraphConnectionChange = (
  request,
  context,
) => withOperationalLogs(() => handleGraphConnectionChange(request, context));

async function graphConnectionStorage<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    backgroundLog("graph-connection", "storage-failed");
    throw error;
  }
}

function reportGraphBinding(
  outcome:
    | "bound"
    | "binding-unavailable"
    | "installation-mismatch"
    | "installation-context-unavailable"
    | "inactive-environment-or-connection",
) {
  logger.info({ stage: "graph-binding", outcome }, "workdown.graph.binding");
  if (outcome === "bound") backgroundLog("graph-binding", "bound");
  else backgroundLog("graph-binding", "unavailable", { reason: outcome });
}

const publisherDependencies: Parameters<typeof createGraphPublisher>[0] = {
  connectionId: async (binding: Binding) => {
    const runtime = getAppContext();
    if (
      binding.connection === "development-loopback" &&
      runtime.environmentType !== "DEVELOPMENT"
    ) {
      reportGraphBinding("inactive-environment-or-connection");
      return undefined;
    }
    if (
      !runtime.installation?.contexts.some(
        (context) => context.cloudId === binding.cloudId,
      )
    ) {
      reportGraphBinding(
        runtime.installation
          ? "installation-mismatch"
          : "installation-context-unavailable",
      );
      return undefined;
    }
    let connectionId: string | undefined;
    try {
      connectionId = await kvs.get<string>(connectionKey(binding.cloudId));
    } catch (error) {
      backgroundLog("graph-binding", "storage-failed");
      throw error;
    }
    reportGraphBinding(connectionId ? "bound" : "binding-unavailable");
    return connectionId;
  },
  setObjects: (request) => graph.setObjects(request),
  report: (outcome, details) => {
    logger.info(
      { stage: "graph-ingestion", outcome, ...details },
      "workdown.graph.ingestion",
    );
    if (outcome === "acknowledged")
      backgroundLog("graph-ingestion", "acknowledged");
  },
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

type GraphDispatch =
  { kind: "prepared" } | { kind: "dispatched"; connector: string };

type GraphIngestionPhase =
  GraphDispatch | { kind: "acknowledged"; connector: string };

function settleDispatch(
  phase: GraphDispatch,
  accepted: boolean,
): GraphIngestionPhase {
  return phase.kind === "dispatched" && accepted
    ? { kind: "acknowledged", connector: phase.connector }
    : phase;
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
  const attempt: { phase: GraphDispatch } = { phase: { kind: "prepared" } };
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
        await recordGraphWrite(key, request.connectionId, {
          operation: "begin",
          fence,
          ...(replayConnector && { retainedRevision: record.revision }),
        });
      attempt.phase = { kind: "dispatched", connector: request.connectionId };
      return graph.setObjects(request);
    },
    failure: (value) => {
      failure = value;
    },
    diagnoseFailure: (reason, dependencyStatus) =>
      backgroundLog(
        "graph-ingestion",
        attempt.phase.kind === "prepared" ? "skipped" : "unconfirmed",
        { reason, ...(dependencyStatus !== undefined && { dependencyStatus }) },
      ),
  })(record, binding);
  const phase = settleDispatch(attempt.phase, accepted);
  if (phase.kind !== "acknowledged") return err(failure ?? { kind: "unknown" });
  if (fence) {
    // Keep an ambiguous journal entry conservative without retrying an upsert
    // the provider already acknowledged.
    await recordGraphWrite(key, phase.connector, {
      operation: "complete",
    }).catch(() => undefined);
  }
  return ok({
    connector: phase.connector,
    ...(receivedBugViewer && { receivedBugViewer }),
  });
}

export async function consumeGraphReplay(
  body: Record<string, unknown>,
  cloudId: string,
  retryCount: number,
) {
  const job = parseReplayJob(body);
  if (job?.cloudId !== cloudId) return;
  const runtime = getAppContext();
  if (!runtime.installation?.contexts.some((site) => site.cloudId === cloudId))
    return;
  if ((await kvs.get(connectionKey(cloudId))) !== job.connector) return;
  const development = runtime.environmentType === "DEVELOPMENT";
  if (job.phase === "document")
    return replayCandidate(job, development, retryCount);
  const next = await scan(job, development);
  for (const followUp of next ?? []) await enqueueReplay(followUp);
  return undefined;
}

// Each scanner reads one page and returns the jobs that follow it.
async function scan(
  job: Exclude<ReplayJob, { phase: "document" }>,
  development: boolean,
) {
  switch (job.phase) {
    case "loopback":
      return planReplay(
        job,
        development
          ? toPage(await pageLoopbackDocuments(job.cloudId, job.cursor))
          : { items: [] },
      );
    case "peers":
      return planReplay(job, await scanPeers(job.cursor));
    case "inventory":
      return scanInventory(job);
  }
}

function toPage(page: {
  documents: string[];
  nextCursor?: string | undefined;
}) {
  return { items: page.documents, nextCursor: page.nextCursor };
}

async function scanPeers(cursor?: string) {
  const page = await pageConnections(10, cursor);
  const items = page.results.flatMap(({ value }) =>
    value &&
    uuid.test(value.connectionId) &&
    activePeer(value, value.connectionId, "incoming")
      ? [value.connectionId]
      : [],
  );
  return { items, nextCursor: page.nextCursor };
}

async function scanInventory(job: Extract<ReplayJob, { phase: "inventory" }>) {
  // Only an active incoming peer has an inventory to replay.
  if (!(await replayPeerFence(job.connection))) return undefined;
  const item = await nextReplayDocument(
    { cloudId: job.cloudId, connection: job.connection },
    job.cursor,
  );
  return planReplay(job, {
    items: item?.document ? [item.document] : [],
    nextCursor: item?.next ?? undefined,
  });
}

async function replayCandidate(
  job: Extract<ReplayJob, { phase: "document" }>,
  development: boolean,
  retryCount: number,
) {
  const binding = { cloudId: job.cloudId, connection: job.connection };
  const loopback = job.connection === loopbackConnection;
  const fence = loopback ? undefined : await replayPeerFence(job.connection);
  if (loopback ? !development : !fence) return;
  return replayDocument(
    binding,
    job.connector,
    job.document,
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
    const retry = nativeRetry(status, now);
    backgroundLog("graph-replay", retry ? "retry-requested" : status.state, {
      reason: status.lastFailure,
    });
    return retry;
  }
  const { workdown: _workdown, ...current } = record;
  try {
    const saved = await saveStage(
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
    backgroundLog("graph-replay", saved ? "succeeded" : "storage-conflict");
  } catch (error) {
    backgroundLog("graph-replay", "storage-failed");
    throw error;
  }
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
