import { err, ok, type Result } from "@forge-ahead/errors";
import type {
  Binding,
  ExchangeStore,
  PublicationNotification,
  RetainedDocument,
  StageStatus,
} from "../exchange";
import { saveStage } from "../exchange/stage-storage";
import {
  classifyFailure,
  failureStatus,
  type IngestionFailure,
  type RetryBody,
  retryDirective,
  scheduleStage,
  stageStatus,
  stopped,
} from "../retry";
import type { NotificationResult } from "./publication";

type DestinationStage = "ingestion" | "notification";
type PeerFence = { connection: string; revision: string };
type RetryAccess =
  | { authorized: boolean }
  | { fence: PeerFence; stillCurrent: () => Promise<boolean> };
const notDue = (status: StageStatus, now: () => number) =>
  status.nextAttemptAt !== null && Date.parse(status.nextAttemptAt) > now();

export type PublicationDependencies = {
  schedule?: ((body: RetryBody, delay: number) => Promise<void>) | undefined;
  now?: () => number;
  random?: () => number;
  notificationEnabled?: boolean;
  ingest?: (
    record: RetainedDocument,
    binding: Binding,
    fence?: { connection: string; revision: string },
  ) => Promise<Result<void, IngestionFailure>>;
  notify?: (
    notification: PublicationNotification,
  ) => Promise<NotificationResult>;
  reportPublication?: (
    stage:
      | "ingestion"
      | "acknowledgment-storage"
      | "notification"
      | "notification-storage",
    outcome: "recorded" | "conflict" | "exception",
  ) => void;
  reportPublicationSummary?: (
    stage: "ingestion" | "notification",
    outcome: "succeeded" | "failed",
  ) => void;
};
async function runDestination(
  store: ExchangeStore,
  deps: PublicationDependencies,
  original: RetainedDocument,
  binding: Binding,
  storageKey: string,
  only?: DestinationStage,
  retryCount?: number,
  peerFence?: PeerFence,
) {
  let record = original;
  const now = () => deps.now?.() ?? Date.now();
  async function perform(
    stage: DestinationStage,
    sequence: number,
  ): Promise<boolean> {
    const prior = record[stage];
    if (prior?.sequence === sequence) {
      if (prior.state === "succeeded") return true;
      if (stopped(prior) || notDue(prior, now)) return false;
    }
    const previous = prior?.sequence === sequence ? prior : undefined;
    const attempts = Math.min(
      4,
      Math.max(
        (previous?.attempts ?? 0) + 1,
        retryCount === undefined || only !== stage ? 1 : retryCount + 1,
      ),
    );
    if (peerFence) {
      const claimed = {
        ...record,
        [stage]: stageStatus(
          "running",
          sequence,
          previous?.lastSuccessfulSequence ?? null,
          attempts - 1,
        ),
      };
      if (!(await saveStage(store, storageKey, record, claimed, peerFence)))
        return false;
      const current = await store.read(storageKey);
      if (
        !current ||
        current.updateSequenceNumber !== record.updateSequenceNumber
      )
        return false;
      record = current;
    }
    let outcome: Result<void | "delivered" | "disabled", IngestionFailure>;
    try {
      if (stage === "ingestion") {
        outcome = deps.ingest
          ? await deps.ingest(record, binding, peerFence)
          : err({ kind: "unknown" });
      } else {
        outcome =
          deps.notificationEnabled === false || !deps.notify
            ? ok("disabled")
            : await deps.notify({
                jsonrpc: "2.0",
                method: "publication.published",
                params: {
                  connection: binding.connection,
                  loopback: binding.connection === "development-loopback",
                  document: record.document,
                  updateSequenceNumber: sequence,
                },
              });
        if ("value" in outcome && outcome.value === "disabled") {
          const next = {
            ...record,
            notification: stageStatus(
              "disabled",
              null,
              prior?.lastSuccessfulSequence ?? null,
              0,
            ),
            notificationPending: false,
          };
          if (!(await saveStage(store, storageKey, record, next, peerFence)))
            return false;
          record = (await store.read(storageKey)) ?? next;
          return true;
        }
      }
    } catch (error) {
      outcome = err(classifyFailure(error));
    }
    const status =
      "error" in outcome
        ? failureStatus(
            outcome.error,
            sequence,
            prior,
            attempts,
            now(),
            deps.random?.() ?? Math.random(),
          )
        : stageStatus("succeeded", sequence, sequence, attempts);
    const succeeded = status.state === "succeeded";
    const next: RetainedDocument = {
      ...record,
      [stage]: status,
      ...(stage === "ingestion" && succeeded
        ? { publishedSequence: sequence, notificationPending: true }
        : {}),
      ...(stage === "notification" && succeeded
        ? { notificationPending: false }
        : {}),
    };
    if (!(await saveStage(store, storageKey, record, next, peerFence))) {
      deps.reportPublication?.("acknowledgment-storage", "conflict");
      return false;
    }
    deps.reportPublicationSummary?.(stage, succeeded ? "succeeded" : "failed");
    record = (await store.read(storageKey)) ?? next;
    if (!succeeded && only !== stage)
      await scheduleStage(deps, status, {
        connection: binding.connection,
        document: record.document,
        stage,
        sequence,
      });
    return succeeded;
  }
  if (
    record.notificationPending &&
    record.publishedSequence !== record.updateSequenceNumber
  ) {
    if (only === "ingestion") return;
    if (!(await perform("notification", record.publishedSequence as number)))
      return;
  }
  if (record.publishedSequence !== record.updateSequenceNumber) {
    if (only === "notification") {
      if (deps.schedule)
        await deps.schedule(
          {
            connection: binding.connection,
            document: record.document,
            stage: "ingestion",
            sequence: record.updateSequenceNumber,
          },
          0,
        );
      return;
    }
    if (!(await perform("ingestion", record.updateSequenceNumber))) return;
  }
  if (record.notificationPending)
    await perform("notification", record.publishedSequence as number);
}

export function advanceDestination(
  store: ExchangeStore,
  deps: PublicationDependencies,
  record: RetainedDocument,
  binding: Binding,
  storageKey: string,
) {
  return runDestination(store, deps, record, binding, storageKey);
}

export function retainedCandidate(
  candidate: RetainedDocument,
  current?: RetainedDocument,
): RetainedDocument {
  return {
    document: candidate.document,
    workdown: candidate.workdown,
    updateSequenceNumber: candidate.updateSequenceNumber,
    ...(current?.publishedSequence === undefined
      ? {}
      : { publishedSequence: current.publishedSequence }),
    ...(current?.notificationPending === undefined
      ? {}
      : { notificationPending: current.notificationPending }),
    ingestion: stageStatus(
      "pending",
      candidate.updateSequenceNumber,
      current?.publishedSequence ?? null,
      0,
    ),
    ...(current?.notification ? { notification: current.notification } : {}),
  };
}

// Entry points have already validated the record and resolved their own authority.
export async function retryDestination(
  store: ExchangeStore,
  deps: PublicationDependencies,
  record: RetainedDocument,
  binding: Binding,
  storageKey: string,
  retry: {
    stage: DestinationStage;
    sequence: number;
    retryCount: number;
    access: RetryAccess;
  },
) {
  const { stage, sequence, retryCount, access } = retry;
  const currentStage = (item: RetainedDocument | undefined) => {
    const status = item?.[stage];
    return status?.sequence === sequence ? status : undefined;
  };
  const status = currentStage(record);
  if (!status || stopped(status)) return;
  if ("authorized" in access && !access.authorized) {
    await saveStage(store, storageKey, record, {
      ...record,
      [stage]: stageStatus(
        "failed",
        status.sequence,
        status.lastSuccessfulSequence,
        status.attempts ?? 1,
        "authorization",
      ),
    });
    return;
  }
  const now = () => deps.now?.() ?? Date.now();
  // Loopback samples the clock once for the early-retry decision.
  const peer = "fence" in access ? access : undefined;
  if (peer) {
    if (notDue(status, now)) return retryDirective(status, now());
  } else {
    const checkedAt = now();
    if (notDue(status, () => checkedAt))
      return retryDirective(status, checkedAt);
  }
  try {
    await runDestination(
      store,
      deps,
      record,
      binding,
      storageKey,
      stage,
      retryCount,
      peer?.fence,
    );
  } catch (error) {
    if (peer && !(await peer.stillCurrent())) return;
    throw error;
  }
  if (peer && !(await peer.stillCurrent())) return;
  const latest = currentStage(await store.read(storageKey));
  return latest ? retryDirective(latest, now()) : undefined;
}
