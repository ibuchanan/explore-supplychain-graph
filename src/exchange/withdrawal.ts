import { removeWorkdownObject } from "../adapters/twg/graph";
import {
  type Lifecycle,
  readLifecycle,
  writeLifecycle,
} from "../peer-connection/connection-storage";
import { uuid } from "../peer-connection/peer-wire";
import { revocation } from "../peer-connection/revocation-transitions";
import type { Commands } from "../rpc/generated/contract";
import { classifyFailure } from "./retry";
import { isDue, secondsUntilDue } from "./retry-stage";
import { enqueueRetry } from "./retry-queue";
import { nextWithdrawalTarget } from "./withdrawal-inventory";
import { type StageStep, withdrawalStageOutcome } from "./withdrawal-stage";

type Status = NonNullable<
  Commands["connections.revoke"]["result"]["withdrawal"]
>;
type Stage = keyof Status;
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

// Clean the next recorded target, or find that none remain.
async function stageStep(
  connection: string,
  stage: Stage,
  checkpoint: Checkpoint,
): Promise<StageStep> {
  const target = await nextWithdrawalTarget(
    connection,
    stage,
    checkpoint,
    removeWorkdownObject,
  );
  if ("error" in target) return { didWork: false, failure: target.error };
  if (!target.value)
    return { position: { cursor: null, connectorIndex: 0 }, didWork: false };
  const position = target.value.next;
  try {
    const { outcome, didWork } = await target.value.clean();
    return "error" in outcome
      ? { position, didWork, failure: outcome.error }
      : { position, didWork };
  } catch (error) {
    return { position, didWork: false, failure: classifyFailure(error) };
  }
}

async function cleanStage(
  connection: string,
  stage: Stage,
  checkpoint: Checkpoint | undefined,
  tracked: boolean | undefined,
) {
  const next = { attempts: 0, ...checkpoint };
  const step = await stageStep(connection, stage, next).catch(
    (error: unknown): StageStep => ({
      didWork: false,
      failure: classifyFailure(error),
    }),
  );
  return withdrawalStageOutcome(next, step, {
    tracked,
    now: Date.now(),
    random: Math.random(),
  });
}

// Write only through the advance transition. On a write conflict, retry over
// the latest record: the transition refuses if another worker advanced the
// checkpoint, and otherwise keeps notification changes made meanwhile.
async function persistWithdrawal(
  connection: string,
  before: Lifecycle,
  withdrawal: Status,
  progress: Progress,
): Promise<boolean> {
  const run = {
    withdrawal,
    progress,
    basis: before.payload.withdrawalProgress,
  };
  let current = before;
  for (let attempt = 0; ; attempt++) {
    const next = revocation.advanceWithdrawal(current, Date.now(), run);
    if ("disallowed" in next) return false;
    try {
      await writeLifecycle(current, next.payload);
      return true;
    } catch (error) {
      const latest = await readLifecycle(connection);
      if (!latest || latest.revision === current.revision || attempt === 2)
        throw error;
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
    !record.withdrawal ||
    !revocation.advanceWithdrawal.allows(before, Date.now())
  )
    return;
  const withdrawal = { ...record.withdrawal };
  const progress = { ...before.payload.withdrawalProgress };
  const now = Date.now();
  const stages = (["storage", "twg"] as const).filter(
    (stage) => actionable(withdrawal[stage]) && isDue(withdrawal[stage], now),
  );
  for (const stage of stages) {
    const result = await cleanStage(
      connection,
      stage,
      progress[stage],
      record.withdrawalTracked,
    );
    withdrawal[stage] = result.status;
    progress[stage] = result.checkpoint;
  }
  if (
    stages.length &&
    !(await persistWithdrawal(connection, before, withdrawal, progress))
  )
    return;
  const scheduledAt = Date.now();
  const waits = Object.values(withdrawal)
    .filter(actionable)
    .map((stage) => secondsUntilDue(stage, scheduledAt));
  if (waits.length) await scheduleWithdrawal(connection, Math.min(...waits));
}
