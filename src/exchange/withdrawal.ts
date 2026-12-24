import { err, type Result } from "@forge-ahead/errors";
import { removeWorkdownObject } from "../adapters/twg/graph";
import {
  type Lifecycle,
  readLifecycle,
  writeLifecycle,
} from "../peer-connection/connection-storage";
import { uuid } from "../peer-connection/peer-wire";
import type { Commands } from "../rpc/generated/contract";
import { classifyFailure, failureStatus, type IngestionFailure } from "./retry";
import { enqueueRetry } from "./retry-queue";
import { nextWithdrawalTarget } from "./withdrawal-inventory";

type Status = NonNullable<
  Commands["connections.revoke"]["result"]["withdrawal"]
>;
type Stage = keyof Status;
const status = (state: Status[Stage]["state"]): Status[Stage] => ({
  state,
  lastFailure: null,
  nextAttemptAt: null,
});
// Withdrawal never claims `running`: the queue's per-Connection concurrency
// key serializes workers and each run persists only its outcome,
// so an interrupted run leaves the stage pending or retrying for redelivery.
const actionable = ({ state }: Status[Stage]) =>
  state === "pending" || state === "retrying";

export async function scheduleWithdrawal(
  connectionId: string,
  delayInSeconds = 0,
) {
  await enqueueRetry(
    { kind: "withdrawal", connectionId },
    { delayInSeconds, concurrencyKey: `withdrawal:${connectionId}` },
  );
}

type Progress = NonNullable<Lifecycle["payload"]["withdrawalProgress"]>;
type Checkpoint = NonNullable<Progress[Stage]>;
type Position = { cursor: string | null; connectorIndex: number };

function advanceCheckpoint(
  next: Checkpoint,
  position: Position | undefined,
  tracked: boolean | undefined,
  fallback: Status[Stage],
): Status[Stage] {
  if (!position) return fallback;
  Object.assign(next, position, { attempts: 0 });
  if (position.cursor) return status("pending");
  if (next.failure) return next.failure;
  if (!tracked) return status("unknown");
  return status(next.didWork ? "succeeded" : "not-required");
}

const terminalFailures = new Set([
  "failed",
  "exhausted",
  "retry-delay-unsupported",
]);

async function cleanStage(
  connection: string,
  stage: Stage,
  prior: Status[Stage],
  checkpoint: Checkpoint | undefined,
  tracked: boolean | undefined,
) {
  const next = { attempts: 0, ...checkpoint };
  let position: Position | undefined;
  const cleanTarget = async (): Promise<
    Result<void, IngestionFailure> | undefined
  > => {
    const target = await nextWithdrawalTarget(
      connection,
      stage,
      next,
      removeWorkdownObject,
    );
    if ("error" in target) return err(target.error);
    if (!target.value) {
      position = { cursor: null, connectorIndex: 0 };
      return undefined;
    }
    position = target.value.next;
    const { outcome, didWork } = await target.value.clean();
    if (didWork) next.didWork = true;
    return outcome;
  };
  const outcome = await cleanTarget().catch((error: unknown) =>
    err(classifyFailure(error)),
  );
  if (!outcome || !("error" in outcome))
    return { next, status: advanceCheckpoint(next, position, tracked, prior) };

  const { state, lastFailure, nextAttemptAt } = failureStatus(
    outcome.error,
    1,
    undefined,
    ++next.attempts,
    Date.now(),
    Math.random(),
  );
  const failed = { state, lastFailure, nextAttemptAt } as Status[Stage];
  if (state === "retrying") return { next, status: failed };
  if (!terminalFailures.has(state)) return { next, status: prior };
  // A failed target must not prevent cleanup of other known targets.
  next.failure ??= failed;
  return {
    next,
    status: advanceCheckpoint(next, position, tracked, next.failure),
  };
}

async function persistWithdrawal(
  connection: string,
  before: Lifecycle,
  withdrawal: Status,
  progress: Progress,
): Promise<boolean> {
  let current = before;
  for (let attempt = 0; ; attempt++) {
    try {
      await writeLifecycle(current, {
        ...current.payload,
        record: { ...current.payload.record, withdrawal },
        withdrawalProgress: progress,
      });
      return true;
    } catch (error) {
      const latest = await readLifecycle(connection);
      if (!latest || latest.revision === current.revision || attempt === 2)
        throw error;
      // Merge peer notification updates only if no worker advanced the checkpoint.
      if (
        JSON.stringify(latest.payload.withdrawalProgress) !==
        JSON.stringify(before.payload.withdrawalProgress)
      )
        return false;
      current = latest;
    }
  }
}

export async function consumeWithdrawal(connection: unknown) {
  if (typeof connection !== "string" || !uuid.test(connection)) return;
  const before = await readLifecycle(connection);
  const record = before?.payload.record;
  if (
    !before ||
    record?.connectionId !== connection ||
    record.direction !== "incoming" ||
    record.state !== "revoked" ||
    !record.withdrawal
  )
    return;
  const withdrawal = { ...record.withdrawal };
  const progress = { ...before.payload.withdrawalProgress };
  const now = Date.now();
  const stages = (["storage", "twg"] as const).filter((stage) => {
    const prior = withdrawal[stage];
    return (
      actionable(prior) &&
      !(prior.nextAttemptAt && Date.parse(prior.nextAttemptAt) > now)
    );
  });
  for (const stage of stages) {
    const result = await cleanStage(
      connection,
      stage,
      withdrawal[stage],
      progress[stage],
      record.withdrawalTracked,
    );
    withdrawal[stage] = result.status;
    progress[stage] = result.next;
  }
  if (
    stages.length &&
    !(await persistWithdrawal(connection, before, withdrawal, progress))
  )
    return;
  const due = Object.values(withdrawal)
    .filter(actionable)
    .map((stage) =>
      stage.nextAttemptAt ? Date.parse(stage.nextAttemptAt) : now,
    );
  if (due.length)
    await scheduleWithdrawal(
      connection,
      Math.max(0, Math.ceil((Math.min(...due) - Date.now()) / 1000)),
    );
}
