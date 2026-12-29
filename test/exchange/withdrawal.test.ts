import { err, ok } from "@forge-ahead/errors";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  type InventoryItem,
  itemKey,
  withdrawalStageStep,
} from "../../src/exchange/withdrawal-inventory";
import type { Lifecycle } from "../../src/peer-connection/connection-storage";

const mocks = vi.hoisted(() => ({
  read: vi.fn<(connection: string) => Promise<Lifecycle | undefined>>(),
  write:
    vi.fn<
      (before: Lifecycle, payload: Lifecycle["payload"]) => Promise<void>
    >(),
  inventory:
    vi.fn<
      (
        key: string,
      ) => Promise<{ version: string; payload: unknown } | undefined>
    >(),
  remove: vi.fn(),
  push: vi.fn(),
}));
vi.mock("@forge/events", () => ({
  Queue: class {
    push = mocks.push;
  },
}));
vi.mock("@forge/kvs", () => ({
  kvs: { entity: () => ({ get: mocks.inventory }) },
}));
vi.mock("../../src/adapters/twg/graph", () => ({
  removeWorkdownObject: mocks.remove,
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

const headKey = `withdrawal-head:${connection}`;
const row = (payload: unknown) => ({ version: "test", payload });
const item = (next: InventoryItem["next"]) =>
  row({
    next,
    externalId: "workdown",
    graph: { connector: 0 },
  } satisfies InventoryItem);

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(Date, "now").mockReturnValue(now);
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  mocks.read.mockResolvedValue(lifecycle());
  mocks.inventory.mockImplementation(async (key) => {
    if (key === headKey) return row("current");
    return key === itemKey("current") ? item(null) : undefined;
  });
  mocks.remove.mockResolvedValue(ok(undefined));
});
afterEach(() => vi.restoreAllMocks());

it("reports exhaustion when the withdrawal inventory is empty", async () => {
  mocks.inventory.mockResolvedValueOnce(undefined);

  await expect(
    withdrawalStageStep(
      connection,
      "twg",
      { kind: "not-started" },
      mocks.remove,
    ),
  ).resolves.toStrictEqual({
    resolved: { kind: "exhausted" },
    next: { kind: "exhausted" },
    didWork: false,
  });
  expect(mocks.remove).not.toHaveBeenCalled();
});

it("returns the resolved head even when the inventory item is missing, without changing its input", async () => {
  const position = Object.freeze({ kind: "not-started" } as const);
  mocks.inventory.mockResolvedValueOnce(row("missing"));

  await expect(
    withdrawalStageStep(connection, "twg", position, mocks.remove),
  ).resolves.toStrictEqual({
    resolved: { kind: "at-item", cursor: "missing", connectorIndex: 0 },
    didWork: false,
    failure: { kind: "unknown" },
  });
});

const current = {
  kind: "at-item",
  cursor: "current",
  connectorIndex: 0,
} as const;
const next = { kind: "at-item", cursor: "next", connectorIndex: 0 } as const;

it("cleans the recorded graph target and returns the next position", async () => {
  mocks.inventory.mockResolvedValueOnce(item("next"));

  await expect(
    withdrawalStageStep(connection, "twg", current, mocks.remove),
  ).resolves.toStrictEqual({ resolved: current, next, didWork: true });
  expect(mocks.remove).toHaveBeenCalledWith("connector", "workdown");
});

it("preserves a returned cleanup failure and the next position", async () => {
  mocks.inventory.mockResolvedValueOnce(item("next"));
  mocks.remove.mockResolvedValueOnce(err({ kind: "authorization" }));

  await expect(
    withdrawalStageStep(connection, "twg", current, mocks.remove),
  ).resolves.toStrictEqual({
    resolved: current,
    next,
    didWork: false,
    failure: { kind: "authorization" },
  });
});

it("classifies a thrown cleanup failure without losing the next position", async () => {
  mocks.inventory.mockResolvedValueOnce(item("next"));
  mocks.remove.mockRejectedValueOnce(new Error("unavailable"));

  await expect(
    withdrawalStageStep(connection, "twg", current, mocks.remove),
  ).resolves.toStrictEqual({
    resolved: current,
    next,
    didWork: false,
    failure: { kind: "unknown" },
  });
});

it("retains the current checkpoint on a retryable cleanup failure", async () => {
  mocks.inventory.mockResolvedValueOnce(
    row({ next: "next", externalId: "workdown", graph: { connector: 1 } }),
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
  mocks.inventory.mockResolvedValueOnce(item("next"));
  mocks.inventory.mockResolvedValueOnce(item(null));
  mocks.remove.mockResolvedValueOnce(err({ kind: "authorization" }));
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
    expect(mocks.remove).toHaveBeenCalledOnce();
    if (advanced) expect(mocks.write).toHaveBeenCalledOnce();
    else
      expect(mocks.write.mock.calls[1]).toEqual([
        latest,
        expect.objectContaining({
          record: expect.objectContaining({
            revocationNotification: "acknowledged",
            withdrawal: { storage: done, twg: { ...done, state: "succeeded" } },
          }),
          withdrawalProgress: expect.objectContaining({
            twg: {
              attempts: 0,
              cursor: null,
              connectorIndex: 0,
              didWork: true,
            },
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
  expect(mocks.inventory).not.toHaveBeenCalled();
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
  expect(mocks.inventory).not.toHaveBeenCalled();
  expect(mocks.write).not.toHaveBeenCalled();
  expect(mocks.push).not.toHaveBeenCalled();
});

it.each(["read", "clean"])(
  "persists the resolved inventory head when the first target fails to %s",
  async (operation) => {
    const before = lifecycle();
    before.payload.withdrawalProgress = { twg: { attempts: 0 } };
    mocks.read.mockResolvedValue(before);
    if (operation === "read")
      mocks.inventory
        .mockResolvedValueOnce(row("current"))
        .mockRejectedValueOnce(new Error("unavailable"));
    else mocks.remove.mockRejectedValueOnce(new Error("unavailable"));

    await consumeWithdrawal(connection);

    const payload = mocks.write.mock.calls[0]?.[1];
    expect(payload?.withdrawalProgress?.twg).toStrictEqual({
      attempts: 1,
      cursor: "current",
    });
    expect(payload?.record.withdrawal?.twg).toEqual({
      state: "retrying",
      lastFailure: "unknown",
      nextAttemptAt: new Date(now + 5000).toISOString(),
    });
  },
);
