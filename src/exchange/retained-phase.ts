import type { RetryStageStatus } from "../rpc/generated/contract";
import { deliveryWindowClosed } from "./delivery-decisions";
import {
  type PublicationProgress,
  publicationProgress,
  type RetainedProgress,
  validRetainedSequenceAndStages,
} from "./retained-state";
import { isStopped } from "./retry-stage";

type SourceLocation = "peer-source" | "loopback-source";
type DestinationLocation = "peer-destination" | "loopback-destination";

type SourcePhase = {
  kind:
    | "awaiting-delivery"
    | "delivery-retrying"
    | "delivery-expired"
    | "delivery-stopped"
    | "delivered";
  preparedSequence: number;
  delivery: RetryStageStatus | undefined;
};
type DestinationPhase = {
  kind: "ingesting" | "notification-pending" | "published";
  retainedSequence: number;
  publishedSequence: number | null;
  ingestion: RetryStageStatus | undefined;
  notification: RetryStageStatus | undefined;
};

type Inconsistent = {
  kind: "inconsistent";
  reason:
    | "invalid-retained-progress"
    | "invalid-publication-progress"
    | "destination-progress-on-source"
    | "source-progress-on-destination"
    | "source-delivery-running"
    | "loopback-destination-running"
    | "peer-delivery-on-loopback"
    | "invalid-peer-delivery"
    | "invalid-graph-projection";
};

const inconsistent = (reason: Inconsistent["reason"]): Inconsistent => ({
  kind: "inconsistent",
  reason,
});

export function readRetainedPhase(
  record: RetainedProgress,
  location: SourceLocation,
  now: number,
): SourcePhase | Inconsistent;
export function readRetainedPhase(
  record: RetainedProgress,
  location: DestinationLocation,
  now: number,
): DestinationPhase | Inconsistent;
export function readRetainedPhase(
  record: RetainedProgress,
  location: SourceLocation | DestinationLocation,
  now: number,
): SourcePhase | DestinationPhase | Inconsistent;
export function readRetainedPhase(
  record: RetainedProgress,
  location: SourceLocation | DestinationLocation,
  now: number,
): SourcePhase | DestinationPhase | Inconsistent {
  if (!validRetainedSequenceAndStages(record))
    return inconsistent("invalid-retained-progress");
  const progress = publicationProgress(record);
  if (!progress) return inconsistent("invalid-publication-progress");
  if (location === "peer-source" || location === "loopback-source")
    return sourcePhase(record, location, now);
  return destinationPhase(record, location, progress);
}

function destinationPhase(
  record: RetainedProgress,
  location: DestinationLocation,
  progress: PublicationProgress,
): DestinationPhase | Inconsistent {
  const { delivery, peerDelivery, graphProjection, ingestion, notification } =
    record;
  if (delivery !== undefined || peerDelivery !== undefined)
    return inconsistent("source-progress-on-destination");
  // Only a peer Destination worker durably claims the stage before doing its
  // work. Source and loopback attempt inline without persisting that claim.
  if (
    location === "loopback-destination" &&
    [ingestion, notification].some((stage) => stage?.state === "running")
  )
    return inconsistent("loopback-destination-running");
  if (!validProjection(graphProjection, progress.published))
    return inconsistent("invalid-graph-projection");
  return {
    kind: publicationKind(progress),
    retainedSequence: progress.latest,
    publishedSequence: progress.published ?? null,
    ingestion,
    notification,
  };
}

function publicationKind(
  progress: PublicationProgress,
): DestinationPhase["kind"] {
  // An older pending notification must settle before acknowledging the latest version.
  if (progress.pending) return "notification-pending";
  return progress.published === progress.latest ? "published" : "ingesting";
}

function sourcePhase(
  record: RetainedProgress,
  location: SourceLocation,
  now: number,
): SourcePhase | Inconsistent {
  const {
    delivery,
    peerDelivery,
    updateSequenceNumber: preparedSequence,
  } = record;
  if (
    [
      record.ingestion,
      record.notification,
      record.publishedSequence,
      record.notificationPending,
      record.graphProjection,
    ].some((field) => field !== undefined)
  )
    return inconsistent("destination-progress-on-source");
  if (delivery?.state === "running")
    return inconsistent("source-delivery-running");
  if (peerDelivery !== undefined && location === "loopback-source")
    return inconsistent("peer-delivery-on-loopback");
  if (!validPeerAttempt(peerDelivery, preparedSequence, delivery?.state))
    return inconsistent("invalid-peer-delivery");
  return {
    kind: deliveryKind(delivery, peerDelivery, now),
    preparedSequence,
    delivery,
  };
}

function deliveryKind(
  delivery: RetainedProgress["delivery"],
  attempt: RetainedProgress["peerDelivery"],
  now: number,
): SourcePhase["kind"] {
  if (delivery?.state === "succeeded") return "delivered";
  if (isStopped(delivery)) return "delivery-stopped";
  if (attempt && deliveryWindowClosed(attempt.startedAt, now))
    return "delivery-expired";
  return delivery?.state === "retrying"
    ? "delivery-retrying"
    : "awaiting-delivery";
}

function validPeerAttempt(
  attempt: RetainedProgress["peerDelivery"],
  prepared: number,
  state: RetryStageStatus["state"] | undefined,
) {
  if (attempt === undefined) return true;
  if (
    typeof attempt?.operationId !== "string" ||
    !attempt.operationId ||
    !Number.isFinite(attempt.startedAt)
  )
    return false;
  const { acceptedSequence } = attempt;
  return (
    acceptedSequence === undefined ||
    (state === "succeeded" &&
      Number.isSafeInteger(acceptedSequence) &&
      acceptedSequence >= prepared)
  );
}

function validProjection(
  projection: RetainedProgress["graphProjection"],
  published: number | undefined,
) {
  return (
    projection === undefined ||
    (typeof projection?.connector === "string" &&
      !!projection.connector &&
      Number.isSafeInteger(projection.sequence) &&
      projection.sequence >= 1 &&
      projection.sequence <= (published ?? 0))
  );
}
