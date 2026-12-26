import { err, ok, type Result } from "@forge-ahead/errors";
import type { StageStatus } from "../exchange/exchange-commands";
import {
  type Binding,
  type ExchangeStore,
  publicationProgress,
  type RetainedDocument,
  type RetainedProgress,
} from "../exchange/retained-state";
import {
  classifyFailure,
  type IngestionFailure,
  type RetryBody,
  retryDirective,
  scheduleStage,
} from "../exchange/retry";
import {
  claim as claimStage,
  disable,
  fail,
  isDue,
  isStopped,
  pending,
  stop,
  succeed,
} from "../exchange/retry-stage";
import { saveStage } from "../exchange/stage-storage";
import { backgroundLog } from "../logging/logging";
import type { PublicationNotification } from "../rpc/generated/extensions.js";
import type { NotificationResult } from "./publication";
import { nextPublicationStep, type PublicationStep } from "./publication-step";

type DestinationStage = "ingestion" | "notification";
type PeerFence = { connection: string; revision: string };
type RetryAccess =
  | { authorized: boolean }
  | { fence: PeerFence; stillCurrent: () => Promise<boolean> };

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

function acknowledgedPublication(
  stage: DestinationStage,
  sequence: number,
  outcome: StageOutcome,
) {
  if (stage === "notification") return { notificationPending: false };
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

// Queue retry N of a Destination stage is at least attempt N + 1.
const queueAttempt = (retryCount: number | undefined) => (retryCount ?? 0) + 1;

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
        notification: disable(prior?.lastSuccessfulSequence ?? null),
        notificationPending: false,
      };
      if (
        !(await saveStage(store, storageKey, record, next, peerFence, {
          stage,
        }))
      )
        return { disabled: undefined };
      backgroundLog(stage, "disabled");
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
    const plan = claimStage(
      prior,
      {
        sequence,
        queueAttempt: queueAttempt(only === stage ? retryCount : undefined),
      },
      now(),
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
        ? fail(
            classifyFailure(outcome.error),
            { sequence, previous: prior, attempts: plan.attempts },
            { now: now(), random: deps.random?.() ?? Math.random() },
          )
        : succeed(sequence, plan.attempts);
    if (!(await recordOutcome(stage, sequence, status, outcome, plan.attempts)))
      return false;
    if (status.state === "succeeded") return true;
    if (only !== stage)
      await scheduleStage(deps, status, {
        connection: binding.connection,
        document: record.document,
        stage,
        sequence,
      });
    return false;
  }

  async function recordOutcome(
    stage: DestinationStage,
    sequence: number,
    status: ReturnType<typeof fail> | ReturnType<typeof succeed>,
    outcome: StageOutcome,
    attempt: number,
  ) {
    const succeeded = status.state === "succeeded";
    const next: RetainedProgress = {
      ...record,
      [stage]: status,
      ...(succeeded && acknowledgedPublication(stage, sequence, outcome)),
    };
    if (succeeded) backgroundLog(stage, "acknowledged", { attempt });
    if (
      !(await saveStage(store, storageKey, record, next, peerFence, {
        stage,
        attempt,
      }))
    ) {
      deps.reportPublication?.("acknowledgment-storage", "conflict");
      return false;
    }
    backgroundLog(stage, status.state, {
      attempt,
      ...(status.lastFailure && { reason: status.lastFailure }),
    });
    deps.reportPublicationSummary?.(stage, succeeded ? "succeeded" : "failed");
    record = (await store.readProgress(storageKey)) ?? next;
    return true;
  }

  async function take(step: Exclude<PublicationStep, { kind: "none" }>) {
    switch (step.kind) {
      case "notify-previous":
      case "notify":
        return perform("notification", step.sequence);
      case "ingest":
        return perform("ingestion", step.sequence);
      case "schedule-ingestion":
        await deps.schedule?.(
          {
            connection: binding.connection,
            document: record.document,
            stage: "ingestion",
            sequence: step.sequence,
          },
          0,
        );
        return true;
    }
  }
  let after: Exclude<PublicationStep["kind"], "none"> | undefined;
  for (;;) {
    const step = nextPublicationStep(publicationProgress(record), {
      ...(only ? { only } : {}),
      ...(after ? { after } : {}),
    });
    if (step.kind === "none" || !(await take(step))) return;
    after = step.kind;
  }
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
    ingestion: pending(
      candidate.updateSequenceNumber,
      current?.publishedSequence ?? null,
    ),
    ...(current?.notification ? { notification: current.notification } : {}),
  };
}

const earlyRetryPolicy = {
  peer: (status: StageStatus, now: () => number) =>
    isDue(status, now())
      ? undefined
      : { directive: retryDirective(status, now()) },
  loopback: (status: StageStatus, now: () => number) => {
    const checkedAt = now();
    return isDue(status, checkedAt)
      ? undefined
      : { directive: retryDirective(status, checkedAt) };
  },
};

async function stopUnauthorizedRetry(
  store: ExchangeStore,
  storageKey: string,
  record: RetainedProgress,
  stage: DestinationStage,
  status: Parameters<typeof stop>[0],
) {
  const stopped = await saveStage(
    store,
    storageKey,
    record,
    { ...record, [stage]: stop(status) },
    undefined,
    { stage },
  );
  backgroundLog(stage, stopped ? "failed" : "skipped", {
    reason: "authorization",
  });
}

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
    return status?.sequence === sequence ? { ...status, sequence } : undefined;
  };
  const status = currentStage(record);
  if (!status || isStopped(status)) {
    backgroundLog(stage, "skipped", { reason: status ? "stopped" : "stale" });
    return;
  }
  if ("authorized" in access && !access.authorized) {
    await stopUnauthorizedRetry(store, storageKey, record, stage, status);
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
