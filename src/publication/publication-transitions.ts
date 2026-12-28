import type {
  RetainedDocument,
  RetainedProgress,
} from "../exchange/retained-state";
import { disable, pending, type succeed } from "../exchange/retry-stage";

type SucceededStage = ReturnType<typeof succeed>;
export type GraphAcknowledgment = Omit<
  NonNullable<RetainedProgress["graphProjection"]>,
  "sequence"
>;

export function acknowledgeIngestion(
  current: RetainedProgress,
  ingestion: SucceededStage,
  graph?: GraphAcknowledgment,
): RetainedProgress {
  return {
    ...current,
    ingestion,
    publishedSequence: ingestion.sequence,
    notificationPending: true,
    ...(graph
      ? { graphProjection: { ...graph, sequence: ingestion.sequence } }
      : {}),
  };
}

export function acknowledgeNotification(
  current: RetainedProgress,
  notification: SucceededStage,
): RetainedProgress {
  return { ...current, notification, notificationPending: false };
}

export function disableNotification(
  current: RetainedProgress,
  prior: RetainedProgress["notification"],
): RetainedProgress {
  return {
    ...current,
    notification: disable(prior?.lastSuccessfulSequence ?? null),
    notificationPending: false,
  };
}

/** Records the projection of an already-published version on a Connector. */
export function acknowledgeGraphReplay(
  current: RetainedProgress,
  graph: GraphAcknowledgment,
): RetainedProgress {
  return {
    ...current,
    graphProjection: { ...graph, sequence: current.updateSequenceNumber },
  };
}

type RetainedVersion = Pick<
  RetainedDocument,
  "document" | "workdown" | "updateSequenceNumber"
>;

/** Retains newer content, without carrying forward the old storage revision. */
export function retainNewerVersion(
  current: RetainedDocument | undefined,
  { document, workdown, updateSequenceNumber }: RetainedVersion,
): RetainedDocument {
  const {
    delivery: _delivery,
    peerDelivery: _peerDelivery,
    revision: _revision,
    ...progress
  } = current ?? {};
  return {
    ...progress,
    document,
    workdown,
    updateSequenceNumber,
    ingestion: pending(
      updateSequenceNumber,
      current?.publishedSequence ?? null,
    ),
  };
}
