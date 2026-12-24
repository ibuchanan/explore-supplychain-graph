import { revocationWindowMs } from "./connection-storage";
import type { PhaseKey, Payload } from "./lifecycle-transition";
import { transition } from "./lifecycle-transition";

/** Seconds before each queued notification retry, before jitter. */
export const notificationRetryDelays = [5, 15, 45];
// One send plus one per retry delay.
const maxNotificationSends = notificationRetryDelays.length + 1;

type Receipt = NonNullable<Payload["revocationReceipt"]>;
type Withdrawal = NonNullable<Payload["record"]["withdrawal"]>;
type Progress = Payload["withdrawalProgress"];

/**
 * How the peer learns of a local revocation: a send to retry, the peer's own
 * verified revocation, a failure, or no bound peer to tell.
 */
export type RevokeInput =
  | { notification: "pending"; operationId: string }
  | { notification: "acknowledged"; receipt: Receipt }
  | { notification: "failed" | "not-applicable" };

// Every phase before revocation, including the inconsistent shapes a pending
// or active record can have: revocation must always be able to end trust.
const unrevoked: readonly PhaseKey[] = [
  "invited",
  "invitation-expired",
  "refused",
  "acceptance-sending",
  "acceptance-unconfirmed",
  "readiness-unconfirmed",
  "ready",
  "inconsistent:invitation-expiry-invalid",
  "inconsistent:refused-not-pending",
  "inconsistent:outgoing-acceptance",
  "inconsistent:acceptance-progress-without-attempt",
  "inconsistent:acceptance-attempt-without-progress",
  "inconsistent:pending-readiness",
  "inconsistent:active-without-readiness",
  "inconsistent:ready-without-credential",
];

const queued = {
  state: "pending",
  lastFailure: null,
  nextAttemptAt: null,
} as const;

// An incoming record accepted before the generation was stored used generation 1.
const generation = ({ record, accept }: Payload) =>
  record.credentialGeneration ??
  (record.direction === "incoming" && accept ? 1 : undefined);

/** Ticket 012: the window closes at exactly revokedAt + revocationWindowMs. */
export const notificationWindowClosed = ({ revokedAt }: Payload, now: number) =>
  revokedAt !== undefined && now >= revokedAt + revocationWindowMs;

/**
 * How a notification settles: verified peer evidence, either a reply to the
 * recorded send or the peer's own revocation receipt, or giving up.
 */
export type Settlement =
  { status: "acknowledged"; receipt?: Receipt } | { status: "failed" };

/**
 * One withdrawal worker run: each stage's next status and checkpoint, and the
 * checkpoints it started from.
 */
type WithdrawalRun = {
  withdrawal: Withdrawal;
  progress: NonNullable<Progress>;
  basis: Progress;
};

// Withdrawal never records running (ticket 011); only pending and retrying
// stages still have work queued.
const inProgress = ({ storage, twg }: Withdrawal) =>
  [storage, twg].some(
    ({ state }) => state === "pending" || state === "retrying",
  );

/** Named Peer Connection revocation and withdrawal transitions. */
export const revocation = {
  /**
   * Either side: tombstone the Connection at `now`. Handshake progress is
   * dropped; a Destination also takes on both withdrawal stages.
   */
  revoke: transition<RevokeInput, "revoked">(
    "either",
    unrevoked,
    (payload, input, now) => {
      const { record } = payload;
      // Two inconsistent shapes are reachable from a revoked record too.
      if (record.state === "revoked") return { disallowed: "revoked" };
      const credentialGeneration = generation(payload);
      return {
        record: {
          ...record,
          state: "revoked",
          ...(record.direction === "incoming" && {
            withdrawal: { storage: queued, twg: queued },
          }),
          revocationNotification: input.notification,
          ...(credentialGeneration && { credentialGeneration }),
        },
        revokedAt: now,
        ...(input.notification === "pending" && {
          revocation: { operationId: input.operationId, sends: 0 },
        }),
        ...(input.notification === "acknowledged" && {
          revocationReceipt: input.receipt,
        }),
      };
    },
  ),
  /**
   * Either side: persist a notification send before it leaves. The operation
   * is reused by every retry; the window and the send budget close it.
   */
  recordNotificationSend: transition<
    void,
    "notification-settled" | "window-closed" | "budget-exhausted"
  >("either", ["revoked"], (payload, _, now) => {
    const { record, revocation: progress } = payload;
    if (record.revocationNotification !== "pending" || !progress)
      return { disallowed: "notification-settled" };
    if (notificationWindowClosed(payload, now))
      return { disallowed: "window-closed" };
    if (progress.sends >= maxNotificationSends)
      return { disallowed: "budget-exhausted" };
    return {
      ...payload,
      revocation: { ...progress, sends: progress.sends + 1 },
    };
  }),
  /**
   * Either side: settle the notification. Ticket 012: evidence read at or
   * after the window closes never settles it as `acknowledged`. Without a
   * receipt only a pending notification settles; the peer's own revocation
   * receipt acknowledges any notification once, as it did before ticket 016.
   */
  settleNotification: transition<
    Settlement,
    "notification-settled" | "receipt-recorded" | "late-acknowledgment"
  >("either", ["revoked"], (payload, settlement, now) => {
    const { record, revocationReceipt } = payload;
    const receipt =
      settlement.status === "acknowledged" ? settlement.receipt : undefined;
    if (receipt && revocationReceipt) return { disallowed: "receipt-recorded" };
    if (!receipt && record.revocationNotification !== "pending")
      return { disallowed: "notification-settled" };
    if (
      settlement.status === "acknowledged" &&
      notificationWindowClosed(payload, now)
    )
      return { disallowed: "late-acknowledgment" };
    return {
      ...payload,
      ...(receipt && { revocationReceipt: receipt }),
      record: { ...record, revocationNotification: settlement.status },
    };
  }),
  /**
   * Destination: store a withdrawal worker's outcome over the latest record.
   * A worker that already advanced the checkpoint wins; notification changes
   * made meanwhile are kept. A record stored without a notification still
   * withdraws, as it did before ticket 016.
   */
  advanceWithdrawal: transition<
    WithdrawalRun,
    "checkpoint-advanced" | "withdrawal-settled"
  >(
    "incoming",
    ["revoked", "inconsistent:notification-missing"],
    (payload, { withdrawal, progress, basis }) => {
      if (JSON.stringify(payload.withdrawalProgress) !== JSON.stringify(basis))
        return { disallowed: "checkpoint-advanced" };
      if (!payload.record.withdrawal || !inProgress(payload.record.withdrawal))
        return { disallowed: "withdrawal-settled" };
      return {
        ...payload,
        record: { ...payload.record, withdrawal },
        withdrawalProgress: progress,
      };
    },
  ),
};
