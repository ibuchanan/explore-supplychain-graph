import { err, ok, type Result } from "@forge-ahead/errors";
import {
  activePeer,
  type Lifecycle,
  readLifecycle,
  readPeerSecret,
} from "../peer-connection/connection-storage";
import { deliveryChannel, peerParties } from "../peer-connection/peer-channel";
import { localDescriptor, peerBinding } from "../peer-connection/peer-endpoint";
import { notFound, rejected } from "../peer-connection/peer-replies";
import {
  type Descriptor,
  type decodeHeaders,
  digest,
  parseExactObject,
  validKey,
} from "../peer-connection/peer-wire";
import { retainNewerVersion } from "../publication/publication-transitions";
import {
  type DeliveryFence,
  readDeliveryReceipt,
  saveDeliveryReceipt,
} from "./delivery-receipts";
import {
  deliveryWindowClosed,
  type RetentionDecision,
  type RetentionInputs,
  retentionDecision,
} from "./delivery-decisions";
import { exchangeStore } from "./exchange-storage";
import {
  commitRetainedSnapshot,
  type DestinationDocument,
  exchangeDocumentKey,
  type RetainedDocument,
  validRetainedDocument,
} from "./retained-state";
import { documentConcurrencyKey, enqueueRetry } from "./retry-queue";
import { isStopped, secondsUntilDue } from "./retry-stage";

const maxReplyBytes = 4096;

// The signed channel for one delivery, plus a check that the Connection has
// not been replaced since it was read. Undefined if the Connection cannot
// carry a delivery right now.
async function deliveryRoute(connection: string, cloudId: string) {
  const current = await readLifecycle(connection);
  const record = current?.payload.record;
  if (
    !current?.revision ||
    !record ||
    !activePeer(current, connection, "outgoing", Date.now())
  )
    return;
  const identity = peerBinding({
    installContext: `ari:cloud:jira::site/${cloudId}`,
  });
  if (!identity) return;
  const parties = peerParties(await localDescriptor(identity), record, false);
  const secret = await readPeerSecret<string>(connection, "operational");
  const unchanged = async () =>
    (await readLifecycle(connection))?.revision === current.revision;
  if (!parties || !validKey(secret) || !(await unchanged())) return;
  return {
    channel: deliveryChannel(
      secret,
      parties,
      connection,
      String(record.credentialGeneration),
    ),
    unchanged,
  };
}

// Only a signed, well-formed acceptance of at least the sequence we sent
// settles a delivery. A signed refusal means the Connection no longer accepts
// it; anything else leaves the outcome unknown.
function acknowledgedSequence(
  {
    response,
    content,
    authentic,
  }: { response: { status: number }; content: string; authentic: boolean },
  document: string,
  sent: number,
): Result<number, string> {
  if (Buffer.byteLength(content) > maxReplyBytes || !authentic)
    return err("delivery-unconfirmed");
  if (response.status === 409 && content === rejected)
    return err("connection-unavailable");
  const reply =
    response.status === 200
      ? parseExactObject(content, [
          "outcome",
          "document",
          "updateSequenceNumber",
        ])
      : undefined;
  const acknowledged = reply?.updateSequenceNumber;
  if (
    reply?.outcome !== "accepted" ||
    reply.document !== document ||
    typeof acknowledged !== "number" ||
    !Number.isSafeInteger(acknowledged) ||
    acknowledged < sent
  )
    return err("delivery-unconfirmed");
  return ok(acknowledged);
}

export async function sendPeerDelivery(
  candidate: RetainedDocument,
  binding: { cloudId: string; connection: string },
) {
  const attempt = candidate.peerDelivery;
  if (!attempt || deliveryWindowClosed(attempt.startedAt, Date.now()))
    return err("delivery-expired");
  const route = await deliveryRoute(binding.connection, binding.cloudId);
  if (!route) return err("connection-unavailable");
  const { document, updateSequenceNumber, workdown } = candidate;
  const body = JSON.stringify({
    operation: "deliver",
    document,
    updateSequenceNumber,
    workdown,
  });
  const reply = acknowledgedSequence(
    await route.channel.post(route.channel.metadata(attempt.operationId), body),
    document,
    updateSequenceNumber,
  );
  if (reply.isOk() && !(await route.unchanged()))
    return err("connection-unavailable");
  return reply;
}

export async function receiveDelivery(
  local: Descriptor,
  before: Lifecycle,
  decoded: NonNullable<ReturnType<typeof decodeHeaders>>,
  body: string,
  now: number,
) {
  const record = before.payload.record;
  const { metadata } = decoded;
  const { connectionId: connection, generation, operationId } = metadata;
  if (
    !before.revision ||
    !activePeer(before, connection, "incoming", now) ||
    generation !== String(record.credentialGeneration)
  )
    return notFound;
  const wire = peerParties(local, record, true);
  const secret = await readPeerSecret<string>(connection, "operational");
  if (!wire || !validKey(secret)) return notFound;
  const { source } = wire;
  const channel = deliveryChannel(secret, wire, connection, generation);
  const { reply } = await channel.admit(decoded, body);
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
  const value = parseExactObject(body, [
    "operation",
    "document",
    "updateSequenceNumber",
    "workdown",
  ]);
  if (
    value?.operation !== "deliver" ||
    typeof value.document !== "string" ||
    typeof value.workdown !== "string" ||
    typeof value.updateSequenceNumber !== "number" ||
    !value.document.startsWith(`ari:cloud:jira:${cloudId}:issue/`)
  )
    return;
  const candidate: RetainedDocument = {
    document: value.document,
    workdown: value.workdown,
    updateSequenceNumber: value.updateSequenceNumber,
  };
  return validRetainedDocument(candidate) ? candidate : undefined;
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

async function attemptRetention(
  delivery: DeliveryRetention,
): Promise<RetentionOutcome | "retry"> {
  const { candidate, bodyDigest } = delivery;
  const inputs: RetentionInputs = { candidate, bodyDigest, now: Date.now() };
  for (;;) {
    const decision = retentionDecision(inputs);
    if (decision.kind !== "read")
      return carryOutRetention(decision, inputs, delivery);
    await readRetentionInput(inputs, decision.input, delivery);
  }
}

const fenceCurrent = async ({ connection, revision }: DeliveryFence) =>
  (await readLifecycle(connection))?.revision === revision;

async function readRetentionInput(
  inputs: RetentionInputs,
  input: Extract<RetentionDecision, { kind: "read" }>["input"],
  { fence, operationId, storageKey }: DeliveryRetention,
) {
  if (input === "fence") inputs.fenced = await fenceCurrent(fence);
  if (input === "replay-fence") inputs.replayFenced = await fenceCurrent(fence);
  if (input === "receipt")
    inputs.receipt =
      (await readDeliveryReceipt(fence.connection, operationId)) ?? null;
  if (input === "retained")
    inputs.retained = (await exchangeStore.read(storageKey)) ?? null;
}

// An uncertain or lost write returns "retry"; the next pass observes any
// durable receipt it left behind.
async function carryOutRetention(
  decision: Exclude<RetentionDecision, { kind: "read" }>,
  { retained }: RetentionInputs,
  { candidate, fence, operationId, storageKey }: DeliveryRetention,
): Promise<RetentionOutcome | "retry"> {
  if (decision.kind === "unconfirmed" || decision.kind === "rejected")
    return decision.kind;
  const { sequence } = decision;
  try {
    if (decision.kind === "acknowledge")
      await saveDeliveryReceipt(
        fence,
        operationId,
        decision.receipt,
        storageKey,
        decision.revision,
        candidate.document,
      );
    if (decision.kind === "retain") {
      const current = retained ?? undefined;
      const committed = await commitRetainedSnapshot(
        exchangeStore,
        storageKey,
        current,
        retainNewerVersion(
          current as DestinationDocument | undefined,
          candidate,
        ),
        { fence, operationId, receipt: decision.receipt },
      );
      if (!committed) return "retry";
    }
  } catch {
    return "retry";
  }
  await enqueueRetainedDelivery(
    fence.connection,
    candidate.document,
    storageKey,
    decision.kind === "retain" ? sequence : undefined,
  );
  return { sequence };
}

async function enqueueRetainedDelivery(
  connection: string,
  document: string,
  storageKey: string,
  newlyRetainedSequence: number | undefined,
) {
  try {
    let sequence = newlyRetainedSequence;
    let delay = 0;
    if (sequence === undefined) {
      const current = await exchangeStore.readProgress(storageKey);
      if (
        !current?.ingestion ||
        current.ingestion.sequence !== current.updateSequenceNumber ||
        isStopped(current.ingestion)
      )
        return;
      sequence = current.updateSequenceNumber;
      delay = secondsUntilDue(current.ingestion, Date.now());
    }
    await enqueueRetry(
      { connection, document, sequence, stage: "ingestion" },
      {
        concurrencyKey: documentConcurrencyKey(connection, document),
        delayInSeconds: delay || undefined,
      },
    );
  } catch {
    // Progress reads and queue submissions must not change a durable receipt.
  }
}
