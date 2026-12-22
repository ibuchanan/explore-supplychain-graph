import { createHash } from "node:crypto";
import { ok } from "@forge-ahead/errors";
import * as fc from "fast-check";
import { beforeEach, expect, it, vi } from "vitest";
import type { RetainedDocument } from "../../src/exchange/exchange-commands";

type Row = {
  version: string;
  publication?: string;
  revision?: string;
  payload: unknown;
};

const state = vi.hoisted(() => ({
  records: new Map<string, Row>(),
  onRead: undefined as
    | ((key: string, value: Row | undefined) => Row | undefined)
    | undefined,
  fail: false,
  beforeExecute: undefined as (() => void) | undefined,
  afterCommit: false,
  expectedWrites: 5,
  lifecycle: new Map<string, { revision: string }>(),
}));
vi.mock("@forge/kvs", async (original) => {
  const actual = await original<typeof import("@forge/kvs")>();
  return {
    ...actual,
    kvs: {
      entity: () => ({
        get: async (key: string) => {
          const value = state.records.get(key);
          return state.onRead ? state.onRead(key, value) : value;
        },
      }),
      transact: () => {
        const writes: Array<{
          key: string;
          value: { version: string; payload: unknown };
          conditions?: {
            filters(): Array<{ value?: unknown; condition?: unknown }>;
          };
        }> = [];
        const checks: Array<{
          key: string;
          conditions: NonNullable<(typeof writes)[number]["conditions"]>;
        }> = [];
        const transaction = {
          check(
            key: string,
            options: {
              entityName: string;
              conditions: (typeof checks)[number]["conditions"];
            },
          ) {
            expect(options.entityName).toBe("peer-lifecycle");
            checks.push({ key, conditions: options.conditions });
            return transaction;
          },
          set(
            key: string,
            value: { version: string; payload: unknown },
            options: {
              conditions?: {
                filters(): Array<{ value?: unknown; condition?: unknown }>;
              };
            },
          ) {
            writes.push({ key, value, ...options });
            return transaction;
          },
          async execute() {
            state.beforeExecute?.();
            if (state.fail) throw new Error("storage offline");
            for (const write of [...checks, ...writes]) {
              if (!write.conditions) continue;
              const filters = write.conditions.filters();
              const current = (
                "value" in write
                  ? state.records.get(write.key)
                  : state.lifecycle.get(write.key)
              ) as Record<string, unknown> | undefined;
              for (const raw of filters) {
                const filter = raw as unknown as {
                  property: string;
                  condition: string;
                  values: unknown[];
                };
                const actual = current?.[filter.property];
                if (
                  filter.condition === "NOT_EXISTS"
                    ? actual !== undefined
                    : actual !== filter.values[0]
                )
                  throw new Error("condition failed");
              }
            }
            expect(writes).toHaveLength(state.expectedWrites);
            for (const write of writes) {
              expect(
                Buffer.byteLength(JSON.stringify(write.value)),
              ).toBeLessThan(240 * 1024);
              state.records.set(write.key, structuredClone(write.value));
            }
            if (state.afterCommit) throw new Error("acknowledgment lost");
          },
        };
        return transaction;
      },
    },
  };
});

import { readDeliveryReceipt } from "../../src/exchange/delivery-receipts";
import { exchangeStore } from "../../src/exchange/exchange-storage";
import { recordGraphWrite } from "../../src/exchange/graph-write-journal";
import { nextWithdrawalTarget } from "../../src/exchange/withdrawal-inventory";

function resetMockStorage() {
  state.records.clear();
  state.lifecycle.clear();
  state.expectedWrites = 5;
  state.onRead = undefined;
  state.fail = false;
  state.beforeExecute = undefined;
  state.afterCommit = false;
}

beforeEach(resetMockStorage);

const record: RetainedDocument = {
  document: "stable-source-identity",
  updateSequenceNumber: 1,
  workdown: "😀".repeat(65536),
};
const chunkSize = 65536;
const totalSizeBound = chunkSize * 4;
it("persists publication metadata with atomic guards and carries it across newer receipts", async () => {
  await exchangeStore.compareAndSet("publication", 0, record);
  state.expectedWrites = 1;
  const published = {
    ...record,
    publishedSequence: 1,
    notificationPending: true,
  };
  expect(
    await exchangeStore.compareAndSet("publication", 1, published, {
      revision: (await exchangeStore.read("publication"))?.revision,
    }),
  ).toBe(true);
  expect(await exchangeStore.read("publication")).toMatchObject(published);
  expect(
    await exchangeStore.compareAndSet("publication", 1, published, {
      revision: (await exchangeStore.read("publication"))?.revision,
    }),
  ).toBe(false);
  expect(
    await exchangeStore.compareAndSet(
      "publication",
      1,
      { ...published, notificationPending: false },
      {
        sequence: 1,
        pending: true,
        revision: (await exchangeStore.read("publication"))?.revision,
      },
    ),
  ).toBe(true);
  state.expectedWrites = 5;
  await exchangeStore.compareAndSet("publication", 1, {
    ...published,
    updateSequenceNumber: 2,
    notificationPending: false,
  });
  state.expectedWrites = 1;
  expect(
    await exchangeStore.compareAndSet("publication", 1, published, {
      sequence: 1,
      pending: false,
    }),
  ).toBe(false);
  expect(await exchangeStore.read("publication")).toMatchObject({
    updateSequenceNumber: 2,
    publishedSequence: 1,
  });
});
it("advances publication progress without rewriting Workdown bytes", async () => {
  await exchangeStore.compareAndSet("progress", 0, record);
  const chunkWrites = [...state.records.entries()].filter(([key]) =>
    /:\d$/.test(key),
  );
  state.expectedWrites = 1;
  const progress = await exchangeStore.readProgress("progress");
  if (!progress) throw new Error("Missing retained progress");
  const progressed = {
    ...progress,
    publishedSequence: 1,
    notificationPending: true,
  };
  const reads: string[] = [];
  state.onRead = (key, value) => {
    reads.push(key);
    return value;
  };
  const guard = { revision: progress.revision };
  expect(
    await exchangeStore.compareAndSet("progress", 1, progressed, guard),
  ).toBe(true);
  expect(
    await exchangeStore.compareAndSet("progress", 1, progressed, guard),
  ).toBe(false);
  expect(reads.filter((key) => /:\d$/.test(key))).toEqual([]);
  expect(await exchangeStore.read("progress")).toMatchObject({
    publishedSequence: 1,
    notificationPending: true,
    workdown: record.workdown,
  });
  for (const [key, row] of chunkWrites)
    expect(state.records.get(key)).toEqual(row);
});
it("reads publication progress without loading Workdown chunks", async () => {
  await exchangeStore.compareAndSet("light", 0, {
    ...record,
    publishedSequence: 1,
  });
  const reads: string[] = [];
  state.onRead = (key, value) => {
    reads.push(key);
    return value;
  };
  const progress = await exchangeStore.readProgress("light");
  expect(progress).toMatchObject({
    document: record.document,
    updateSequenceNumber: 1,
    publishedSequence: 1,
  });
  expect(progress).not.toHaveProperty("workdown");
  expect(reads.filter((key) => /:\d$/.test(key))).toEqual([]);
  expect(await exchangeStore.readProgress("absent")).toBeUndefined();
});
it("advances fenced notification progress without loading retained Workdown", async () => {
  const { retryDestination } = await import(
    "../../src/publication/destination"
  );
  const { stageStatus } = await import("../../src/exchange/retry");
  const fence = { connection: "peer", revision: "active" };
  state.lifecycle.set(fence.connection, { revision: fence.revision });
  const snapshot = {
    ...record,
    publishedSequence: 1,
    notificationPending: true,
    notification: stageStatus("pending", 1, null, 0),
  };
  await exchangeStore.compareAndSet("notify", 0, snapshot);
  state.expectedWrites = 1;
  const current = await exchangeStore.read("notify");
  if (!current) throw new Error("Missing retained document");
  const reads: string[] = [];
  state.onRead = (key, value) => {
    reads.push(key);
    return value;
  };
  const notify = vi.fn(async () => ok("delivered" as const));
  await retryDestination(
    exchangeStore,
    { notify },
    current,
    { cloudId: "destination", connection: fence.connection },
    "notify",
    {
      stage: "notification",
      sequence: 1,
      retryCount: 0,
      access: { fence, stillCurrent: async () => true },
    },
  );
  expect(notify).toHaveBeenCalledOnce();
  expect(await exchangeStore.readProgress("notify")).toMatchObject({
    notificationPending: false,
    notification: { state: "succeeded", sequence: 1 },
  });
  expect(reads.filter((key) => /:\d$/.test(key))).toEqual([]);
});
it("rejects corrupt publication metadata rather than exposing a false acknowledgment", async () => {
  await exchangeStore.compareAndSet("corrupt", 0, record);
  const metadata = [...state.records.values()].find(
    (value) => typeof value.payload === "object",
  );
  if (!metadata) throw new Error("Missing metadata fixture");
  metadata.payload = { document: record.document, publishedSequence: 2 };
  await expect(exchangeStore.read("corrupt")).rejects.toThrow(
    "Invalid publication metadata",
  );
});
it("round-trips the exact total UTF-8 storage bound", async () => {
  expect(Buffer.byteLength(record.workdown)).toBe(totalSizeBound);
  expect(await exchangeStore.compareAndSet("at bound", 0, record)).toBe(true);
  expect(await exchangeStore.read("at bound")).toMatchObject(record);
});

it("round-trips UTF-8 around chunk boundaries and preserves bytes after stale writes", async () => {
  const nearby = fc.integer({ min: -4, max: 4 }).map((offset) => ({
    startOffset: offset,
    scalar: "x",
  }));
  const straddling = fc
    .constantFrom("é", "€", "😀", "𐐷")
    .chain((scalar) =>
      fc
        .integer({ min: 1, max: Buffer.byteLength(scalar) - 1 })
        .map((before) => ({ startOffset: -before, scalar })),
    );
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 3 }),
      fc.oneof(nearby, straddling),
      fc.constantFrom("a", "b", "z"),
      fc.string({ maxLength: 8 }),
      async (boundary, { startOffset, scalar }, padding, suffix) => {
        resetMockStorage();
        const key = "scoped identity";
        const prefix = padding.repeat(boundary * chunkSize + startOffset);
        const candidate = {
          ...record,
          workdown: `${prefix}${scalar}${suffix}`,
        };
        const expectedBytes = Buffer.from(candidate.workdown, "utf8");
        const expectRetained = async () => {
          const stored = await exchangeStore.read(key);
          expect(stored).toMatchObject(candidate);
          expect(
            Buffer.from(stored?.workdown ?? "", "utf8").equals(expectedBytes),
          ).toBe(true);
        };

        expect(await exchangeStore.compareAndSet(key, 0, candidate)).toBe(true);
        await expectRetained();
        expect(
          await exchangeStore.compareAndSet(key, 0, {
            ...candidate,
            workdown: "stale bytes",
          }),
        ).toBe(false);
        await expectRetained();
      },
    ),
  );
});

it("updates the retained document after a current compare-and-set", async () => {
  expect(await exchangeStore.compareAndSet("scoped identity", 0, record)).toBe(
    true,
  );
  expect(
    await exchangeStore.compareAndSet("scoped identity", 1, {
      ...record,
      updateSequenceNumber: 2,
      workdown: "latest bytes",
    }),
  ).toBe(true);
  expect(await exchangeStore.read("scoped identity")).toMatchObject({
    ...record,
    updateSequenceNumber: 2,
    workdown: "latest bytes",
  });
});
it("confirms an uncertain atomic write by readback and propagates a failed write", async () => {
  state.afterCommit = true;
  expect(await exchangeStore.compareAndSet("key", 0, record)).toBe(false);
  expect(await exchangeStore.read("key")).toMatchObject(record);
  state.afterCommit = false;
  state.fail = true;
  await expect(exchangeStore.compareAndSet("other", 0, record)).rejects.toThrow(
    "storage offline",
  );
  expect(await exchangeStore.read("other")).toBeUndefined();
});

const readKey = "read-snapshot";
const metadataKey = createHash("sha256").update(readKey).digest("hex");
const chunkKey = `${metadataKey}:0`;
const snapshot = {
  ...record,
  workdown: "retained text 😀",
  publishedSequence: 1,
  notificationPending: false,
};

it("returns undefined for a missing snapshot without reading chunks", async () => {
  const reads: string[] = [];
  state.onRead = (key, value) => {
    reads.push(key);
    return value;
  };
  await expect(exchangeStore.read(readKey)).resolves.toBeUndefined();
  expect(reads).toEqual([metadataKey]);
});

it.each(["version", "publication", "revision"] as const)(
  "retries mixed chunks when the snapshot %s changes",
  async (field) => {
    await exchangeStore.compareAndSet(readKey, 0, snapshot);
    let metadataReads = 0;
    state.onRead = (key, value) => {
      if (key === metadataKey && ++metadataReads === 2 && value)
        return { ...value, [field]: `changed-${field}` };
      if (key === chunkKey && metadataReads === 1) return undefined;
      return value;
    };
    await expect(exchangeStore.read(readKey)).resolves.toMatchObject(snapshot);
    expect(metadataReads).toBe(4);
  },
);

it("bounds retries when the metadata snapshot keeps changing", async () => {
  await exchangeStore.compareAndSet(readKey, 0, snapshot);
  let metadataReads = 0;
  state.onRead = (key, value) =>
    key === metadataKey && value
      ? { ...value, revision: String(++metadataReads) }
      : value;
  await expect(exchangeStore.read(readKey)).rejects.toThrow(
    "Concurrent read unavailable",
  );
  expect(metadataReads).toBe(6);
});

it.each([
  undefined,
  { version: "2", payload: "" },
  { version: "1", payload: null },
])(
  "rejects a stable snapshot with a missing or inconsistent chunk (%j)",
  async (chunk) => {
    await exchangeStore.compareAndSet(readKey, 0, snapshot);
    state.onRead = (key, value) => (key === chunkKey ? chunk : value);
    await expect(exchangeStore.read(readKey)).rejects.toThrow(
      "Inconsistent retained document",
    );
  },
);

it.each([
  ["Invalid retained metadata", { version: "0" }],
  ["Invalid retained metadata", { version: "1.5" }],
  ["Invalid retained metadata", { payload: null }],
  ["Invalid retained metadata", { payload: {} }],
  ["Invalid retained metadata", { payload: { document: 1 } }],
  [
    "Invalid publication metadata",
    { payload: { document: record.document, notificationPending: true } },
  ],
  [
    "Invalid publication metadata",
    { payload: { document: record.document, notificationPending: "false" } },
  ],
  ["Invalid publication metadata", { publication: "[1,true]" }],
] as const)(
  "rejects corrupt stable metadata as %s (%j)",
  async (message, patch) => {
    await exchangeStore.compareAndSet(readKey, 0, snapshot);
    for (const [key, value] of state.records) {
      state.records.set(
        key,
        key === metadataKey
          ? { ...value, ...patch }
          : {
              ...value,
              version: "version" in patch ? patch.version : value.version,
            },
      );
    }
    await expect(exchangeStore.read(readKey)).rejects.toThrow(message);
  },
);

it("reports a lost acknowledgment for a same-sequence commit via the changed revision", async () => {
  await exchangeStore.compareAndSet(readKey, 0, snapshot);
  const before = await exchangeStore.read(readKey);
  const guard = { sequence: 1, pending: false, revision: before?.revision };
  state.expectedWrites = 1;
  state.afterCommit = true;
  await expect(
    exchangeStore.compareAndSet(readKey, 1, snapshot, guard),
  ).resolves.toBe(false);
  const after = await exchangeStore.read(readKey);
  expect(after).toMatchObject(snapshot);
  expect(after?.revision).not.toBe(before?.revision);
});

it("propagates a storage failure when the guarded record remains unchanged", async () => {
  await exchangeStore.compareAndSet(readKey, 0, snapshot);
  const before = await exchangeStore.read(readKey);
  state.fail = true;
  await expect(
    exchangeStore.compareAndSet(readKey, 1, snapshot, {
      sequence: 1,
      pending: false,
      revision: before?.revision,
    }),
  ).rejects.toThrow("storage offline");
  expect(await exchangeStore.read(readKey)).toEqual(before);
});

it("rejects an oversized document without persisting any rows", async () => {
  await expect(
    exchangeStore.compareAndSet(readKey, 0, {
      ...record,
      workdown: `${record.workdown}x`,
    }),
  ).rejects.toThrow("Document exceeds storage bound");
  expect(state.records.size).toBe(0);
});

it.each(["current", "stale", "fence only"] as const)(
  "keeps peer writes atomic with a %s fence",
  async (scenario) => {
    const connection = "peer-connection";
    const fence = { connection, revision: "original" };
    const receipt = {
      digest: "synthetic-digest",
      sequence: 1,
      expiresAt: 1000,
    };
    const operationId = "synthetic-operation";
    state.lifecycle.set(connection, {
      revision: scenario === "stale" ? "replacement" : fence.revision,
    });
    const peer =
      scenario === "fence only" ? { fence } : { fence, operationId, receipt };
    state.expectedWrites = scenario === "fence only" ? 5 : 8;
    const result = exchangeStore.compareAndSet(
      readKey,
      0,
      snapshot,
      undefined,
      peer,
    );
    if (scenario === "stale") {
      await expect(result).rejects.toThrow("condition failed");
      expect(state.records.size).toBe(0);
    } else {
      await expect(result).resolves.toBe(true);
      await expect(exchangeStore.read(readKey)).resolves.toMatchObject(
        snapshot,
      );
    }
    await expect(readDeliveryReceipt(connection, operationId)).resolves.toEqual(
      scenario === "current" ? receipt : undefined,
    );
    expect(state.records.has(`withdrawal-head:${connection}`)).toBe(
      scenario === "current",
    );
  },
);

const graphConnection = "graph-peer";
const graphFence = { connection: graphConnection, revision: "active" };
const graphCursor = createHash("sha256").update("graph-record").digest("hex");
const graphKey = `withdrawal-item:${graphCursor}`;
const graphItem = (unresolved: number) => ({
  next: null,
  externalId: "graph-object",
  graph: { connector: unresolved, other: 2 },
});
function seedGraph(unresolved: number) {
  state.expectedWrites = 1;
  state.lifecycle.set(graphConnection, { revision: graphFence.revision });
  state.records.set(graphKey, {
    version: "initial",
    payload: graphItem(unresolved),
  });
}

it("does not start bookkeeping without a retained inventory item", async () => {
  await expect(
    recordGraphWrite("graph-record", "connector", graphFence),
  ).rejects.toEqual({ kind: "unknown" });
  expect(state.records.size).toBe(0);
});

it("requires a current revision to journal an attempt, but can complete after revocation", async () => {
  seedGraph(1);
  state.lifecycle.set(graphConnection, { revision: "withdrawn" });
  await expect(
    recordGraphWrite("graph-record", "connector", graphFence),
  ).rejects.toThrow("condition failed");
  expect(state.records.get(graphKey)?.payload).toEqual(graphItem(1));
  await recordGraphWrite("graph-record", "connector");
  await recordGraphWrite("graph-record", "connector");
  expect(state.records.get(graphKey)?.payload).toEqual(graphItem(0));
  expect(state.lifecycle.get(graphConnection)).toEqual({
    revision: "withdrawn",
  });
});

it.each([true, false])(
  "confirms a committed bookkeeping write after an acknowledgment is lost (begin: %s)",
  async (begin) => {
    seedGraph(2);
    state.afterCommit = true;
    await expect(
      recordGraphWrite(
        "graph-record",
        "connector",
        begin ? graphFence : undefined,
      ),
    ).resolves.toBeUndefined();
    expect(state.records.get(graphKey)?.payload).toEqual(
      graphItem(begin ? 3 : 1),
    );
  },
);

it.each([true, false])(
  "only retries a journal increment after concurrent modification (begin: %s)",
  async (begin) => {
    seedGraph(1);
    let attempts = 0;
    state.beforeExecute = () => {
      if (++attempts === 1)
        state.records.set(graphKey, {
          version: "competing",
          payload: graphItem(2),
        });
    };
    const write = recordGraphWrite(
      "graph-record",
      "connector",
      begin ? graphFence : undefined,
    );
    if (begin) await expect(write).resolves.toBeUndefined();
    else await expect(write).rejects.toThrow("condition failed");
    expect(attempts).toBe(begin ? 2 : 1);
    expect(state.records.get(graphKey)?.payload).toEqual(
      graphItem(begin ? 3 : 2),
    );
  },
);

it.each([true, false])(
  "does not replay a failed write with unchanged readback (begin: %s)",
  async (begin) => {
    seedGraph(1);
    let attempts = 0;
    state.beforeExecute = () => {
      attempts++;
    };
    state.fail = true;
    await expect(
      recordGraphWrite(
        "graph-record",
        "connector",
        begin ? graphFence : undefined,
      ),
    ).rejects.toThrow("storage offline");
    expect(attempts).toBe(1);
    expect(state.records.get(graphKey)?.payload).toEqual(graphItem(1));
  },
);

it("bounds retries while the inventory version keeps changing", async () => {
  seedGraph(0);
  let attempts = 0;
  state.beforeExecute = () => {
    attempts++;
    state.records.set(graphKey, {
      version: `competing-${attempts}`,
      payload: graphItem(attempts),
    });
  };
  await expect(
    recordGraphWrite("graph-record", "connector", graphFence),
  ).rejects.toThrow("condition failed");
  expect(attempts).toBe(3);
  expect(state.records.get(graphKey)?.payload).toEqual(graphItem(3));
});

it("does not settle withdrawal while a graph write remains unresolved", async () => {
  seedGraph(0);
  await recordGraphWrite("graph-record", "connector", graphFence);
  const remove = vi.fn(async () => ok(undefined));
  const checkpoint = { cursor: graphCursor };
  const pending = await nextWithdrawalTarget(
    graphConnection,
    "twg",
    checkpoint,
    remove,
  );
  expect(await pending._unsafeUnwrap()?.clean()).toEqual({
    outcome: { error: { kind: "unknown" } },
    didWork: true,
  });
  await recordGraphWrite("graph-record", "connector");
  const settled = await nextWithdrawalTarget(
    graphConnection,
    "twg",
    checkpoint,
    remove,
  );
  expect(await settled._unsafeUnwrap()?.clean()).toEqual({
    outcome: { value: undefined },
    didWork: true,
  });
  expect(remove.mock.calls).toEqual([
    ["connector", "graph-object"],
    ["connector", "graph-object"],
  ]);
});
