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
export type WithdrawalPosition =
  | { kind: "not-started" }
  | { kind: "at-item"; cursor: string; connectorIndex: number }
  | { kind: "exhausted" };
export type ResolvedWithdrawalPosition = Exclude<
  WithdrawalPosition,
  { kind: "not-started" }
>;

export function readWithdrawalPosition({
  cursor,
  connectorIndex = 0,
}: Readonly<
  Pick<Checkpoint, "cursor" | "connectorIndex">
>): WithdrawalPosition {
  return cursor === undefined
    ? { kind: "not-started" }
    : withdrawalPositionAt(cursor, connectorIndex);
}

export const withdrawalPositionAt = (
  cursor: string | null,
  connectorIndex = 0,
): ResolvedWithdrawalPosition =>
  cursor === null
    ? { kind: "exhausted" }
    : { kind: "at-item", cursor, connectorIndex };

export const readWithdrawalCoverage = (tracked: boolean | undefined) =>
  tracked ? "tracked" : "unknown";
type Coverage = ReturnType<typeof readWithdrawalCoverage>;

// Withdrawal never records `running` (ticket 011): the queue serializes
// workers per Connection, and an interrupted run leaves the stage queued.
export const hasQueuedWithdrawalWork = ({ state }: StageStatus) =>
  state === "pending" || state === "retrying";

/**
 * The resolved position is where a retry resumes. `next` is only available
 * when lookup found a target to advance past or reached exhaustion.
 */
export type StageStep = { resolved: WithdrawalPosition; didWork: boolean } & (
  | { next: ResolvedWithdrawalPosition; failure?: undefined }
  | { next?: ResolvedWithdrawalPosition; failure: IngestionFailure }
);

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
  context: { coverage: Coverage; now: number; random: number },
): { checkpoint: Checkpoint; status: StageStatus } {
  const next: Checkpoint = {
    ...checkpoint,
    ...(step.resolved.kind === "at-item" && { cursor: step.resolved.cursor }),
    ...((checkpoint.didWork || step.didWork) && { didWork: true }),
  };
  if (step.failure !== undefined) {
    next.attempts += 1;
    const { state, lastFailure, nextAttemptAt } = fail(
      step.failure,
      { sequence: 1, attempts: next.attempts },
      context,
    );
    const failed = { state, lastFailure, nextAttemptAt };
    if (state === "retrying") return { checkpoint: next, status: failed };
    next.failure ??= failed;
    return step.next
      ? advance(next, step.next, context.coverage)
      : { checkpoint: next, status: next.failure };
  }
  return advance(next, step.next, context.coverage);
}

function advance(
  next: Checkpoint,
  position: ResolvedWithdrawalPosition,
  coverage: Coverage,
) {
  return {
    checkpoint: {
      ...next,
      cursor: position.kind === "at-item" ? position.cursor : null,
      connectorIndex: position.kind === "at-item" ? position.connectorIndex : 0,
      attempts: 0,
    },
    status: settledStatus(position, next, coverage),
  };
}

// Targets remain, then a kept failure, then unknown coverage, then the result.
function settledStatus(
  position: ResolvedWithdrawalPosition,
  next: Checkpoint,
  coverage: Coverage,
): StageStatus {
  if (position.kind === "at-item") return status("pending");
  if (next.failure) return next.failure;
  if (coverage === "unknown") return status("unknown");
  return status(next.didWork ? "succeeded" : "not-required");
}
