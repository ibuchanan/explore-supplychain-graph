import { Queue } from "@forge/events";
import { err, ok, type Result } from "@forge-ahead/errors";
import { removeWorkdownObject } from "../adapters/twg/graph";
import {
  readLifecycle,
  writeLifecycle,
} from "../peer-connection/connection-storage";
import {
  removeRetainedDestination,
  withdrawalHead,
  withdrawalItem,
} from "../exchange-storage";
import { uuid } from "../peer-connection/peer-wire";
import {
  classifyFailure,
  failureStatus,
  type IngestionFailure,
} from "../retry";
import type { Commands } from "../rpc/generated/contract";

type Status = NonNullable<
  Commands["connections.revoke"]["result"]["withdrawal"]
>;
type Stage = keyof Status;
const queue = new Queue({ key: "workdown-retries" });
const status = (state: Status[Stage]["state"]): Status[Stage] => ({
  state,
  lastFailure: null,
  nextAttemptAt: null,
});
const actionable = ({ state }: Status[Stage]) =>
  state === "pending" || state === "running" || state === "retrying";

export async function scheduleWithdrawal(
  connectionId: string,
  delayInSeconds = 0,
) {
  await queue.push({
    body: { kind: "withdrawal", connectionId },
    delayInSeconds,
    concurrency: { key: `withdrawal:${connectionId}`, limit: 1 },
  });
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
  let changed = false;
  for (const stage of ["storage", "twg"] as const) {
    const prior = withdrawal[stage];
    if (
      !actionable(prior) ||
      (prior.nextAttemptAt && Date.parse(prior.nextAttemptAt) > now)
    )
      continue;
    changed = true;
    const next = { attempts: 0, ...progress[stage] };
    const advance = (cursor: string | null, connectorIndex = 0) => {
      next.cursor = cursor;
      next.connectorIndex = connectorIndex;
      next.attempts = 0;
      withdrawal[stage] = cursor
        ? status("pending")
        : (next.failure ??
          status(
            record.withdrawalTracked
              ? next.didWork
                ? "succeeded"
                : "not-required"
              : "unknown",
          ));
    };
    let nextTarget: (() => void) | undefined;
    const cleanTarget = async (): Promise<Result<void, IngestionFailure>> => {
      if (next.cursor === undefined)
        next.cursor = await withdrawalHead(connection);
      if (next.cursor === null) {
        advance(null);
        return ok(undefined);
      }
      const item = await withdrawalItem(next.cursor);
      if (!item) return err({ kind: "unknown" });
      if (stage === "storage") {
        nextTarget = () => advance(item.next);
        await removeRetainedDestination(next.cursor);
        next.didWork = true;
      } else {
        const targets = Object.entries(item.graph ?? {}).sort(([a], [b]) =>
          a.localeCompare(b),
        );
        const index = next.connectorIndex ?? 0;
        nextTarget = () =>
          targets.length > index + 1
            ? advance(next.cursor ?? null, index + 1)
            : advance(item.next);
        const target = targets[index];
        if (target) {
          const [connector, unresolved] = target;
          const deletion = await removeWorkdownObject(
            connector,
            item.externalId,
          );
          if ("error" in deletion) return deletion;
          next.didWork = true;
          if (unresolved > 0) return err({ kind: "unknown" });
        }
      }
      return ok(undefined);
    };
    const outcome = await cleanTarget().catch((error: unknown) =>
      err(classifyFailure(error)),
    );
    if ("error" in outcome) {
      next.attempts++;
      const { state, lastFailure, nextAttemptAt } = failureStatus(
        outcome.error,
        1,
        undefined,
        next.attempts,
        Date.now(),
        Math.random(),
      );
      if (state === "retrying")
        withdrawal[stage] = { state, lastFailure, nextAttemptAt };
      else if (
        state === "failed" ||
        state === "exhausted" ||
        state === "retry-delay-unsupported"
      ) {
        // A failed target must not prevent cleanup of other known targets.
        next.failure ??= { state, lastFailure, nextAttemptAt };
        if (nextTarget) nextTarget();
        else withdrawal[stage] = next.failure;
      }
    } else nextTarget?.();
    progress[stage] = next;
  }
  if (changed) {
    // Peer-notification updates may race this worker. Merge only while the
    // withdrawal checkpoint still matches the one we processed.
    let current = before;
    for (let attempt = 0; ; attempt++) {
      try {
        await writeLifecycle(current, {
          ...current.payload,
          record: { ...current.payload.record, withdrawal },
          withdrawalProgress: progress,
        });
        break;
      } catch (error) {
        const latest = await readLifecycle(connection);
        if (!latest || latest.revision === current.revision || attempt === 2)
          throw error;
        if (
          JSON.stringify(latest.payload.withdrawalProgress) !==
          JSON.stringify(before.payload.withdrawalProgress)
        )
          return;
        current = latest;
      }
    }
  }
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
