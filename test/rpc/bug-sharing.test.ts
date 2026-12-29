import type { UserReader } from "@forge-ahead/rpc";
import { beforeEach, expect, it, vi } from "vitest";
import { dispatch } from "../../src/rpc";

const { storage, push } = vi.hoisted(() => ({
  storage: new Map<string, unknown>(),
  push: vi.fn(async (_event: unknown) => ({ jobId: "backfill-job" })),
}));
vi.mock("@forge/events", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@forge/events")>()),
  Queue: class {
    push = push;
  },
}));
vi.mock("@forge/kvs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@forge/kvs")>();
  const query = {
    where: () => query,
    limit: () => query,
    getMany: async () => ({
      results: [...storage]
        .filter(([key]) => key.startsWith("peer-connection:v1:"))
        .map(([key, value]) => ({ key, value })),
    }),
  };
  return {
    ...actual,
    kvs: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => {
        storage.set(key, value);
      },
      delete: async (key: string) => {
        storage.delete(key);
      },
      entity: () => ({
        get: async (id: string) => storage.get(`lifecycle:${id}`),
      }),
      query: () => query,
    },
  };
});

beforeEach(() => {
  storage.clear();
  push.mockClear();
});

const connectionId = "00000000-0000-4000-8000-000000000002";
const destinationCloudId = "00000000-0000-4000-8000-000000000003";
const seedConnection = (direction = "outgoing") =>
  storage.set(`peer-connection:v1:${connectionId}`, {
    connectionId,
    direction,
    state: "active",
    readiness: "confirmed",
    credentialGeneration: 1,
    invitationExpiresAt: "2026-12-24T00:00:00.000Z",
    peer: { cloudId: destinationCloudId },
    peerEndpoint: "not for clients",
  });

it("saves a ready outgoing Connector and queues a project backfill", async () => {
  seedConnection();
  await expect(
    call("bugSharing.set", { projectId, connectionId }),
  ).resolves.toMatchObject({
    result: { projectId, connectionId },
  });
  expect(push).toHaveBeenCalledOnce();
  await expect(call("bugSharing.get", { projectId })).resolves.toEqual({
    jsonrpc: "2.0",
    id: 1,
    result: {
      projectId,
      connectionId,
      connections: [{ connectionId, destinationCloudId }],
    },
  });
});

it("rejects reads and writes without Project Admin permission", async () => {
  seedConnection();
  for (const [method, params] of [
    ["bugSharing.get", { projectId }],
    ["bugSharing.set", { projectId, connectionId }],
  ] as const) {
    await expect(call(method, params, false)).resolves.toMatchObject({
      error: { code: -32001 },
    });
  }
  expect(push).not.toHaveBeenCalled();
});

it("does not save an incoming Connector", async () => {
  seedConnection("incoming");
  await expect(
    call("bugSharing.set", { projectId, connectionId }),
  ).resolves.toMatchObject({ error: { code: -32010 } });
  await expect(call("bugSharing.get", { projectId })).resolves.toMatchObject({
    result: { connectionId: null, connections: [] },
  });
  expect(push).not.toHaveBeenCalled();
});

it("does not offer or save an outgoing Connector with a recorded acceptance attempt", async () => {
  seedConnection();
  storage.set(`lifecycle:${connectionId}`, {
    revision: "inconsistent",
    payload: {
      record: storage.get(`peer-connection:v1:${connectionId}`),
      accept: {
        operationId: connectionId,
        startedAt: Date.now(),
        sends: 1,
        digest: "d",
      },
    },
  });
  await expect(call("bugSharing.get", { projectId })).resolves.toMatchObject({
    result: { connections: [] },
  });
  await expect(
    call("bugSharing.set", { projectId, connectionId }),
  ).resolves.toMatchObject({
    error: { code: -32010 },
  });
  expect(push).not.toHaveBeenCalled();
});

it("turns sharing off without queuing a new backfill", async () => {
  seedConnection();
  await expect(
    call("bugSharing.set", { projectId, connectionId }),
  ).resolves.toMatchObject({ result: { connectionId } });
  await expect(
    call("bugSharing.set", { projectId, connectionId: null }),
  ).resolves.toMatchObject({ result: { connectionId: null } });
  await expect(call("bugSharing.get", { projectId })).resolves.toMatchObject({
    result: { connectionId: null },
  });
  expect(push).toHaveBeenCalledOnce();
});

const projectId = "10001";
const call = (method: string, params: object, allowed = true) =>
  dispatch(
    { jsonrpc: "2.0", id: 1, method, params },
    {
      installation: {
        cloudId: "00000000-0000-4000-8000-000000000001",
        apiBase:
          "https://api.atlassian.com/ex/jira/00000000-0000-4000-8000-000000000001",
      },
      principal: {
        accountId: "project-admin",
        authorization: async (path) => {
          if (
            path ===
            `mypermissions?permissions=ADMINISTER_PROJECTS&projectId=${projectId}`
          )
            return Response.json({
              permissions: { ADMINISTER_PROJECTS: { havePermission: allowed } },
            });
          throw new Error(`Unexpected Jira path: ${path}`);
        },
      },
      callPath: "web",
    },
    undefined,
    { reader },
  );
// asUser Commands need a bound reader; bugSharing never calls it.
const reader: UserReader = async () => ({ status: 200, body: undefined });

it("offers at most ten Connectors, in storage order, and warns about the rest", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const ids = Array.from(
    { length: 11 },
    (_, index) =>
      `00000000-0000-4000-8000-1000000000${String(index).padStart(2, "0")}`,
  );
  for (const id of ids)
    storage.set(`peer-connection:v1:${id}`, {
      connectionId: id,
      direction: "outgoing",
      state: "active",
      readiness: "confirmed",
      credentialGeneration: 1,
      invitationExpiresAt: "2026-12-24T00:00:00.000Z",
      peer: { cloudId: destinationCloudId },
    });
  expect(await call("bugSharing.get", { projectId })).toMatchObject({
    result: {
      connections: ids.slice(0, 10).map((id) => ({
        connectionId: id,
        destinationCloudId,
      })),
    },
  });
  const warnings = warn.mock.calls.map(([line]) => JSON.parse(String(line)));
  expect(warnings).toContainEqual(
    expect.objectContaining({
      msg: "workdown.bug-sharing",
      reason: "connection-limit",
    }),
  );
  warn.mockRestore();
});

it("reports Off and no available Connectors for an unconfigured project", async () => {
  await expect(call("bugSharing.get", { projectId })).resolves.toEqual({
    jsonrpc: "2.0",
    id: 1,
    result: { projectId, connectionId: null, connections: [] },
  });
});
