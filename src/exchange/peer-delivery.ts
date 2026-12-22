import { randomUUID } from "node:crypto";
import { err, ok } from "@forge-ahead/errors";
import {
  type DeliveryFence,
  exchangeStore,
  readDeliveryReceipt,
  saveDeliveryReceipt,
} from "../exchange-storage";
import {
  activePeer,
  type Lifecycle,
  readLifecycle,
  readPeerSecret,
} from "../peer-connection/connection-storage";
import { localDescriptor, peerBinding } from "../peer-connection/peer-endpoint";
import {
  admitPeer,
  authenticPeerReply,
  notFound,
  peerParties,
  postPeer,
  rejected,
  uniqueMembers,
} from "../peer-connection/peer-transport";
import {
  type Descriptor,
  type decodeHeaders,
  digest,
  keys,
  requestFields,
  validKey,
} from "../peer-connection/peer-wire";
import { retainedCandidate } from "../publication/destination";
import { documentConcurrencyKey, enqueueRetry } from "../retry-queue";
import {
  commitRetainedSnapshot,
  exchangeDocumentKey,
  type RetainedDocument,
  validRetainedDocument,
} from "./retained-state";

export async function sendPeerDelivery(
  candidate: RetainedDocument,
  binding: { cloudId: string; connection: string },
) {
  const { connection, cloudId } = binding;
  const attempt = candidate.peerDelivery;
  if (!attempt || Date.now() >= attempt.startedAt + 86_400_000)
    return err("delivery-expired");
  const current = await readLifecycle(connection);
  const record = current?.payload.record;
  if (
    !current?.revision ||
    !record ||
    !activePeer(record, connection, "outgoing")
  )
    return err("connection-unavailable");
  const identity = peerBinding({
    installContext: `ari:cloud:jira::site/${cloudId}`,
  });
  if (!identity) return err("connection-unavailable");
  const local = await localDescriptor(identity);
  const wire = peerParties(local, record, false);
  const secret = await readPeerSecret<string>(connection, "operational");
  if (
    !wire ||
    !validKey(secret) ||
    (await readLifecycle(connection))?.revision !== current.revision
  )
    return err("connection-unavailable");
  const { source, destination } = wire;
  const metadata = {
    connectionId: connection,
    generation: String(record.credentialGeneration),
    operationId: attempt.operationId,
    nonce: randomUUID(),
    timestamp: new Date(Date.now()).toISOString(),
  };
  const { document, updateSequenceNumber, workdown } = candidate;
  const body = JSON.stringify({
    operation: "deliver",
    document,
    updateSequenceNumber,
    workdown,
  });
  const key = keys(
    secret,
    source,
    destination,
    connection,
    metadata.generation,
    "delivery",
  );
  const fields = requestFields(
    source,
    destination,
    metadata,
    body,
    destination,
  );
  const { response, content } = await postPeer(
    destination,
    metadata,
    body,
    key.request,
    fields,
  );
  if (
    Buffer.byteLength(content) > 4096 ||
    !authenticPeerReply(response, content, key.response, fields)
  )
    return err("delivery-unconfirmed");
  if (response.status === 409 && content === rejected)
    return err("connection-unavailable");
  if (response.status !== 200 || !uniqueMembers(content))
    return err("delivery-unconfirmed");
  const value = JSON.parse(content);
  if (
    !value ||
    Object.keys(value).length !== 3 ||
    value.outcome !== "accepted" ||
    value.document !== document ||
    !Number.isSafeInteger(value.updateSequenceNumber) ||
    value.updateSequenceNumber < updateSequenceNumber
  )
    return err("delivery-unconfirmed");
  if ((await readLifecycle(connection))?.revision !== current.revision)
    return err("connection-unavailable");
  return ok<number, string>(value.updateSequenceNumber);
}

export async function receiveDelivery(
  local: Descriptor,
  before: Lifecycle,
  decoded: NonNullable<ReturnType<typeof decodeHeaders>>,
  body: string,
) {
  const record = before.payload.record;
  const { metadata } = decoded;
  const { connectionId: connection, generation, operationId } = metadata;
  if (
    !before.revision ||
    !activePeer(record, connection, "incoming") ||
    generation !== String(record.credentialGeneration)
  )
    return notFound;
  const wire = peerParties(local, record, true);
  const secret = await readPeerSecret<string>(connection, "operational");
  if (!wire || !validKey(secret)) return notFound;
  const { source, destination } = wire;
  const key = keys(
    secret,
    source,
    destination,
    connection,
    generation,
    "delivery",
  );
  const fields = requestFields(
    source,
    destination,
    metadata,
    body,
    destination,
  );
  const { reply } = await admitPeer(decoded, key, fields);
  if (!reply) return notFound;
  const unconfirmed = () => reply(503, '{"outcome":"unconfirmed"}');
  const refusal = () => reply(409, rejected);
  const candidate = readDeliveryCandidate(body, source.cloudId);
  if (!candidate) return refusal();
  const storageKey = exchangeDocumentKey(
    "destination",
    { connection, cloudId: local.cloudId },
    candidate.document,
  );
  const fence = { connection, revision: before.revision };
  const bodyDigest = digest(body);
  try {
    const outcome = await retainDelivery({
      candidate,
      fence,
      operationId,
      storageKey,
      bodyDigest,
    });
    if (outcome === "rejected") return refusal();
    if (outcome === "unconfirmed") return unconfirmed();
    return reply(
      200,
      JSON.stringify({
        outcome: "accepted",
        document: candidate.document,
        updateSequenceNumber: outcome.sequence,
      }),
    );
  } catch {
    return unconfirmed();
  }
}

function readDeliveryCandidate(body: string, cloudId: string) {
  try {
    const value = JSON.parse(body);
    if (
      value?.operation !== "deliver" ||
      Object.keys(value).length !== 4 ||
      !uniqueMembers(body) ||
      typeof value.document !== "string" ||
      typeof value.workdown !== "string" ||
      !value.document.startsWith(`ari:cloud:jira:${cloudId}:issue/`)
    )
      return;
    const candidate: RetainedDocument = {
      document: value.document,
      workdown: value.workdown,
      updateSequenceNumber: value.updateSequenceNumber,
    };
    if (validRetainedDocument(candidate)) return candidate;
  } catch {
    // Invalid signed bodies receive the same refusal as schema violations.
  }
  return undefined;
}

type DeliveryRetention = {
  candidate: RetainedDocument;
  fence: DeliveryFence;
  operationId: string;
  storageKey: string;
  bodyDigest: string;
};
type RetentionOutcome = { sequence: number } | "rejected" | "unconfirmed";

async function retainDelivery(
  delivery: DeliveryRetention,
): Promise<RetentionOutcome> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const outcome = await attemptRetention(delivery);
    if (outcome !== "retry") return outcome;
  }
  return "unconfirmed";
}

async function attemptRetention({
  candidate,
  fence,
  operationId,
  storageKey,
  bodyDigest,
}: DeliveryRetention): Promise<RetentionOutcome | "retry"> {
  const { connection, revision } = fence;
  const { document, updateSequenceNumber } = candidate;
  if ((await readLifecycle(connection))?.revision !== revision)
    return "unconfirmed";
  const existing = await readDeliveryReceipt(connection, operationId);
  if (existing) return replayDeliveryReceipt(existing, bodyDigest, fence);

  const current = await exchangeStore.read(storageKey);
  if (current && !validRetainedDocument(current)) return "unconfirmed";
  const {
    updateSequenceNumber: previous = 0,
    workdown,
    revision: retainedRevision,
  } = current ?? {};
  if (previous === updateSequenceNumber && workdown !== candidate.workdown)
    return "rejected";
  const retainedSequence = Math.max(previous, updateSequenceNumber);
  const receipt = {
    digest: bodyDigest,
    sequence: retainedSequence,
    expiresAt: Date.now() + 87_000_000,
  };

  // Same or older delivery: acknowledge the retained sequence, not a new job.
  try {
    if (previous >= updateSequenceNumber) {
      if (!retainedRevision) return "unconfirmed";
      await saveDeliveryReceipt(
        fence,
        operationId,
        receipt,
        storageKey,
        retainedRevision,
        document,
      );
      return { sequence: retainedSequence };
    }
    const committed = await commitRetainedSnapshot(
      exchangeStore,
      storageKey,
      current,
      retainedCandidate(candidate, current),
      { fence, operationId, receipt },
    );
    if (!committed) return "retry";
  } catch {
    // Observe an existing receipt on the next pass if commit was uncertain.
    return "retry";
  }

  await enqueueRetainedDelivery(connection, document, retainedSequence);
  return { sequence: retainedSequence };
}

async function replayDeliveryReceipt(
  receipt: { digest: string; expiresAt: number; sequence: number },
  bodyDigest: string,
  { connection, revision }: DeliveryFence,
): Promise<RetentionOutcome> {
  if (receipt.digest !== bodyDigest || receipt.expiresAt <= Date.now())
    return "rejected";
  if ((await readLifecycle(connection))?.revision !== revision)
    return "unconfirmed";
  return { sequence: receipt.sequence };
}

async function enqueueRetainedDelivery(
  connection: string,
  document: string,
  sequence: number,
) {
  try {
    await enqueueRetry(
      { connection, document, sequence, stage: "ingestion" },
      { concurrencyKey: documentConcurrencyKey(connection, document) },
    );
  } catch {
    // Durable retention is independent of enqueue; status remains pending.
  }
}
