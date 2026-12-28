import { err, ok, type Result } from "@forge-ahead/errors";
import type { StageStatus } from "../exchange/exchange-commands";
import {
  type Binding,
  type ExchangeStore,
  publicationProgress,
  type DestinationDocument as RetainedDocument,
  type DestinationProgress as RetainedProgress,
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
  fail,
  isDue,
  isStopped,
  stop,
  succeed,
} from "../exchange/retry-stage";
import { saveStage } from "../exchange/stage-storage";
import { backgroundLog } from "../logging/logging";
import type {
  Notifications,
  StoredOperationalEvent,
} from "../rpc/generated/contract";
import type { NotificationResult } from "./publication";
import { nextPublicationStep, type PublicationStep } from "./publication-step";
import {
  acknowledgeIngestion,
  acknowledgeNotification,
  disableNotification,
  type GraphAcknowledgment,
} from "./publication-transitions";

type DestinationStage = "ingestion" | "notification";
type PeerFence = { connection: string; revision: string };
type RetryAccess =
  | { authorized: boolean }
  | { fence: PeerFence; stillCurrent: () => Promise<boolean> };

type PublicationLogData = Extract<
  StoredOperationalEvent["data"],
  { event: "workdown.publication" }
>;
type PublicationSummaryLogData = Extract<
  StoredOperationalEvent["data"],
  { event: "workdown.publication.summary" }
>;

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
    params: Notifications["publication.published"],
  ) => Promise<NotificationResult>;
  reportPublication?: (
    stage: PublicationLogData["stage"],
    outcome: PublicationLogData["outcome"],
  ) => void;
  reportPublicationSummary?: (
    stage: PublicationSummaryLogData["stage"],
    outcome: PublicationSummaryLogData["outcome"],
  ) => void;
};
type StageOutcome =
  | Result<undefined | GraphAcknowledgment, IngestionFailure>
  | Result<"delivered" | "disabled", IngestionFailure>;

function progressAfterAttempt(
  record: RetainedProgress,
  stage: DestinationStage,
  status: ReturnType<typeof fail> | ReturnType<typeof succeed>,
  outcome: StageOutcome,
): RetainedProgress {
  if (status.state !== "succeeded") return { ...record, [stage]: status };
  if (stage === "notification") return acknowledgeNotification(record, status);
  const value = "value" in outcome ? outcome.value : undefined;
  return acknowledgeIngestion(
    record,
    status,
    typeof value === "object" ? value : undefined,
  );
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
        connection: binding.connection,
        loopback: binding.connection === "development-loopback",
        document,
        updateSequenceNumber: sequence,
      });
}

// Queue retry N of a Destination stage is at least attempt N + 1.
const queueAttempt = (retryCount: number | undefined) => (retryCount ?? 0) + 1;

async function runDestination(
  store: ExchangeStore<RetainedProgress>,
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
      const next = disableNotification(record, prior);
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
    if (!(await recordOutcome(stage, status, outcome, plan.attempts)))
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
    status: ReturnType<typeof fail> | ReturnType<typeof succeed>,
    outcome: StageOutcome,
    attempt: number,
  ) {
    const succeeded = status.state === "succeeded";
    const next = progressAfterAttempt(record, stage, status, outcome);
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
  return runDestination(
    store as ExchangeStore<RetainedProgress>,
    deps,
    record,
    binding,
    storageKey,
  );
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
  sharedStore: ExchangeStore,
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
  const store = sharedStore as ExchangeStore<RetainedProgress>;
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
