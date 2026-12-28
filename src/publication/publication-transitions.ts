import type {
  DestinationDocument,
  DestinationProgress,
} from "../exchange/retained-state";
import { disable, pending, type succeed } from "../exchange/retry-stage";

type SucceededStage = ReturnType<typeof succeed>;
export type GraphAcknowledgment = Omit<
  NonNullable<DestinationProgress["graphProjection"]>,
  "sequence"
>;

export function acknowledgeIngestion(
  current: DestinationProgress,
  ingestion: SucceededStage,
  graph?: GraphAcknowledgment,
): DestinationProgress {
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
  current: DestinationProgress,
  notification: SucceededStage,
): DestinationProgress {
  return { ...current, notification, notificationPending: false };
}

export function disableNotification(
  current: DestinationProgress,
  prior: DestinationProgress["notification"],
): DestinationProgress {
  return {
    ...current,
    notification: disable(prior?.lastSuccessfulSequence ?? null),
    notificationPending: false,
  };
}

/** Records the projection of an already-published version on a Connector. */
export function acknowledgeGraphReplay(
  current: DestinationProgress,
  graph: GraphAcknowledgment,
): DestinationProgress {
  return {
    ...current,
    graphProjection: { ...graph, sequence: current.updateSequenceNumber },
  };
}

type RetainedVersion = Pick<
  DestinationDocument,
  "document" | "workdown" | "updateSequenceNumber"
>;

/** Retains newer content, without carrying forward the old storage revision. */
export function retainNewerVersion(
  current: DestinationDocument | undefined,
  { document, workdown, updateSequenceNumber }: RetainedVersion,
): DestinationDocument {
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
