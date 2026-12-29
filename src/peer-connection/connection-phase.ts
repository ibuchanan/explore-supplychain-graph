import { hasQueuedWithdrawalWork } from "../exchange/withdrawal-stage";
import type { Lifecycle } from "./connection-storage";

export const windowMs = 600_000;
/** An outbound handshake step stops sending after this many sends. */
export const maxSends = 3;
export const revocationWindowMs = 600_000;

/** Ticket 012: the window closes at exactly revokedAt + revocationWindowMs. */
export const notificationWindowClosed = (
  { revokedAt }: Pick<Lifecycle["payload"], "revokedAt">,
  now: number,
) => revokedAt !== undefined && now >= revokedAt + revocationWindowMs;

type StoredRecord = Lifecycle["payload"]["record"];
type Notification = NonNullable<StoredRecord["revocationNotification"]>;

/** Combinations no writer produces; each is reported, never treated as valid. */
type Inconsistency =
  | "invitation-expiry-invalid"
  | "refused-not-pending"
  | "outgoing-acceptance"
  | "acceptance-progress-without-attempt"
  | "acceptance-attempt-without-progress"
  | "pending-readiness"
  | "active-without-readiness"
  | "ready-without-credential"
  | "notification-missing"
  | "notification-without-revocation-time"
  | "outgoing-withdrawal"
  | "withdrawal-running";

/**
 * Where a Peer Connection is in its lifecycle, for either direction.
 *
 * - `invited`: the invitation is recorded, unexpired, and not yet accepted.
 * - `invitation-expired`: the invitation expired before any acceptance.
 * - `refused`: the Source verifiably refused this Destination's acceptance.
 * - `acceptance-pending`: an acceptance send is in flight or can still be
 *   retried within its send window.
 * - `acceptance-exhausted`: the send window, send budget, or invitation ran
 *   out without a verified reply, so acceptance cannot be sent again.
 * - `readiness-pending`: accepted, waiting for readiness confirmation.
 * - `readiness-exhausted`: the Destination cannot send readiness again.
 * - `ready`: both sides confirmed; the operational credential is usable.
 * - `revoked`: revoked locally, with the peer notification as an Admin should
 *   read it and the Destination's withdrawal progress.
 * - `inconsistent`: a stored combination no writer produces. It carries the
 *   invitation and notification facts readers reported before, so a reader can
 *   fall back without changing its output.
 */
export type ConnectionPhase =
  | { name: "invited"; invitationExpired: false }
  | { name: "invitation-expired"; invitationExpired: true }
  | { name: "refused"; invitationExpired: boolean }
  | { name: "acceptance-pending"; invitationExpired: false }
  | { name: "acceptance-exhausted"; invitationExpired: boolean }
  | { name: "readiness-pending" }
  | { name: "readiness-exhausted" }
  | { name: "ready" }
  | {
      name: "revoked";
      notification: Notification;
      withdrawal: "in-progress" | "settled" | "unknown" | "not-applicable";
    }
  | {
      name: "inconsistent";
      reason: Inconsistency;
      invitationExpired: boolean;
      notification?: Notification;
    };

type PhaseName = ConnectionPhase["name"];

/** A handshake step's phases, from its first send until it gives up. */
export const acceptancePhases = [
  "acceptance-pending",
  "acceptance-exhausted",
] as const satisfies readonly PhaseName[];
export const readinessPhases = [
  "readiness-pending",
  "readiness-exhausted",
] as const satisfies readonly PhaseName[];

/** Acceptance is committed: the record is active, whether or not ready. */
export const isAccepted = (phase: PhaseName) =>
  phase === "ready" ||
  (readinessPhases as readonly PhaseName[]).includes(phase);

const notificationAt = (payload: Lifecycle["payload"], now: number) => {
  const { revocationNotification } = payload.record;
  return revocationNotification === "pending" &&
    notificationWindowClosed(payload, now)
    ? "failed"
    : revocationNotification;
};

const stages = ({ storage, twg }: NonNullable<StoredRecord["withdrawal"]>) => [
  storage,
  twg,
];

type Payload = Lifecycle["payload"];
type Check = (payload: Payload) => Inconsistency | undefined;

const pendingInconsistency: Check = ({ record, accept, refused }) => {
  if (record.readiness) return "pending-readiness";
  if (record.acceptanceProgress && !accept)
    return "acceptance-progress-without-attempt";
  if (accept && !record.acceptanceProgress && !refused)
    return "acceptance-attempt-without-progress";
  return undefined;
};

const activeInconsistency: Check = ({ record }) => {
  if (!record.readiness) return "active-without-readiness";
  return record.readiness === "confirmed" && record.credentialGeneration !== 1
    ? "ready-without-credential"
    : undefined;
};

const revokedInconsistency: Check = ({ record, revokedAt }) => {
  const { revocationNotification, withdrawal, direction } = record;
  if (!revocationNotification) return "notification-missing";
  if (revocationNotification === "pending" && revokedAt === undefined)
    return "notification-without-revocation-time";
  if (!withdrawal) return undefined;
  if (direction === "outgoing") return "outgoing-withdrawal";
  return stages(withdrawal).some(({ state }) => state === "running")
    ? "withdrawal-running"
    : undefined;
};

const stateInconsistency = {
  pending: pendingInconsistency,
  active: activeInconsistency,
  revoked: revokedInconsistency,
} satisfies Record<StoredRecord["state"], Check>;

const inconsistency: Check = (payload) => {
  const { record, accept, refused } = payload;
  if (!Number.isFinite(Date.parse(record.invitationExpiresAt)))
    return "invitation-expiry-invalid";
  if (refused && record.state !== "pending") return "refused-not-pending";
  if (record.direction === "outgoing" && (accept || record.acceptanceProgress))
    return "outgoing-acceptance";
  return stateInconsistency[record.state](payload);
};

export const withdrawalInProgress = (
  withdrawal: NonNullable<StoredRecord["withdrawal"]>,
) => stages(withdrawal).some(hasQueuedWithdrawalWork);

const withdrawalPhase = ({ direction, withdrawal }: StoredRecord) => {
  if (direction === "outgoing") return "not-applicable";
  if (!withdrawal) return "unknown";
  return withdrawalInProgress(withdrawal) ? "in-progress" : "settled";
};

const sendWindowOpen = (attempt: NonNullable<Payload["ready"]>, now: number) =>
  attempt.sends < maxSends && now < attempt.startedAt + windowMs;

function pendingPhase(
  { accept, refused }: Payload,
  invitationExpired: boolean,
  now: number,
): ConnectionPhase {
  if (refused) return { name: "refused", invitationExpired };
  if (!accept)
    return invitationExpired
      ? { name: "invitation-expired", invitationExpired }
      : { name: "invited", invitationExpired };
  return !invitationExpired && sendWindowOpen(accept, now)
    ? { name: "acceptance-pending", invitationExpired }
    : { name: "acceptance-exhausted", invitationExpired };
}

/**
 * Name the phase of a stored Peer Connection lifecycle at `now`. Records read
 * through the plain key before the lifecycle entity existed are accepted as
 * they are. Pure: the caller supplies the clock and reports `inconsistent`.
 */
export function connectionPhase(
  { payload }: Lifecycle,
  now: number,
): ConnectionPhase {
  const { record } = payload;
  const invitationExpired = now >= Date.parse(record.invitationExpiresAt);
  const notification = notificationAt(payload, now);
  const reason = inconsistency(payload);
  if (reason)
    return {
      name: "inconsistent",
      reason,
      invitationExpired,
      ...(notification && { notification }),
    };
  if (record.state === "revoked")
    return {
      name: "revoked",
      notification: notification as Notification,
      withdrawal: withdrawalPhase(record),
    };
  if (record.state === "active") {
    if (record.readiness === "confirmed") return { name: "ready" };
    const { ready } = payload;
    if (record.direction === "incoming" && ready && !sendWindowOpen(ready, now))
      return { name: "readiness-exhausted" };
    return { name: "readiness-pending" };
  }
  return pendingPhase(payload, invitationExpired, now);
}

export function holdsOutgoingConnectionSlot(lifecycle: Lifecycle, now: number) {
  const { record } = lifecycle.payload;
  if (record.direction !== "outgoing") return false;
  const phase = connectionPhase(lifecycle, now);
  switch (phase.name) {
    case "invited":
    case "readiness-pending":
    case "readiness-exhausted":
    case "ready":
      return true;
    case "invitation-expired":
    case "refused":
    case "acceptance-pending":
    case "acceptance-exhausted":
    case "revoked":
      return false;
    case "inconsistent":
      // Preserve the conservative pre-phase count, including invalid active
      // records, without counting an expired or unparseable pending invitation.
      return (
        record.state === "active" ||
        (record.state === "pending" &&
          Date.parse(record.invitationExpiresAt) > now)
      );
  }
}
