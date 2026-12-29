import { beforeEach, expect, it, vi } from "vitest";

const boundary = await vi.hoisted(async () =>
  (await import("../support/forge-boundary")).createBoundary(),
);
const run = vi.hoisted(() => vi.fn());
vi.mock("@forge/api", async () =>
  (await import("../support/forge-boundary")).forgeApi(boundary),
);
vi.mock("@forge/kvs", async () =>
  (await import("../support/forge-boundary")).forgeKvs(boundary),
);
vi.mock("@forge/events", async () =>
  (await import("../support/forge-boundary")).forgeEvents(boundary),
);
vi.mock("@forge/teamwork-graph", async () =>
  (await import("../support/forge-boundary")).forgeTeamworkGraph(boundary),
);
// Capture what each action dispatches; the Command's own checks are tested elsewhere.
vi.mock("@forge-ahead/rpc/forge", async (original) => ({
  ...(await original<typeof import("@forge-ahead/rpc/forge")>()),
  createAction: (method: string) => (payload: unknown, context: unknown) =>
    run(method, payload, context),
}));

import { listConnections, listOperationalLogs } from "../../src/scout/actions";

const context = {
  installContext: "ari:cloud:jira::site/00000000-0000-4000-8000-000000000001",
  principal: { accountId: "site-admin" },
};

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

it("ignores a mismatched page context that the shaping drops", async () => {
  await listConnections(
    { limit: 3, context: { cloudId: "another-site" } },
    context,
  );
  expect(run).toHaveBeenCalledWith("connections.list", { limit: 3 }, context);
});
