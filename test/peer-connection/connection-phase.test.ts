import { describe, expect, it } from "vitest";
import { connectionPhase } from "../../src/peer-connection/connection-phase";
import {
  activePeer,
  type Lifecycle,
} from "../../src/peer-connection/connection-storage";

// Expected phases come from the ticket 014 phase list and the rules decided in
// ticket 012: an invitation expires at exactly invitationExpiresAt, and a
// stored pending revocation notification reads failed from revokedAt + 600000.
const now = Date.parse("2026-12-24T12:00:00.000Z");
const later = new Date(now + 3_600_000).toISOString();
const earlier = new Date(now - 1).toISOString();

const base = {
  connectionId: "11111111-1111-4111-8111-111111111111",
  peer: {
    cloudId: "22222222-2222-4222-8222-222222222222",
    environmentId: "33333333-3333-4333-8333-333333333333",
  },
  invitationExpiresAt: later,
} as const;

// Records read through the plain key before the lifecycle entity existed have
// no revision, which is how readLifecycle presents them.
const legacy = (
  record: Partial<Lifecycle["payload"]["record"]>,
): Lifecycle => ({
  revision: "",
  payload: {
    record: { ...base, direction: "incoming", state: "pending", ...record },
  },
});

// Lifecycle entity records, as the handshake, revocation, and withdrawal paths
// write them.
const stored = (
  record: Partial<Lifecycle["payload"]["record"]>,
  payload: Omit<Partial<Lifecycle["payload"]>, "record"> = {},
): Lifecycle => ({
  revision: "44444444-4444-4444-8444-444444444444",
  payload: {
    record: { ...base, direction: "incoming", state: "pending", ...record },
    ...payload,
  },
});
// One accept send, started at startedAt; the send window is 600000 ms.
const attempt = (startedAt: number, sends = 1) => ({
  accept: { operationId: base.connectionId, startedAt, sends, digest: "d" },
});
const sending = { acceptanceProgress: "unconfirmed" } as const;
const active = (readiness: "unconfirmed" | "confirmed") =>
  ({ state: "active", readiness, credentialGeneration: 1 }) as const;
// The Source keeps receipts for the acceptance and readiness it committed.
const receipt = {
  operationId: base.connectionId,
  digest: "d",
  committedAt: now,
};
const receipts = (count: 1 | 2) => ({
  accepted: receipt,
  ...(count === 2 && { readied: receipt, completedAt: now }),
});

type Notification = NonNullable<
  Lifecycle["payload"]["record"]["revocationNotification"]
>;
type StageState = NonNullable<
  Lifecycle["payload"]["record"]["withdrawal"]
>["storage"]["state"];
// A tombstone as revocation writes it; withdrawal stages only for a Destination.
const revoked = (
  direction: "incoming" | "outgoing",
  revocationNotification: Notification,
  revokedAt: number,
  [storage, twg]: StageState[] = [],
): Lifecycle => {
  const stage = (state: StageState | undefined) => ({
    state: state ?? "pending",
    lastFailure: null,
    nextAttemptAt: null,
  });
  return stored(
    {
      direction,
      state: "revoked",
      credentialGeneration: 1,
      revocationNotification,
      ...(storage && {
        withdrawal: { storage: stage(storage), twg: stage(twg) },
      }),
    },
    {
      revokedAt,
      ...(revocationNotification === "pending" && {
        revocation: { operationId: base.connectionId, sends: 1 },
      }),
    },
  );
};

const patch = (
  { revision, payload }: Lifecycle,
  record: Partial<Lifecycle["payload"]["record"]>,
): Lifecycle => ({
  revision,
  payload: { ...payload, record: { ...payload.record, ...record } },
});

describe("connectionPhase", () => {
  it.each<[string, Lifecycle, ReturnType<typeof connectionPhase>]>([
    [
      "legacy imported invitation",
      legacy({}),
      { name: "invited", invitationExpired: false },
    ],
    [
      "legacy invitation one millisecond before expiry",
      legacy({ invitationExpiresAt: new Date(now + 1).toISOString() }),
      { name: "invited", invitationExpired: false },
    ],
    [
      "legacy invitation at exactly its expiry",
      legacy({ invitationExpiresAt: new Date(now).toISOString() }),
      { name: "invitation-expired", invitationExpired: true },
    ],
    [
      "outgoing invitation after expiry",
      legacy({ direction: "outgoing", invitationExpiresAt: earlier }),
      { name: "invitation-expired", invitationExpired: true },
    ],
    [
      "refused acceptance",
      stored({}, { ...attempt(now - 1000), refused: true }),
      { name: "refused", invitationExpired: false },
    ],
    [
      "refused acceptance after the invitation expires",
      stored(
        { invitationExpiresAt: earlier },
        { ...attempt(now - 1000), refused: true },
      ),
      { name: "refused", invitationExpired: true },
    ],
    [
      "acceptance being sent",
      stored(sending, attempt(now - 599_999)),
      { name: "acceptance-sending", invitationExpired: false },
    ],
    [
      "acceptance unconfirmed once the send window closes",
      stored(sending, attempt(now - 600_000)),
      { name: "acceptance-unconfirmed", invitationExpired: false },
    ],
    [
      "acceptance unconfirmed after three sends",
      stored(sending, attempt(now - 1000, 3)),
      { name: "acceptance-unconfirmed", invitationExpired: false },
    ],
    [
      "acceptance unconfirmed once the invitation expires",
      stored({ ...sending, invitationExpiresAt: earlier }, attempt(now - 1000)),
      { name: "acceptance-unconfirmed", invitationExpired: true },
    ],
    [
      "Destination accepted with readiness unconfirmed",
      stored(active("unconfirmed"), attempt(now - 1000)),
      { name: "readiness-unconfirmed" },
    ],
    [
      "Destination readiness exhausted after its send window closes",
      stored(active("unconfirmed"), { ready: attempt(now - 600_000).accept }),
      { name: "readiness-exhausted" },
    ],
    [
      "Destination readiness exhausted after three sends",
      stored(active("unconfirmed"), { ready: attempt(now - 1000, 3).accept }),
      { name: "readiness-exhausted" },
    ],
    [
      "Source accepted with readiness unconfirmed",
      stored({ ...active("unconfirmed"), direction: "outgoing" }, receipts(1)),
      { name: "readiness-unconfirmed" },
    ],
    [
      "Destination ready after the invitation expires",
      stored(
        { ...active("confirmed"), invitationExpiresAt: earlier },
        { ...attempt(now - 1000), completedAt: now - 500 },
      ),
      { name: "ready" },
    ],
    [
      "Source ready",
      stored({ ...active("confirmed"), direction: "outgoing" }, receipts(2)),
      { name: "ready" },
    ],
    [
      "Source revoked with notification pending inside the window",
      revoked("outgoing", "pending", now - 599_999),
      {
        name: "revoked",
        notification: "pending",
        withdrawal: "not-applicable",
      },
    ],
    [
      "Source revoked with stored pending notification as the window closes",
      revoked("outgoing", "pending", now - 600_000),
      { name: "revoked", notification: "failed", withdrawal: "not-applicable" },
    ],
    ...(["acknowledged", "failed", "not-applicable"] as const).map(
      (
        notification,
      ): [string, Lifecycle, ReturnType<typeof connectionPhase>] => [
        `Source revoked with settled ${notification} notification long after the window`,
        revoked("outgoing", notification, now - 3_600_000),
        { name: "revoked", notification, withdrawal: "not-applicable" },
      ],
    ),
    [
      "Destination revoked with withdrawal in progress",
      revoked("incoming", "acknowledged", now - 1000, ["pending", "retrying"]),
      {
        name: "revoked",
        notification: "acknowledged",
        withdrawal: "in-progress",
      },
    ],
    [
      "Destination revoked with withdrawal settled",
      revoked("incoming", "pending", now - 1000, ["succeeded", "not-required"]),
      { name: "revoked", notification: "pending", withdrawal: "settled" },
    ],
    [
      "Destination revoked with withdrawal stopped on terminal failures",
      revoked("incoming", "failed", now - 1000, ["exhausted", "unknown"]),
      { name: "revoked", notification: "failed", withdrawal: "settled" },
    ],
    [
      "legacy Destination revoked before withdrawal was tracked",
      revoked("incoming", "acknowledged", now - 1000),
      { name: "revoked", notification: "acknowledged", withdrawal: "unknown" },
    ],
  ])("%s", (_name, lifecycle, phase) => {
    expect(connectionPhase(lifecycle, now)).toEqual(phase);
    const { record } = lifecycle.payload;
    for (const direction of ["incoming", "outgoing"] as const) {
      expect(activePeer(lifecycle, base.connectionId, direction, now)).toBe(
        phase.name === "ready" && record.direction === direction,
      );
    }
    expect(activePeer(lifecycle, "different-id", record.direction, now)).toBe(
      false,
    );
  });

  // No writer produces these. The phase names the inconsistency and carries
  // the facts a reader reported before, so readers can fall back unchanged.
  const pendingRevocation = revoked("outgoing", "pending", now - 600_000);
  delete pendingRevocation.payload.revokedAt;
  const unnotified = revoked("outgoing", "acknowledged", now - 1000);
  delete unnotified.payload.record.revocationNotification;
  it.each<
    [string, Lifecycle, string, Partial<ReturnType<typeof connectionPhase>>]
  >([
    [
      "unparseable invitation expiry",
      legacy({ invitationExpiresAt: "not-a-time" }),
      "invitation-expiry-invalid",
      { invitationExpired: false },
    ],
    [
      "refusal on an active Connection",
      stored(active("unconfirmed"), { refused: true }),
      "refused-not-pending",
      { invitationExpired: false },
    ],
    [
      "acceptance attempt on the Source",
      stored({ ...sending, direction: "outgoing" }, attempt(now - 1000)),
      "outgoing-acceptance",
      { invitationExpired: false },
    ],
    [
      "acceptance progress without an attempt",
      stored(sending),
      "acceptance-progress-without-attempt",
      { invitationExpired: false },
    ],
    [
      "acceptance attempt without progress or refusal",
      stored({ invitationExpiresAt: earlier }, attempt(now - 1000)),
      "acceptance-attempt-without-progress",
      { invitationExpired: true },
    ],
    [
      "readiness before acceptance",
      stored({ readiness: "unconfirmed" }),
      "pending-readiness",
      { invitationExpired: false },
    ],
    [
      "active without readiness",
      stored({ state: "active", credentialGeneration: 1 }),
      "active-without-readiness",
      { invitationExpired: false },
    ],
    [
      "ready without the operational credential generation",
      stored({ state: "active", readiness: "confirmed" }),
      "ready-without-credential",
      { invitationExpired: false },
    ],
    [
      "revoked without a notification status",
      unnotified,
      "notification-missing",
      { invitationExpired: false },
    ],
    [
      "pending notification without a revocation time",
      pendingRevocation,
      "notification-without-revocation-time",
      { invitationExpired: false, notification: "pending" },
    ],
    [
      "withdrawal on a revoked Source",
      patch(
        revoked("incoming", "failed", now - 1000, ["succeeded", "succeeded"]),
        {
          direction: "outgoing",
        },
      ),
      "outgoing-withdrawal",
      { invitationExpired: false, notification: "failed" },
    ],
    [
      "withdrawal stage recorded as running",
      revoked("incoming", "pending", now - 600_000, ["running", "succeeded"]),
      "withdrawal-running",
      { invitationExpired: false, notification: "failed" },
    ],
  ])("%s is inconsistent", (_name, lifecycle, reason, facts) => {
    expect(connectionPhase(lifecycle, now)).toEqual({
      name: "inconsistent",
      reason,
      ...facts,
    });
  });
});
