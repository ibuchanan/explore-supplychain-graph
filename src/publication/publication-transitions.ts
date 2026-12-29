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

/**
 * Retains newer content with the Destination's own publication progress. Only
 * named fields carry forward, never the old storage revision.
 */
export function retainNewerVersion(
  current: DestinationDocument | undefined,
  { document, workdown, updateSequenceNumber }: RetainedVersion,
): DestinationDocument {
  const {
    publishedSequence,
    graphProjection,
    notificationPending,
    notification,
  } = current ?? {};
  return {
    document,
    workdown,
    updateSequenceNumber,
    ...(publishedSequence === undefined ? {} : { publishedSequence }),
    ...(graphProjection ? { graphProjection } : {}),
    ...(notificationPending === undefined ? {} : { notificationPending }),
    ingestion: pending(updateSequenceNumber, publishedSequence ?? null),
    ...(notification ? { notification } : {}),
  };
}
