import { beforeEach, expect, it, vi } from "vitest";

const run = vi.hoisted(() => vi.fn());
vi.mock("../../src/scout/command-action", () => ({ runReadAction: run }));

import { listConnections } from "../../src/scout/connections-action";
import { listOperationalLogs } from "../../src/scout/logs-action";

const context = { principal: { accountId: "site-admin" } };

beforeEach(() => run.mockReset());

it("pins Scout log reads to Operational events and drops unexpected filters", async () => {
  await listOperationalLogs(
    {
      kind: "audit",
      type: "com.workdown.log.warn",
      from: "2020-01-01T00:00:00.000Z",
      correlationId: " 77777777-7777-4777-8777-777777777777 ",
      limit: 5,
    },
    context,
  );
  expect(run).toHaveBeenCalledWith(
    "logs.list",
    {
      kind: "operational",
      correlationId: "77777777-7777-4777-8777-777777777777",
      limit: 5,
    },
    context,
  );
});

it("reads the whole site's recent events when no trace is supplied", async () => {
  await listOperationalLogs(undefined, context);
  expect(run).toHaveBeenCalledWith(
    "logs.list",
    { kind: "operational" },
    context,
  );
});

it("passes only a page size to the Connection inventory", async () => {
  await listConnections(
    { limit: 3, direction: "incoming", cursor: "x" },
    context,
  );
  expect(run).toHaveBeenCalledWith("connections.list", { limit: 3 }, context);
  await listConnections(null, context);
  expect(run).toHaveBeenLastCalledWith("connections.list", {}, context);
});
