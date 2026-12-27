import type { Lifecycle } from "../peer-connection/connection-storage";
import type { Commands } from "../rpc/generated/contract";
import { fail, type IngestionFailure } from "./retry-stage";

type Status = NonNullable<
  Commands["connections.revoke"]["result"]["withdrawal"]
>;
type StageStatus = Status["storage"];
type Checkpoint = NonNullable<
  NonNullable<Lifecycle["payload"]["withdrawalProgress"]>["storage"]
>;
type Position = { cursor: string | null; connectorIndex: number };

// Withdrawal never records `running` (ticket 011): the queue serializes
// workers per Connection, and an interrupted run leaves the stage queued.
export const hasQueuedWithdrawalWork = ({ state }: StageStatus) =>
  state === "pending" || state === "retrying";

/**
 * What one worker run did to a stage's inventory: the position after the
 * target it reached, whether it removed anything, and any failure. A failure
 * before any target was reached has no position.
 */
export type StageStep =
  | { position: Position; didWork: boolean; failure?: undefined }
  | { position?: Position; didWork: boolean; failure: IngestionFailure };

const status = (state: StageStatus["state"]): StageStatus => ({
  state,
  lastFailure: null,
  nextAttemptAt: null,
});

/**
 * The next checkpoint and status of one Destination withdrawal stage after a
 * worker run. A transient failure retries from the same checkpoint under the
 * shared retry stage policy; a stopped failure is kept, the first one winning,
 * while cleanup moves on to the remaining targets. Pure: the caller supplies
 * the clock and persists the result.
 */
export function withdrawalStageOutcome(
  checkpoint: Checkpoint,
  step: StageStep,
  context: { tracked: boolean | undefined; now: number; random: number },
): { checkpoint: Checkpoint; status: StageStatus } {
  let next: Checkpoint = {
    ...checkpoint,
    ...((checkpoint.didWork || step.didWork) && { didWork: true }),
  };
  if (step.failure) {
    next.attempts += 1;
    const { state, lastFailure, nextAttemptAt } = fail(
      step.failure,
      { sequence: 1, attempts: next.attempts },
      context,
    );
    const failed = { state, lastFailure, nextAttemptAt };
    if (state === "retrying") return { checkpoint: next, status: failed };
    next.failure ??= failed;
    if (!step.position) return { checkpoint: next, status: next.failure };
  }
  next = { ...next, ...step.position, attempts: 0 };
  return { checkpoint: next, status: settledStatus(next, context.tracked) };
}

// Targets remain, then a kept failure, then unknown coverage, then the result.
function settledStatus(
  next: Checkpoint,
  tracked: boolean | undefined,
): StageStatus {
  if (next.cursor) return status("pending");
  if (next.failure) return next.failure;
  if (!tracked) return status("unknown");
  return status(next.didWork ? "succeeded" : "not-required");
}
