import { ok } from "@forge-ahead/errors";
import { beforeEach, expect, it, vi } from "vitest";

vi.mock("@forge/kvs", async (original) =>
  (await import("./exchange-kvs-fake")).fakeKvs(
    await original<typeof import("@forge/kvs")>(),
  ),
);

import {
  type GraphWrite,
  recordGraphWrite,
} from "../../src/exchange/graph-write-journal";
import { nextWithdrawalTarget } from "../../src/exchange/withdrawal-inventory";
import { sha256 } from "../support/exchange-keys";
import { resetMockStorage, state } from "./exchange-kvs-fake";

beforeEach(resetMockStorage);

const graphConnection = "graph-peer";
const graphFence = { connection: graphConnection, revision: "active" };
const beginWrite = { operation: "begin", fence: graphFence } as const;
const completeWrite = { operation: "complete" } as const;
const graphCursor = sha256("graph-record");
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

it("takes begin or complete as an explicit operation", async () => {
  seedGraph(0);
  await recordGraphWrite("graph-record", "connector", {
    operation: "begin",
    fence: graphFence,
  });
  expect(state.records.get(graphKey)?.payload).toEqual(graphItem(1));
  await recordGraphWrite("graph-record", "connector", {
    operation: "complete",
  });
  expect(state.records.get(graphKey)?.payload).toEqual(graphItem(0));
});

it("refuses an unfenced begin or a fenced complete at compile time", () => {
  const invalid = [
    // @ts-expect-error A begin must pass the delivery fence.
    { operation: "begin" } satisfies GraphWrite,
    // @ts-expect-error A complete never re-checks the fence.
    { operation: "complete", fence: graphFence } satisfies GraphWrite,
  ];
  expect(invalid).toHaveLength(2);
});

it("does not start bookkeeping without a retained inventory item", async () => {
  await expect(
    recordGraphWrite("graph-record", "connector", beginWrite),
  ).rejects.toEqual({ kind: "unknown" });
  expect(state.records.size).toBe(0);
});

it("requires a current revision to journal an attempt, but can complete after revocation", async () => {
  seedGraph(1);
  state.lifecycle.set(graphConnection, { revision: "withdrawn" });
  await expect(
    recordGraphWrite("graph-record", "connector", beginWrite),
  ).rejects.toThrow("condition failed");
  expect(state.records.get(graphKey)?.payload).toEqual(graphItem(1));
  await recordGraphWrite("graph-record", "connector", completeWrite);
  await recordGraphWrite("graph-record", "connector", completeWrite);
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
        begin ? beginWrite : completeWrite,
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
      begin ? beginWrite : completeWrite,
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
        begin ? beginWrite : completeWrite,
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
    recordGraphWrite("graph-record", "connector", beginWrite),
  ).rejects.toThrow("condition failed");
  expect(attempts).toBe(3);
  expect(state.records.get(graphKey)?.payload).toEqual(graphItem(3));
});

it("does not settle withdrawal while a graph write remains unresolved", async () => {
  seedGraph(0);
  await recordGraphWrite("graph-record", "connector", beginWrite);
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
  await recordGraphWrite("graph-record", "connector", completeWrite);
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
