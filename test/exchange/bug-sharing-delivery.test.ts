import type { AsyncEvent } from "@forge/events";
import { ok } from "@forge-ahead/errors";
import type { UserReader } from "@forge-ahead/rpc";
import { beforeEach, expect, it, vi } from "vitest";
import { onJiraChange } from "../../src/adapters/jira/jira-trigger";
import type { ExchangeStore } from "../../src/exchange/retained-state";
import { onRetry } from "../../src/retry-trigger";
import { dispatch } from "../../src/rpc";

const state = vi.hoisted(() => ({
  kv: new Map<string, unknown>(),
  jobs: [] as AsyncEvent["body"][],
  send: vi.fn(),
  read: vi.fn(),
}));
vi.mock("@forge/events", async (original) => ({
  ...(await original<typeof import("@forge/events")>()),
  Queue: class {
    async push(event: { body: AsyncEvent["body"] }) {
      state.jobs.push(event.body);
      return { jobId: "job" };
    }
  },
}));
vi.mock("@forge/kvs", async (original) => ({
  ...(await original<typeof import("@forge/kvs")>()),
  kvs: {
    get: async (key: string) => state.kv.get(key),
    set: async (key: string, value: unknown) => {
      state.kv.set(key, value);
    },
    delete: async (key: string) => {
      state.kv.delete(key);
    },
    entity: () => ({
      get: async (key: string) =>
        key === connectionId
          ? { revision: "peer-revision", payload: { record: peer } }
          : undefined,
    }),
  },
}));
vi.mock("../../src/exchange/exchange-storage", async (original) => ({
  ...(await original<typeof import("../../src/exchange/exchange-storage")>()),
  exchangeStore: {
    read: (...args) => store.read(...args),
    readProgress: (...args) => store.readProgress(...args),
    compareAndSet: (...args) => store.compareAndSet(...args),
  } satisfies ExchangeStore,
}));
vi.mock("../../src/exchange/peer-delivery", async (original) => ({
  ...(await original<typeof import("../../src/exchange/peer-delivery")>()),
  sendPeerDelivery: state.send,
}));
vi.mock("../../src/adapters/jira/jira-event-adapter", () => ({
  eventPrincipal: (accountId: string) => ({
    accountId,
    authorization: (path: string) => state.read(accountId, path),
  }),
}));

const cloudId = "00000000-0000-4000-8000-000000000001";
const connectionId = "00000000-0000-4000-8000-000000000002";
const projectId = "12345";
const peer = {
  connectionId,
  state: "active",
  direction: "outgoing",
  readiness: "confirmed",
  credentialGeneration: 1,
  invitationExpiresAt: "2026-12-24T00:00:00.000Z",
};
const context = { installContext: `ari:cloud:jira::site/${cloudId}` };
const set = (id: string | null = connectionId) =>
  dispatch(
    {
      jsonrpc: "2.0",
      method: "bugSharing.set",
      id: 1,
      params: { projectId, connectionId: id },
    },
    {
      installation: { cloudId, apiBase: "https://api.atlassian.com" },
      principal: {
        accountId: "saving-admin",
        authorization: (path) => state.read("saving-admin", path),
      },
      callPath: "web",
    },
    undefined,
    { reader },
  );
// asUser Commands need a bound reader; bugSharing.set never calls it.
const reader: UserReader = async () => ({ status: 200, body: undefined });

const issue = (id: string, overrides: object = {}) => ({
  id,
  key: `PROJECT-${id}`,
  fields: {
    summary: "Fix checkout",
    issuetype: { name: "Bug", hierarchyLevel: 0, subtask: false },
    updated: "2026-11-15T10:30:00.000Z",
    description: null,
    status: null,
    priority: null,
    project: { id: projectId, simplified: false },
    security: null,
    ...overrides,
  },
});
function readJira(_accountId: string, path: string) {
  const url = new URL(path, "https://example.test/");
  if (url.pathname === "/mypermissions")
    return Response.json({
      permissions: { ADMINISTER_PROJECTS: { havePermission: true } },
    });
  if (url.pathname === "/search/jql")
    return Response.json({ issues: [{ id: "10042" }], isLast: true });
  if (url.pathname === "/issue/10043") return Response.json(issue("10043"));
  if (url.pathname === "/issue/10042") return Response.json(issue("10042"));
  if (url.pathname === "/serverInfo")
    return Response.json({ baseUrl: "https://source.example.com" });
  throw new Error(`Unexpected Jira path: ${path}`);
}
let store: ExchangeStore;
beforeEach(async () => {
  store = (await import("./exchange-fixtures")).memory();
  state.kv.clear();
  state.jobs.length = 0;
  state.read.mockReset().mockImplementation(readJira);
  state.send
    .mockReset()
    .mockImplementation(async (record) => ok(record.updateSequenceNumber));
});

it("shares a newly created Bug and republishes only when the Workdown changes", async () => {
  await set();
  state.jobs.length = 0;
  const eventIssue = issue("10043");
  const emit = (eventType: string) =>
    onJiraChange(
      { eventType, issue: eventIssue, atlassianId: "not-the-sharing-admin" },
      context,
    );
  await emit("avi:jira:created:issue");
  await drain();
  expect(state.send).toHaveBeenCalledTimes(1);
  state.read.mockImplementation((accountId, path) =>
    path.startsWith("issue/10043?")
      ? Response.json(
          issue("10043", {
            summary: "Updated Bug",
            updated: "2026-11-16T10:30:00.000Z",
          }),
        )
      : readJira(accountId, path),
  );
  await emit("avi:jira:updated:issue");
  await emit("avi:jira:updated:issue");
  await drain();
  expect(state.send).toHaveBeenCalledTimes(2);
  expect(state.send.mock.calls[1]?.[0]).toMatchObject({
    updateSequenceNumber: 2,
    workdown: expect.stringContaining("Updated Bug"),
  });
  expect(
    state.read.mock.calls.every(([accountId]) => accountId === "saving-admin"),
  ).toBe(true);
});

it.each([
  ["secured Bug", { security: { id: "101" } }],
  [
    "Bug moved to another project",
    { project: { id: "99999", simplified: false } },
  ],
  [
    "issue no longer a Bug",
    { issuetype: { name: "Task", hierarchyLevel: 0, subtask: false } },
  ],
])(
  "does not send a %s even when the event advertised an eligible Bug",
  async (_name, overrides) => {
    await set();
    state.jobs.length = 0;
    state.read.mockImplementation((accountId, path) =>
      path.startsWith("issue/10043?")
        ? Response.json(issue("10043", overrides))
        : readJira(accountId, path),
    );
    await onJiraChange(
      { eventType: "avi:jira:created:issue", issue: issue("10043") },
      context,
    );
    await drain();
    expect(state.send).not.toHaveBeenCalled();
  },
);

it("backfills subsequent Jira pages before finishing", async () => {
  state.read.mockImplementation((accountId, path) => {
    const url = new URL(path, "https://example.test/");
    if (url.pathname !== "/search/jql") return readJira(accountId, path);
    expect(url.searchParams.get("jql")).toContain(
      `project = ${projectId} AND issuetype = "Bug"`,
    );
    return url.searchParams.get("nextPageToken") === "second-page"
      ? Response.json({ issues: [{ id: "10043" }], isLast: true })
      : Response.json({
          issues: [{ id: "10042" }],
          isLast: false,
          nextPageToken: "second-page",
        });
  });
  await set();
  await drain();
  expect(state.send.mock.calls.map(([record]) => record.document)).toEqual([
    `ari:cloud:jira:${cloudId}:issue/10042`,
    `ari:cloud:jira:${cloudId}:issue/10043`,
  ]);
});

it("does not send a queued peer retry after the route is disabled", async () => {
  await set();
  state.send.mockRejectedValueOnce(new Error("unconfirmed peer delivery"));
  await runNext(); // Backfill schedules the Bug.
  await runNext(); // First send schedules a retry.
  expect(state.send).toHaveBeenCalledTimes(1);
  expect(state.jobs).toHaveLength(1);
  await expect(set(null)).resolves.toMatchObject({
    result: { connectionId: null },
  });
  await drain();
  expect(state.send).toHaveBeenCalledTimes(1);
});

it("skips all background Jira work once the saved admin loses project permission", async () => {
  await set();
  state.read.mockClear().mockImplementation((_accountId, path) => {
    if (!path.startsWith("mypermissions?"))
      throw new Error("must not read as app or search");
    return Response.json({
      permissions: { ADMINISTER_PROJECTS: { havePermission: false } },
    });
  });
  await drain();
  expect(state.read).toHaveBeenCalledExactlyOnceWith(
    "saving-admin",
    `mypermissions?permissions=ADMINISTER_PROJECTS&projectId=${projectId}`,
  );
  expect(state.send).not.toHaveBeenCalled();
});

async function runNext() {
  return onRetry(
    {
      body: state.jobs.shift() ?? {},
      queueName: "workdown-retries",
      jobId: "job",
      eventId: "event",
    },
    context,
  );
}

async function drain() {
  for (let count = 0; state.jobs.length; count++) {
    if (count === 100) throw new Error("Queue did not drain");
    await runNext();
  }
}

it("backfills an eligible Bug as standalone Workdown through the selected peer", async () => {
  await expect(set()).resolves.toMatchObject({ result: { connectionId } });
  await drain();
  expect(state.send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      document: `ari:cloud:jira:${cloudId}:issue/10042`,
      workdown: expect.stringContaining('work_type: "Bug"'),
    }),
    { cloudId, connection: connectionId },
  );
  expect(state.send.mock.calls[0]?.[0].workdown).not.toContain("## Children");
  expect(
    state.read.mock.calls.every(([accountId]) => accountId === "saving-admin"),
  ).toBe(true);
});
