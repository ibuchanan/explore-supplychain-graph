import { err, ok, type Result } from "@forge-ahead/errors";
import type { DeliveryFence } from "./delivery-receipts";
import {
  type DestinationDocument,
  type RetainedDocument,
  type RetainedProgress,
  validRetainedDocument,
} from "./retained-state";
import { isDue, isStopped } from "./retry-stage";

/**
 * What a Source does with a retained candidate: report a settled outcome
 * without sending, record an expired peer delivery, or attempt delivery now.
 */
type SourceDecision =
  | {
      kind: "report";
      result: Result<number, "connection-unavailable" | "delivery-unconfirmed">;
    }
  | { kind: "expired" }
  | { kind: "attempt" };

const deliveryWindowMs = 86_400_000;

export const deliveryWindowClosed = (startedAt: number, now: number) =>
  now >= startedAt + deliveryWindowMs;

/**
 * Decides a Source delivery from its stage and peer delivery attempt.
 * `fence` is the outgoing Connection revision, read only for a peer
 * candidate; a peer candidate without one cannot be delivered.
 */
export function sourceDeliveryDecision(
  record: Pick<
    RetainedProgress,
    "delivery" | "peerDelivery" | "updateSequenceNumber"
  >,
  fence: DeliveryFence | undefined,
  now: number,
): SourceDecision {
  const { delivery, peerDelivery, updateSequenceNumber } = record;
  if (peerDelivery && !fence)
    return { kind: "report", result: err("connection-unavailable") };
  if (delivery?.state === "succeeded")
    return {
      kind: "report",
      result: ok(peerDelivery?.acceptedSequence ?? updateSequenceNumber),
    };
  // A definitive peer refusal stays a refusal; a loopback one is unconfirmed.
  if (
    delivery?.state === "failed" &&
    delivery.lastFailure === "authorization" &&
    peerDelivery
  )
    return { kind: "report", result: err("connection-unavailable") };
  if (delivery && (isStopped(delivery) || !isDue(delivery, now)))
    return { kind: "report", result: err("delivery-unconfirmed") };
  if (peerDelivery && deliveryWindowClosed(peerDelivery.startedAt, now))
    return { kind: "expired" };
  return { kind: "attempt" };
}

/** A Destination's durable record of one accepted delivery operation. */
export type DeliveryReceipt = {
  digest: string;
  sequence: number;
  expiresAt: number;
};

// The Source stops sending after 24 hours; receipts outlive that by ten minutes.
const receiptLifetimeMs = 87_000_000;

/**
 * What a Destination knows so far about one incoming delivery. An absent
 * field has not been read yet; `null` means read and not found.
 */
export type RetentionInputs = {
  candidate: Pick<RetainedDocument, "updateSequenceNumber" | "workdown">;
  bodyDigest: string;
  now: number;
  /** The lifecycle revision still matches the delivery fence. */
  fenced?: boolean;
  receipt?: DeliveryReceipt | null;
  /** The fence still matches after reading this operation's receipt. */
  replayFenced?: boolean;
  retained?: DestinationDocument | null;
};

export type RetentionDecision =
  | { kind: "read"; input: "fence" | "receipt" | "replay-fence" | "retained" }
  | { kind: "unconfirmed" }
  | { kind: "rejected" }
  | { kind: "replay"; sequence: number }
  /** Same or older delivery: record a receipt for the retained sequence. */
  | {
      kind: "acknowledge";
      sequence: number;
      receipt: DeliveryReceipt;
      revision: string;
    }
  /** Newer delivery: retain it with its receipt. */
  | { kind: "retain"; sequence: number; receipt: DeliveryReceipt };

/**
 * Decides one pass of Destination retention, asking for each input only when
 * it is needed. An uncertain write is not decided here: the caller asks again
 * with fresh inputs, and a durable receipt then replays.
 */
export function retentionDecision(inputs: RetentionInputs): RetentionDecision {
  const { candidate, bodyDigest, now, fenced, receipt, retained } = inputs;
  if (fenced === undefined) return { kind: "read", input: "fence" };
  if (!fenced) return { kind: "unconfirmed" };
  if (receipt === undefined) return { kind: "read", input: "receipt" };
  if (receipt) return replayDecision(receipt, inputs);
  if (retained === undefined) return { kind: "read", input: "retained" };
  if (retained && !validRetainedDocument(retained))
    return { kind: "unconfirmed" };

  const previous = retained?.updateSequenceNumber ?? 0;
  const incoming = candidate.updateSequenceNumber;
  if (previous === incoming && retained?.workdown !== candidate.workdown)
    return { kind: "rejected" };
  const sequence = Math.max(previous, incoming);
  const next = {
    digest: bodyDigest,
    sequence,
    expiresAt: now + receiptLifetimeMs,
  };
  if (previous < incoming) return { kind: "retain", sequence, receipt: next };
  if (!retained?.revision) return { kind: "unconfirmed" };
  return {
    kind: "acknowledge",
    sequence,
    receipt: next,
    revision: retained.revision,
  };
}

function replayDecision(
  receipt: DeliveryReceipt,
  { bodyDigest, now, replayFenced }: RetentionInputs,
): RetentionDecision {
  if (receipt.digest !== bodyDigest || receipt.expiresAt <= now)
    return { kind: "rejected" };
  if (replayFenced === undefined)
    return { kind: "read", input: "replay-fence" };
  return replayFenced
    ? { kind: "replay", sequence: receipt.sequence }
    : { kind: "unconfirmed" };
}
