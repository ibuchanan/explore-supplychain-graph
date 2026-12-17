import { expect, it, vi } from "vitest";
import { createGraphConnectionHandler } from "../../../src/adapters/twg/graph";

it("schedules restoration when Forge binds a replacement connector", async () => {
  const records = new Map<string, string>();
  const replay = vi.fn();
  const handler = createGraphConnectionHandler({
    get: async (key) => records.get(key),
    set: async (key, value) => {
      records.set(key, value);
    },
    remove: async (key) => {
      records.delete(key);
    },
    replay,
  });
  const cloudId = "00000000-0000-4000-8000-000000000001";
  const context = { installContext: `ari:cloud:jira::site/${cloudId}` };
  await handler({ action: "CREATED", connectionId: "previous" }, context);
  replay.mockClear();
  await handler({ action: "DELETED", connectionId: "previous" }, context);
  await handler({ action: "CREATED", connectionId: "replacement" }, context);
  expect(replay.mock.calls).toEqual([[cloudId, "replacement"]]);
});
it("binds the platform-issued connector identity only from a trusted development lifecycle and clears it on deletion", async () => {
  const records = new Map<string, string>();
  const outcomes: string[] = [];
  const handler = createGraphConnectionHandler({
    report: (outcome) => {
      outcomes.push(outcome);
    },
    set: async (key, value) => {
      records.set(key, value);
    },
    get: async (key) => records.get(key),
    remove: async (key) => {
      records.delete(key);
    },
  });
  const context = {
    installContext: "ari:cloud:jira::site/00000000-0000-4000-8000-000000000001",
  };
  expect(
    await handler({ action: "CREATED", connectionId: "graph-id" }, context),
  ).toEqual({ success: true });
  expect([...records.values()]).toEqual(["graph-id"]);
  expect(
    await handler({ action: "CREATED", connectionId: "other" }, context),
  ).toEqual({ success: false });
  await handler({ action: "DELETED", connectionId: "other" }, context);
  expect([...records.values()]).toEqual(["graph-id"]);
  await handler({ action: "DELETED", connectionId: "graph-id" }, context);
  expect(records.size).toBe(0);
  expect(
    await handler({ action: "CREATED", connectionId: "graph-id" }, {}),
  ).toEqual({ success: false });
  expect(outcomes).toEqual([
    "bound",
    "binding-conflict",
    "deletion-ignored",
    "deleted",
    "invalid-context",
  ]);
});
