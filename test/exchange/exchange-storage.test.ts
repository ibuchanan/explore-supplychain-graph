import { ok } from "@forge-ahead/errors";
import * as fc from "fast-check";
import { beforeEach, expect, it, vi } from "vitest";
import type { RetainedDocument } from "../../src/exchange/exchange-commands";

vi.mock("@forge/kvs", async (original) =>
  (await import("./exchange-kvs-fake")).fakeKvs(
    await original<typeof import("@forge/kvs")>(),
  ),
);

import { readDeliveryReceipt } from "../../src/exchange/delivery-receipts";
import { exchangeStore as roleStore } from "../../src/exchange/exchange-storage";
import { sha256 } from "../support/exchange-keys";
import { type OpaqueStore, testKey } from "./exchange-fixtures";
import { resetMockStorage, state } from "./exchange-kvs-fake";

// Storage mechanics are role-blind, so most cases use plain string keys.
const exchangeStore: OpaqueStore = roleStore;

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
  const notifyKey = testKey("notify");
  const current = await roleStore.read(notifyKey);
  if (!current) throw new Error("Missing retained document");
  const reads: string[] = [];
  state.onRead = (key, value) => {
    reads.push(key);
    return value;
  };
  const notify = vi.fn(async () => ok("delivered" as const));
  await retryDestination(
    roleStore,
    { notify },
    current,
    { cloudId: "destination", connection: fence.connection },
    notifyKey,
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
it("rejects a stored pending notification without a published sequence", async () => {
  const key = "pending-without-publication";
  state.records.set(sha256(key), {
    version: "1",
    publication: "[null,true]",
    payload: { document: record.document, notificationPending: true },
  });

  await expect(exchangeStore.readProgress(key)).rejects.toThrow(
    "Invalid publication metadata",
  );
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
  expect(await exchangeStore.compareAndSet("key", 0, record)).toBe(true);
  expect(await exchangeStore.read("key")).toMatchObject(record);
  state.afterCommit = false;
  state.fail = true;
  await expect(exchangeStore.compareAndSet("other", 0, record)).rejects.toThrow(
    "storage offline",
  );
  expect(await exchangeStore.read("other")).toBeUndefined();
});

const readKey = "read-snapshot";
const metadataKey = sha256(readKey);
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

it("confirms a same-sequence commit after a lost acknowledgment via its revision", async () => {
  await exchangeStore.compareAndSet(readKey, 0, snapshot);
  const before = await exchangeStore.read(readKey);
  const guard = { sequence: 1, pending: false, revision: before?.revision };
  state.expectedWrites = 1;
  state.afterCommit = true;
  await expect(
    exchangeStore.compareAndSet(readKey, 1, snapshot, guard),
  ).resolves.toBe(true);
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
