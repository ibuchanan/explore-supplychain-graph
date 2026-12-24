import { err, ok } from "@forge-ahead/errors";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { nextWithdrawalTarget } from "../../src/exchange/withdrawal-inventory";
import type { Lifecycle } from "../../src/peer-connection/connection-storage";

const mocks = vi.hoisted(() => ({
  read: vi.fn<(connection: string) => Promise<Lifecycle | undefined>>(),
  write:
    vi.fn<
      (before: Lifecycle, payload: Lifecycle["payload"]) => Promise<void>
    >(),
  target: vi.fn<typeof nextWithdrawalTarget>(),
  push: vi.fn(),
}));
vi.mock("@forge/events", () => ({
  Queue: class {
    push = mocks.push;
  },
}));
vi.mock("../../src/adapters/twg/graph", () => ({
  removeWorkdownObject: vi.fn(),
}));
vi.mock("../../src/exchange/withdrawal-inventory", () => ({
  nextWithdrawalTarget: mocks.target,
}));
vi.mock("../../src/peer-connection/connection-storage", () => ({
  readLifecycle: mocks.read,
  writeLifecycle: mocks.write,
}));

import { consumeWithdrawal } from "../../src/exchange/withdrawal";

const connection = "00000000-0000-4000-8000-000000000001";
const now = Date.parse("2026-11-20T14:00:00Z");
const pending = {
  state: "pending",
  lastFailure: null,
  nextAttemptAt: null,
} as const;
const done = { ...pending, state: "not-required" } as const;
function lifecycle(): Lifecycle {
  return {
    revision: "initial",
    payload: {
      record: {
        connectionId: connection,
        direction: "incoming",
        state: "revoked",
        peer: { cloudId: "peer", environmentId: "test" },
        invitationExpiresAt: new Date(now).toISOString(),
        withdrawalTracked: true,
        withdrawal: { storage: done, twg: pending },
      },
      withdrawalProgress: {
        twg: { attempts: 0, cursor: "current", connectorIndex: 0 },
      },
    },
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(Date, "now").mockReturnValue(now);
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  mocks.read.mockResolvedValue(lifecycle());
  mocks.target.mockResolvedValue(ok(null));
});
afterEach(() => vi.restoreAllMocks());

it("retains the current checkpoint on a retryable cleanup failure", async () => {
  mocks.target.mockResolvedValue(
    ok({
      next: { cursor: "next", connectorIndex: 1 },
      clean: async () => ({ outcome: err({ kind: "unknown" }), didWork: true }),
    }),
  );
  await consumeWithdrawal(connection);
  const payload = mocks.write.mock.calls[0]?.[1];
  expect(payload?.withdrawalProgress?.twg).toEqual({
    attempts: 1,
    cursor: "current",
    connectorIndex: 0,
    didWork: true,
  });
  expect(payload?.record.withdrawal?.twg).toEqual({
    state: "retrying",
    lastFailure: "unknown",
    nextAttemptAt: new Date(now + 5000).toISOString(),
  });
  expect(mocks.push).toHaveBeenCalledWith({
    body: { kind: "withdrawal", connectionId: connection },
    delayInSeconds: 5,
    concurrency: { key: `withdrawal:${connection}`, limit: 1 },
  });
});

it("advances past a terminal target and retains its failure after cleanup finishes", async () => {
  mocks.target.mockResolvedValueOnce(
    ok({
      next: { cursor: "next", connectorIndex: 0 },
      clean: async () => ({
        outcome: err({ kind: "authorization" }),
        didWork: false,
      }),
    }),
  );
  await consumeWithdrawal(connection);
  const payload = mocks.write.mock.calls[0]?.[1];
  if (!payload) throw new Error("Expected a persisted checkpoint");
  const failure = {
    state: "failed",
    lastFailure: "authorization",
    nextAttemptAt: null,
  };
  expect(payload.withdrawalProgress?.twg).toMatchObject({
    attempts: 0,
    cursor: "next",
    failure,
  });
  expect(payload.record.withdrawal?.twg).toEqual(pending);
  mocks.read.mockResolvedValue({ revision: "advanced", payload });
  mocks.push.mockClear();
  await consumeWithdrawal(connection);
  expect(mocks.write.mock.calls[1]?.[1].record.withdrawal?.twg).toEqual(
    failure,
  );
  expect(mocks.push).not.toHaveBeenCalled();
});

it.each([false, true])(
  "only merges a lifecycle race if the checkpoint still matches (advanced: %s)",
  async (advanced) => {
    const before = lifecycle();
    const latest = lifecycle();
    latest.revision = "concurrent";
    latest.payload.record.revocationNotification = "acknowledged";
    if (advanced)
      latest.payload.withdrawalProgress = {
        twg: { attempts: 0, cursor: "other" },
      };
    mocks.read.mockResolvedValueOnce(before).mockResolvedValueOnce(latest);
    mocks.write.mockRejectedValueOnce(new Error("compare-and-set conflict"));
    await consumeWithdrawal(connection);
    expect(mocks.target).toHaveBeenCalledOnce();
    if (advanced) expect(mocks.write).toHaveBeenCalledOnce();
    else
      expect(mocks.write.mock.calls[1]).toEqual([
        latest,
        expect.objectContaining({
          record: expect.objectContaining({
            revocationNotification: "acknowledged",
            withdrawal: { storage: done, twg: done },
          }),
        }),
      ]);
    expect(mocks.push).not.toHaveBeenCalled();
  },
);

it("does not run cleanup or write a checkpoint before a retry is due", async () => {
  const before = lifecycle();
  before.payload.record.withdrawal = {
    storage: done,
    twg: {
      state: "retrying",
      lastFailure: "unknown",
      nextAttemptAt: new Date(now + 1200).toISOString(),
    },
  };
  mocks.read.mockResolvedValue(before);
  await consumeWithdrawal(connection);
  expect(mocks.target).not.toHaveBeenCalled();
  expect(mocks.write).not.toHaveBeenCalled();
  expect(mocks.push).toHaveBeenCalledWith(
    expect.objectContaining({ delayInSeconds: 2 }),
  );
});

it("propagates a storage error with no revision change", async () => {
  const failure = new Error("storage offline");
  mocks.write.mockRejectedValueOnce(failure);
  await expect(consumeWithdrawal(connection)).rejects.toBe(failure);
  expect(mocks.write).toHaveBeenCalledOnce();
  expect(mocks.push).not.toHaveBeenCalled();
});

it("does not treat running as withdrawal work because withdrawal never claims it", async () => {
  const before = lifecycle();
  before.payload.record.withdrawal = {
    storage: done,
    twg: { ...pending, state: "running" },
  };
  mocks.read.mockResolvedValue(before);
  await consumeWithdrawal(connection);
  expect(mocks.target).not.toHaveBeenCalled();
  expect(mocks.write).not.toHaveBeenCalled();
  expect(mocks.push).not.toHaveBeenCalled();
});
