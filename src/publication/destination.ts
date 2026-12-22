import { err, ok, type Result } from "@forge-ahead/errors";
import type {
  PublicationNotification,
  StageStatus,
} from "../exchange/exchange-commands";
import type {
  Binding,
  ExchangeStore,
  RetainedDocument,
  RetainedProgress,
} from "../exchange/retained-state";
import {
  classifyFailure,
  failureStatus,
  type IngestionFailure,
  type RetryBody,
  retryDirective,
  scheduleStage,
  stageStatus,
  stopped,
} from "../exchange/retry";
import { saveStage } from "../exchange/stage-storage";
import type { NotificationResult } from "./publication";

type DestinationStage = "ingestion" | "notification";
type PeerFence = { connection: string; revision: string };
type RetryAccess =
  | { authorized: boolean }
  | { fence: PeerFence; stillCurrent: () => Promise<boolean> };
const notDue = (status: StageStatus, now: () => number) =>
  status.nextAttemptAt !== null && Date.parse(status.nextAttemptAt) > now();

type GraphAcknowledgment = { connector: string; receivedBugViewer?: true };

export type PublicationDependencies = {
  schedule?: ((body: RetryBody, delay: number) => Promise<void>) | undefined;
  now?: () => number;
  random?: () => number;
  notificationEnabled?: boolean;
  ingest?: (
    record: RetainedDocument,
    binding: Binding,
    fence?: { connection: string; revision: string },
  ) => Promise<Result<undefined | GraphAcknowledgment, IngestionFailure>>;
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
type StageOutcome =
  | Result<undefined | GraphAcknowledgment, IngestionFailure>
  | Result<"delivered" | "disabled", IngestionFailure>;

function acknowledgedPublication(sequence: number, outcome: StageOutcome) {
  const value = "value" in outcome ? outcome.value : undefined;
  return {
    publishedSequence: sequence,
    notificationPending: true,
    ...(typeof value === "object"
      ? { graphProjection: { ...value, sequence } }
      : {}),
  };
}

function notifyPublication(
  deps: PublicationDependencies,
  binding: Binding,
  document: string,
  sequence: number,
): Promise<StageOutcome> {
  return deps.notificationEnabled === false || !deps.notify
    ? Promise.resolve(ok("disabled" as const))
    : deps.notify({
        jsonrpc: "2.0",
        method: "publication.published",
        params: {
          connection: binding.connection,
          loopback: binding.connection === "development-loopback",
          document,
          updateSequenceNumber: sequence,
        },
      });
}

type AttemptPlan =
  | { kind: "settled"; succeeded: boolean }
  | { kind: "ready"; attempts: number; running: StageStatus };

function planAttempt(
  sequence: number,
  prior: StageStatus | undefined,
  retryCount: number | undefined,
  now: () => number,
): AttemptPlan {
  const previous = prior?.sequence === sequence ? prior : undefined;
  if (previous?.state === "succeeded")
    return { kind: "settled", succeeded: true };
  if (previous && (stopped(previous) || notDue(previous, now)))
    return { kind: "settled", succeeded: false };
  const attempts = Math.min(
    4,
    Math.max((previous?.attempts ?? 0) + 1, (retryCount ?? 0) + 1),
  );
  return {
    kind: "ready",
    attempts,
    running: stageStatus(
      "running",
      sequence,
      previous?.lastSuccessfulSequence ?? null,
      attempts - 1,
    ),
  };
}

async function runDestination(
  store: ExchangeStore,
  deps: PublicationDependencies,
  original: RetainedProgress & { workdown?: string },
  binding: Binding,
  storageKey: string,
  only?: DestinationStage,
  retryCount?: number,
  peerFence?: PeerFence,
) {
  let record: RetainedProgress = original;
  const now = () => deps.now?.() ?? Date.now();
  async function claim(
    record: RetainedProgress,
    stage: DestinationStage,
    status: StageStatus,
  ) {
    if (!peerFence) return record;
    if (
      !(await saveStage(
        store,
        storageKey,
        record,
        { ...record, [stage]: status },
        peerFence,
      ))
    )
      return undefined;
    const current = await store.readProgress(storageKey);
    return current?.updateSequenceNumber === record.updateSequenceNumber
      ? current
      : undefined;
  }

  async function ingest(
    record: RetainedProgress,
  ): Promise<Result<undefined | GraphAcknowledgment, IngestionFailure>> {
    if (!deps.ingest) return err({ kind: "unknown" });
    // Chunks are immutable within a version, even as the revision changes.
    if (
      original.workdown !== undefined &&
      original.updateSequenceNumber === record.updateSequenceNumber
    )
      return deps.ingest(
        { ...record, workdown: original.workdown },
        binding,
        peerFence,
      );
    const current = await store.read(storageKey);
    if (
      !current ||
      current.updateSequenceNumber !== record.updateSequenceNumber ||
      current.revision !== record.revision
    )
      return err({ kind: "unknown" });
    return deps.ingest(current, binding, peerFence);
  }

  async function execute(
    stage: DestinationStage,
    sequence: number,
    record: RetainedProgress,
    prior: StageStatus | undefined,
  ): Promise<
    { outcome: StageOutcome } | { disabled: RetainedProgress | undefined }
  > {
    try {
      const outcome = await (stage === "ingestion"
        ? ingest(record)
        : notifyPublication(deps, binding, record.document, sequence));
      if (
        stage !== "notification" ||
        "error" in outcome ||
        outcome.value !== "disabled"
      )
        return { outcome };
      // A disabling write's exception is classified like a notification error.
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
        return { disabled: undefined };
      return { disabled: (await store.readProgress(storageKey)) ?? next };
    } catch (error) {
      return {
        outcome: err<undefined, IngestionFailure>(classifyFailure(error)),
      };
    }
  }

  async function perform(
    stage: DestinationStage,
    sequence: number,
  ): Promise<boolean> {
    const prior = record[stage];
    const plan = planAttempt(
      sequence,
      prior,
      only === stage ? retryCount : undefined,
      now,
    );
    if (plan.kind === "settled") return plan.succeeded;
    const claimed = await claim(record, stage, plan.running);
    if (!claimed) return false;
    record = claimed;
    const execution = await execute(stage, sequence, record, prior);
    if ("disabled" in execution) {
      record = execution.disabled ?? record;
      return execution.disabled !== undefined;
    }
    const { outcome } = execution;
    const status =
      "error" in outcome
        ? failureStatus(
            outcome.error,
            sequence,
            prior,
            plan.attempts,
            now(),
            deps.random?.() ?? Math.random(),
          )
        : stageStatus("succeeded", sequence, sequence, plan.attempts);
    const succeeded = status.state === "succeeded";
    const next: RetainedProgress = {
      ...record,
      [stage]: status,
      ...(succeeded &&
        (stage === "ingestion"
          ? acknowledgedPublication(sequence, outcome)
          : { notificationPending: false })),
    };
    if (!(await saveStage(store, storageKey, record, next, peerFence))) {
      deps.reportPublication?.("acknowledgment-storage", "conflict");
      return false;
    }
    deps.reportPublicationSummary?.(stage, succeeded ? "succeeded" : "failed");
    record = (await store.readProgress(storageKey)) ?? next;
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
    ...(current?.graphProjection
      ? { graphProjection: current.graphProjection }
      : {}),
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

const earlyRetryPolicy = {
  peer: (status: StageStatus, now: () => number) =>
    notDue(status, now)
      ? { directive: retryDirective(status, now()) }
      : undefined,
  loopback: (status: StageStatus, now: () => number) => {
    const checkedAt = now();
    return notDue(status, () => checkedAt)
      ? { directive: retryDirective(status, checkedAt) }
      : undefined;
  },
};

// Entry points have already validated the record and resolved their own authority.
export async function retryDestination(
  store: ExchangeStore,
  deps: PublicationDependencies,
  record: RetainedProgress & { workdown?: string },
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
  const currentStage = (item: RetainedProgress | undefined) => {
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
  // Loopback reuses its clock sample; peer retries compute the remaining delay afresh.
  const peer = "fence" in access ? access : undefined;
  const early = earlyRetryPolicy[peer ? "peer" : "loopback"](status, now);
  if (early) return early.directive;

  let failure: { error: unknown } | undefined;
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
    failure = { error };
  }
  if (peer && !(await peer.stillCurrent())) return;
  if (failure) throw failure.error;
  const latest = currentStage(await store.readProgress(storageKey));
  return latest ? retryDirective(latest, now()) : undefined;
}
