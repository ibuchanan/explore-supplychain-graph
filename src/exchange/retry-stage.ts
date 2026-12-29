// Retry stage transitions shared by Source delivery, Destination ingestion and
// notification, and both Destination withdrawal stages. Each transition takes
// the current status, the outcome, and the time, and returns the next status;
// callers own storage, queueing, and logging.
import type { RetryStageStatus as StageStatus } from "../rpc/generated/contract";

export const failureKinds = [
  "authorization",
  "validation",
  "rate-limited",
  "unavailable",
  "timeout",
  "unknown",
] as const;

type FailureKind = (typeof failureKinds)[number];
export type IngestionFailure = { kind: FailureKind; retryAfter?: string };

type Progress = {
  sequence: number;
  lastSuccessfulSequence: number | null;
  attempts: number;
};
type RunningStage = Progress & {
  state: "running";
  lastFailure: null;
  nextAttemptAt: null;
};
type SucceededStage = Progress & {
  state: "succeeded";
  lastSuccessfulSequence: number;
  lastFailure: null;
  nextAttemptAt: null;
};
type RetryingStage = Progress & {
  state: "retrying";
  lastFailure: FailureKind;
  nextAttemptAt: string;
};
type FailedStage = Progress & {
  state: "failed" | "exhausted" | "retry-delay-unsupported";
  lastFailure: FailureKind;
  nextAttemptAt: null;
};

type PendingStage = Progress & {
  state: "pending";
  attempts: 0;
  lastFailure: null;
  nextAttemptAt: null;
};
type DisabledStage = Omit<Progress, "sequence"> & {
  state: "disabled";
  sequence: null;
  attempts: 0;
  lastFailure: null;
  nextAttemptAt: null;
};

const maxAttempts = 4;
const backoffSeconds = [5, 15, 45];
const maxProviderDelaySeconds = 900;

const stoppedStates: ReadonlySet<StageStatus["state"]> = new Set([
  "succeeded",
  "failed",
  "exhausted",
  "retry-delay-unsupported",
  "disabled",
]);

/** Queued work cannot attempt a stopped stage. */
export const isStopped = (status: StageStatus | undefined) =>
  !!status && stoppedStates.has(status.state);

type Scheduled = Pick<StageStatus, "nextAttemptAt">;

/** A stage is due once its next attempt time, if any, has been reached. */
export const isDue = (status: Scheduled, now: number) =>
  status.nextAttemptAt === null || Date.parse(status.nextAttemptAt) <= now;

/** Whole seconds until the stage is due; zero once due. */
export const secondsUntilDue = (status: Scheduled, now: number) =>
  status.nextAttemptAt === null
    ? 0
    : Math.max(0, Math.ceil((Date.parse(status.nextAttemptAt) - now) / 1000));

/**
 * The attempt number to run next: one past the stored attempts, at least the
 * queue's own attempt number, and never past the cap.
 */
export const nextAttempt = (
  previous: StageStatus | undefined,
  queueAttempt: number,
) =>
  Math.min(maxAttempts, Math.max((previous?.attempts ?? 0) + 1, queueAttempt));

type Claim =
  | { kind: "settled"; succeeded: boolean }
  | { kind: "ready"; attempts: number; running: RunningStage };

/**
 * Decides whether a stage may attempt `sequence` now. A stage for another
 * sequence is a fresh start; a stopped or not-yet-due stage is settled.
 */
export function claim(
  prior: StageStatus | undefined,
  target: { sequence: number; queueAttempt: number },
  now: number,
): Claim {
  const previous = prior?.sequence === target.sequence ? prior : undefined;
  if (previous?.state === "succeeded")
    return { kind: "settled", succeeded: true };
  if (previous && (isStopped(previous) || !isDue(previous, now)))
    return { kind: "settled", succeeded: false };
  const attempts = nextAttempt(previous, target.queueAttempt);
  return {
    kind: "ready",
    attempts,
    running: {
      state: "running",
      sequence: target.sequence,
      lastSuccessfulSequence: previous?.lastSuccessfulSequence ?? null,
      attempts: attempts - 1,
      lastFailure: null,
      nextAttemptAt: null,
    },
  };
}

/** Starts a stage for a new sequence, keeping earlier success information. */
export const pending = (
  sequence: number,
  lastSuccessfulSequence: number | null,
): PendingStage => ({
  state: "pending",
  sequence,
  lastSuccessfulSequence,
  attempts: 0,
  lastFailure: null,
  nextAttemptAt: null,
});

/** Stops a stage that is turned off rather than failed. */
export const disable = (
  lastSuccessfulSequence: number | null,
): DisabledStage => ({
  state: "disabled",
  sequence: null,
  lastSuccessfulSequence,
  attempts: 0,
  lastFailure: null,
  nextAttemptAt: null,
});

export const succeed = (
  sequence: number,
  attempts: number,
): SucceededStage => ({
  state: "succeeded",
  sequence,
  lastSuccessfulSequence: sequence,
  attempts,
  lastFailure: null,
  nextAttemptAt: null,
});

/** Stops a stage whose retry is no longer authorized. */
export const stop = (
  status: StageStatus & { sequence: number },
): FailedStage => ({
  state: "failed",
  sequence: status.sequence,
  lastSuccessfulSequence: status.lastSuccessfulSequence,
  attempts: status.attempts ?? 1,
  lastFailure: "authorization",
  nextAttemptAt: null,
});

// Accepts delay-seconds or an IMF-fixdate; anything else is no provider delay.
function providerDelaySeconds(retryAfter: string | undefined, now: number) {
  if (retryAfter === undefined) return 0;
  const header = retryAfter.trim();
  if (/^\d+$/.test(header)) return Number(header);
  if (
    /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(
      header,
    )
  ) {
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.max(0, (date - now) / 1000);
  }
  return 0;
}

/**
 * Records a failed attempt. Authorization and validation failures stop; a
 * provider delay above 900 seconds is unsupported even on the last attempt;
 * the fourth attempt exhausts; anything else retries after jittered backoff,
 * no sooner than the provider asked.
 */
/** The states a failed attempt can leave its stage in. */
export type FailedAttemptState = (RetryingStage | FailedStage)["state"];

export function fail(
  failure: IngestionFailure,
  attempt: {
    sequence: number;
    previous?: StageStatus | undefined;
    attempts: number;
  },
  clock: { now: number; random: number },
): RetryingStage | FailedStage {
  const { kind } = failure;
  const { sequence, attempts } = attempt;
  const lastSuccessfulSequence =
    attempt.previous?.lastSuccessfulSequence ?? null;
  const stopped = (
    state: FailedStage["state"],
    recorded = attempts,
  ): FailedStage => ({
    state,
    sequence,
    lastSuccessfulSequence,
    attempts: recorded,
    lastFailure: kind,
    nextAttemptAt: null,
  });
  if (kind === "authorization" || kind === "validation")
    return stopped("failed");
  const provider = providerDelaySeconds(failure.retryAfter, clock.now);
  if (provider > maxProviderDelaySeconds)
    return stopped("retry-delay-unsupported");
  if (attempts >= maxAttempts) return stopped("exhausted", maxAttempts);
  const backoff =
    (backoffSeconds[attempts - 1] ?? 45) * (0.8 + clock.random * 0.4);
  const delay = Math.ceil(Math.max(provider, backoff));
  return {
    state: "retrying",
    sequence,
    lastSuccessfulSequence,
    attempts,
    lastFailure: kind,
    nextAttemptAt: new Date(clock.now + delay * 1000).toISOString(),
  };
}
