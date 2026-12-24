import { describe, expect, it } from "vitest";
import type { Lifecycle } from "../../src/peer-connection/connection-storage";
import { revocation } from "../../src/peer-connection/revocation-transitions";

// Starting phases come from the ticket 014 phase table; resulting payloads are
// the ones revocation and withdrawal wrote before ticket 016, written out by
// hand. The ten-minute window and its closed boundary come from ticket 012.
const now = Date.parse("2026-12-24T12:00:00.000Z");
const windowMs = 600_000;
const later = new Date(now + 3_600_000).toISOString();
const id = "11111111-1111-4111-8111-111111111111";
const operation = "55555555-5555-4555-8555-555555555555";
const peer = {
  cloudId: "22222222-2222-4222-8222-222222222222",
  environmentId: "33333333-3333-4333-8333-333333333333",
};

type Record = Lifecycle["payload"]["record"];
const lifecycle = (
  record: Partial<Record>,
  payload: Omit<Partial<Lifecycle["payload"]>, "record"> = {},
): Lifecycle => ({
  revision: "44444444-4444-4444-8444-444444444444",
  payload: {
    record: {
      connectionId: id,
      peer,
      invitationExpiresAt: later,
      direction: "incoming",
      state: "pending",
      ...record,
    },
    ...payload,
  },
});
const receipt = { operationId: operation, digest: "d", committedAt: now };
const queued = {
  state: "pending",
  lastFailure: null,
  nextAttemptAt: null,
} as const;
const ready = {
  state: "active",
  readiness: "confirmed",
  credentialGeneration: 1,
} as const;

describe("revoke", () => {
  it("tombstones a ready Destination with a pending notification and withdrawal", () => {
    const before = lifecycle(ready, {
      accept: { operationId: id, startedAt: now - 9, sends: 1, digest: "a" },
      completedAt: now - 5,
    });
    expect(
      revocation.revoke(before, now, {
        notification: "pending",
        operationId: operation,
      }),
    ).toEqual({
      payload: {
        record: {
          ...before.payload.record,
          state: "revoked",
          withdrawal: { storage: queued, twg: queued },
          revocationNotification: "pending",
        },
        revokedAt: now,
        revocation: { operationId: operation, sends: 0 },
      },
    });
  });

  it("tombstones a Source without withdrawal when no peer was bound", () => {
    const before = lifecycle({ direction: "outgoing" });
    expect(
      revocation.revoke(before, now, { notification: "not-applicable" }),
    ).toEqual({
      payload: {
        record: {
          ...before.payload.record,
          state: "revoked",
          revocationNotification: "not-applicable",
        },
        revokedAt: now,
      },
    });
  });

  it("records the peer's own revocation as an acknowledged notification", () => {
    const before = lifecycle(
      { state: "active", readiness: "unconfirmed" },
      {
        accept: { operationId: id, startedAt: now - 9, sends: 1, digest: "a" },
      },
    );
    expect(
      revocation.revoke(before, now, { notification: "acknowledged", receipt }),
    ).toEqual({
      payload: {
        record: {
          ...before.payload.record,
          state: "revoked",
          withdrawal: { storage: queued, twg: queued },
          revocationNotification: "acknowledged",
          credentialGeneration: 1,
        },
        revokedAt: now,
        revocationReceipt: receipt,
      },
    });
  });

  it("refuses a record that is already revoked, however it reads", () => {
    const revoked = { ...ready, state: "revoked" } as const;
    const failed = { notification: "failed" } as const;
    expect(
      revocation.revoke(
        lifecycle({ ...revoked, revocationNotification: "failed" }),
        now,
        failed,
      ),
    ).toEqual({ disallowed: "revoked" });
    expect(
      revocation.revoke(
        lifecycle(
          { ...revoked, revocationNotification: "failed" },
          { refused: true },
        ),
        now,
        failed,
      ),
    ).toEqual({ disallowed: "revoked" });
  });
});

// A revoked Destination whose notification is still being sent.
const revokedAt = now - 1000;
const notifying = (sends: number, record: Partial<Record> = {}) =>
  lifecycle(
    {
      ...ready,
      state: "revoked",
      revocationNotification: "pending",
      withdrawal: { storage: queued, twg: queued },
      ...record,
    },
    { revokedAt, revocation: { operationId: operation, sends } },
  );

describe("recordNotificationSend", () => {
  it("counts one more send before it leaves", () => {
    const before = notifying(0);
    expect(revocation.recordNotificationSend(before, now)).toEqual({
      payload: {
        ...before.payload,
        revocation: { operationId: operation, sends: 1 },
      },
    });
  });

  it("allows one send plus three retries", () => {
    expect(revocation.recordNotificationSend(notifying(3), now)).toEqual({
      payload: {
        ...notifying(3).payload,
        revocation: { operationId: operation, sends: 4 },
      },
    });
    expect(revocation.recordNotificationSend(notifying(4), now)).toEqual({
      disallowed: "budget-exhausted",
    });
  });

  it("refuses once the window has closed, at exactly ten minutes", () => {
    expect(
      revocation.recordNotificationSend(notifying(1), revokedAt + windowMs - 1),
    ).toHaveProperty("payload");
    expect(
      revocation.recordNotificationSend(notifying(1), revokedAt + windowMs),
    ).toEqual({ disallowed: "window-closed" });
  });

  it("refuses a settled notification and an unrevoked record", () => {
    expect(
      revocation.recordNotificationSend(
        notifying(1, { revocationNotification: "acknowledged" }),
        now,
      ),
    ).toEqual({ disallowed: "notification-settled" });
    expect(revocation.recordNotificationSend(lifecycle(ready), now)).toEqual({
      disallowed: "ready",
    });
  });
});

describe("settleNotification", () => {
  const settledAs = (before: Lifecycle, status: string) => ({
    payload: {
      ...before.payload,
      record: { ...before.payload.record, revocationNotification: status },
    },
  });

  it("settles a verified reply read inside the window as acknowledged", () => {
    const before = notifying(1);
    expect(
      revocation.settleNotification(before, revokedAt + windowMs - 1, {
        status: "acknowledged",
      }),
    ).toEqual(settledAs(before, "acknowledged"));
  });

  it("never settles a reply read at or after the window as acknowledged", () => {
    for (const at of [revokedAt + windowMs, revokedAt + windowMs + 1])
      expect(
        revocation.settleNotification(notifying(1), at, {
          status: "acknowledged",
        }),
      ).toEqual({ disallowed: "late-acknowledgment" });
  });

  it("stores failed whenever a pending notification gives up", () => {
    const before = notifying(4);
    for (const at of [now, revokedAt + windowMs])
      expect(
        revocation.settleNotification(before, at, { status: "failed" }),
      ).toEqual(settledAs(before, "failed"));
  });

  it("refuses to settle a notification twice", () => {
    expect(
      revocation.settleNotification(
        notifying(1, { revocationNotification: "acknowledged" }),
        now,
        { status: "failed" },
      ),
    ).toEqual({ disallowed: "notification-settled" });
  });

  it("acknowledges with the peer's own revocation, once, inside the window", () => {
    const before = notifying(4, { revocationNotification: "failed" });
    expect(
      revocation.settleNotification(before, now, {
        status: "acknowledged",
        receipt,
      }),
    ).toEqual({
      payload: {
        ...settledAs(before, "acknowledged").payload,
        revocationReceipt: receipt,
      },
    });
    const received = lifecycle(before.payload.record, {
      ...before.payload,
      revocationReceipt: receipt,
    });
    expect(
      revocation.settleNotification(received, now, {
        status: "acknowledged",
        receipt,
      }),
    ).toEqual({ disallowed: "receipt-recorded" });
    expect(
      revocation.settleNotification(before, revokedAt + windowMs, {
        status: "acknowledged",
        receipt,
      }),
    ).toEqual({ disallowed: "late-acknowledgment" });
  });

  it("refuses an unrevoked record", () => {
    expect(
      revocation.settleNotification(lifecycle(ready), now, {
        status: "failed",
      }),
    ).toEqual({ disallowed: "ready" });
  });
});

describe("advanceWithdrawal", () => {
  const basis = { twg: { attempts: 0, cursor: "c1", connectorIndex: 0 } };
  const withdrawing = (record: Partial<Record> = {}, progress = basis) =>
    lifecycle(
      {
        state: "revoked",
        credentialGeneration: 1,
        revocationNotification: "pending",
        withdrawal: {
          storage: { ...queued, state: "not-required" },
          twg: queued,
        },
        ...record,
      },
      { revokedAt, withdrawalProgress: progress },
    );
  const outcome = {
    withdrawal: {
      storage: { ...queued, state: "not-required" },
      twg: { ...queued, state: "succeeded" },
    },
    progress: {
      twg: { attempts: 0, cursor: null, connectorIndex: 0, didWork: true },
    },
    basis,
  } as const;

  it("stores the worker's stage outcomes and checkpoints", () => {
    const before = withdrawing();
    expect(revocation.advanceWithdrawal(before, now, outcome)).toEqual({
      payload: {
        ...before.payload,
        record: { ...before.payload.record, withdrawal: outcome.withdrawal },
        withdrawalProgress: outcome.progress,
      },
    });
  });

  it("keeps a notification change made while the worker ran", () => {
    const latest = withdrawing({ revocationNotification: "acknowledged" });
    const result = revocation.advanceWithdrawal(latest, now, outcome);
    expect(result).toHaveProperty(
      "payload.record.revocationNotification",
      "acknowledged",
    );
  });

  it("lets a worker that already advanced the checkpoint win", () => {
    const latest = withdrawing(
      {},
      {
        twg: { attempts: 0, cursor: "c2", connectorIndex: 0 },
      },
    );
    expect(revocation.advanceWithdrawal(latest, now, outcome)).toEqual({
      disallowed: "checkpoint-advanced",
    });
  });

  it("still withdraws a record stored without a notification", () => {
    const before = withdrawing();
    delete before.payload.record.revocationNotification;
    expect(revocation.advanceWithdrawal(before, now, outcome)).toHaveProperty(
      "payload",
    );
  });

  it("refuses settled withdrawal, a Source, and an unrevoked record", () => {
    const settled = withdrawing({ withdrawal: outcome.withdrawal });
    expect(revocation.advanceWithdrawal(settled, now, outcome)).toEqual({
      disallowed: "withdrawal-settled",
    });
    const source = withdrawing({ direction: "outgoing" });
    delete source.payload.record.withdrawal;
    expect(revocation.advanceWithdrawal(source, now, outcome)).toEqual({
      disallowed: "wrong-direction",
    });
    expect(
      revocation.advanceWithdrawal(lifecycle(ready), now, outcome),
    ).toEqual({ disallowed: "ready" });
  });
});
