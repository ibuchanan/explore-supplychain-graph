import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const boundary = vi.hoisted(() => ({
  read: vi.fn(),
  entity: vi.fn(),
  get: vi.fn(),
  publish: vi.fn(),
  write: vi.fn(),
  remote: vi.fn(),
}));
vi.mock("@forge/api", () => ({
  default: {
    asUser: () => ({ requestJira: boundary.read }),
    asApp: boundary.remote,
    fetch: boundary.remote,
  },
  assumeTrustedRoute: (path: string) => path,
  getAppContext: () => ({
    installationAri: { installationId: "test-installation" },
    environmentAri: { environmentId: "test-environment" },
  }),
}));
vi.mock("@forge/kvs", () => ({
  kvs: {
    entity: boundary.entity,
    get: boundary.get,
    set: boundary.write,
    transact: boundary.write,
    query: boundary.write,
    getSecret: boundary.remote,
  },
}));
vi.mock("@forge/events", () => ({
  Queue: class {
    push = boundary.write;
  },
}));
vi.mock("@forge/teamwork-graph", () => ({
  default: { ingest: boundary.remote },
}));

import { checkExchangeStatus } from "../../src/scout/exchange-status-action";

const cloudId = "00000000-0000-4000-8000-000000000001";
const context = {
  installContext: `ari:cloud:jira::site/${cloudId}`,
  principal: { accountId: "project-admin" },
};
const params = {
  connection: "77777777-7777-4777-8777-777777777777",
  document: `ari:cloud:jira:${cloudId}:issue/10042`,
};
const base = createHash("sha256")
  .update(
    JSON.stringify([cloudId, params.connection, "source", params.document]),
  )
  .digest("hex");
const workdown = readFileSync(
  "test/fixtures/workdown-export/epic-empty-description.workdown",
  "utf8",
);
const delivery = {
  state: "succeeded",
  sequence: 3,
  lastSuccessfulSequence: 3,
  attempts: 1,
  lastFailure: null,
  nextAttemptAt: null,
};
let connection: Record<string, unknown>;
let metadata: Record<string, unknown> | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("WORKDOWN_REAL_PEER_INSTALLATIONS", "test-installation");
  vi.stubGlobal("fetch", boundary.remote);
  connection = {
    connectionId: params.connection,
    direction: "outgoing",
    state: "active",
    readiness: "confirmed",
    credentialGeneration: 1,
  };
  metadata = { document: params.document, delivery };
  boundary.get.mockResolvedValue(undefined);
  boundary.entity.mockImplementation((name: string) => ({
    set: name === "log-event" ? boundary.publish : boundary.write,
    get: async (id: string) => {
      if (name === "peer-lifecycle")
        return id === params.connection
          ? { revision: "current", payload: { record: connection } }
          : undefined;
      if (name !== "exchange-document") throw Error("Unexpected state access");
      if (id === base) return metadata && { version: "3", payload: metadata };
      if (id.startsWith(`${base}:`))
        return {
          version: "3",
          payload: id.endsWith(":0")
            ? Buffer.from(workdown).toString("base64")
            : "",
        };
      throw Error("Unexpected document lookup");
    },
  }));
  boundary.read.mockImplementation(async (path: string) => {
    if (path === "/rest/api/3/myself")
      return Response.json({
        accountId: "project-admin",
        active: true,
        accountType: "atlassian",
      });
    if (
      path ===
      "/rest/api/3/mypermissions?permissions=ADMINISTER_PROJECTS&issueId=10042"
    )
      return Response.json({
        permissions: { ADMINISTER_PROJECTS: { havePermission: true } },
      });
    throw Error(`Unexpected Jira request: ${path}`);
  });
});
afterEach(() => {
  expect(boundary.write).not.toHaveBeenCalled();
  expect(boundary.remote).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([
  {},
  { ...context, principal: undefined },
  { ...context, principal: { accountId: "forged" } },
  { ...context, installContext: "ari:cloud:confluence::site/foreign" },
  {
    ...context,
    installation: { ari: { installationId: "foreign" }, contexts: [] },
  },
])("denies unverified trusted context: %j", async (trusted) => {
  await expect(checkExchangeStatus(params, trusted)).resolves.toEqual({
    ok: false,
    code: -32001,
  });
  expect(boundary.entity).not.toHaveBeenCalled();
});

it.each([401, 403, 404, 500])(
  "preserves denial when Project Admin authority cannot be read (%i)",
  async (status) => {
    const read = boundary.read.getMockImplementation();
    boundary.read.mockImplementation((path: string) =>
      path.includes("mypermissions")
        ? Response.json({ diagnostic: "private detail" }, { status })
        : read?.(path),
    );
    await expect(checkExchangeStatus(params, context)).resolves.toEqual({
      ok: false,
      code: -32001,
    });
    expect(
      boundary.entity.mock.calls.every(([name]) => name === "log-event"),
    ).toBe(true);
  },
);

it("requires current Project Admin permission, not merely an active Jira reader", async () => {
  const read = boundary.read.getMockImplementation();
  boundary.read.mockImplementation((path: string) =>
    path.includes("mypermissions")
      ? Response.json({
          permissions: { ADMINISTER_PROJECTS: { havePermission: false } },
        })
      : read?.(path),
  );
  await expect(checkExchangeStatus(params, context)).resolves.toEqual({
    ok: false,
    code: -32001,
  });
});

it.each([
  { direction: "incoming" },
  { state: "pending" },
  { state: "revoked" },
  { readiness: "pending" },
  { connectionId: "another-connection" },
])("refuses unavailable or wrong-direction Connections: %j", async (change) => {
  Object.assign(connection, change);
  await expect(checkExchangeStatus(params, context)).resolves.toEqual({
    ok: false,
    code: -32010,
  });
  expect(
    boundary.entity.mock.calls.some(([name]) => name === "exchange-document"),
  ).toBe(false);
});

it("does not enable real Peer Connections outside the approved installation configuration", async () => {
  vi.stubEnv("WORKDOWN_REAL_PEER_INSTALLATIONS", "");
  await expect(checkExchangeStatus(params, context)).resolves.toEqual({
    ok: false,
    code: -32010,
  });
});

it.each([
  null,
  [],
  {},
  { connection: params.connection },
  { ...params, connection: [params.connection, "another"] },
  { ...params, method: "exchange.start" },
  { ...params, accountId: "admin" },
  { ...params, cloudId: "foreign" },
])(
  "requires an exact Exchange reference without guessing or admin inventory lookup: %j",
  async (payload) => {
    await expect(checkExchangeStatus(payload, context)).resolves.toEqual({
      ok: false,
      code: -32602,
    });
    expect(
      boundary.entity.mock.calls.every(([name]) => name === "log-event"),
    ).toBe(true);
  },
);

it("does not resolve ambiguous Destination names or enumerate admin Connections", async () => {
  await expect(
    checkExchangeStatus(
      { ...params, connection: "Destination A or B" },
      context,
    ),
  ).resolves.toEqual({ ok: false, code: -32010 });
  expect(
    boundary.entity.mock.calls.some(([name]) => name === "exchange-document"),
  ).toBe(false);
});

it.each([
  "DEMO-42",
  "ari:cloud:jira:00000000-0000-4000-8000-000000000002:issue/10042",
])(
  "rejects a nonlocal document reference without lookup: %s",
  async (document) => {
    await expect(
      checkExchangeStatus({ ...params, document }, context),
    ).resolves.toEqual({ ok: false, code: -32001 });
    expect(
      boundary.entity.mock.calls.every(([name]) => name === "log-event"),
    ).toBe(true);
  },
);

it("accepts matching page context but never uses it to authorize another tenant", async () => {
  await expect(
    checkExchangeStatus(
      { ...params, context: { cloudId, jira: { issueKey: "OTHER-1" } } },
      context,
    ),
  ).resolves.toMatchObject({ ok: true });
  await expect(
    checkExchangeStatus(
      { ...params, context: { cloudId: "foreign" } },
      context,
    ),
  ).resolves.toEqual({ ok: false, code: -32001 });
});

it("distinguishes unavailable retained state from safe storage failure", async () => {
  metadata = undefined;
  await expect(checkExchangeStatus(params, context)).resolves.toEqual({
    ok: false,
    code: -32013,
  });
  boundary.entity.mockImplementation((name: string) => {
    if (name === "log-event") return { set: boundary.publish };
    throw Error("private storage diagnostic");
  });
  await expect(checkExchangeStatus(params, context)).resolves.toEqual({
    ok: false,
    code: -32012,
  });
});

it("returns recorded delivery failure without inventing Destination Publication", async () => {
  metadata = {
    document: params.document,
    delivery: {
      ...delivery,
      state: "exhausted",
      lastSuccessfulSequence: 2,
      attempts: 4,
      lastFailure: "timeout",
    },
  };
  await expect(checkExchangeStatus(params, context)).resolves.toEqual({
    ok: true,
    status: {
      ...params,
      loopback: false,
      preparedSequence: 3,
      delivery: {
        ...delivery,
        state: "exhausted",
        lastSuccessfulSequence: 2,
        attempts: 4,
        lastFailure: "timeout",
      },
    },
  });
});

it("reports legacy delivery as unknown, not acknowledged", async () => {
  metadata = { document: params.document };
  await expect(checkExchangeStatus(params, context)).resolves.toMatchObject({
    ok: true,
    status: {
      preparedSequence: 3,
      delivery: { state: "unknown", lastSuccessfulSequence: null },
    },
  });
});

it("reports recorded Source delivery through the Command without publishing or probing the Destination", async () => {
  await expect(checkExchangeStatus(params, context)).resolves.toEqual({
    ok: true,
    status: { ...params, loopback: false, preparedSequence: 3, delivery },
  });
  expect(boundary.write).not.toHaveBeenCalled();
  expect(boundary.remote).not.toHaveBeenCalled();
  const events = boundary.publish.mock.calls.map(([, record]) => record.event);
  expect(events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: "com.forge-ahead.rpc.outcome",
        data: expect.objectContaining({
          method: "exchange.status",
          accountId: "project-admin",
          reason: "succeeded",
        }),
      }),
    ]),
  );
  expect(JSON.stringify(events)).not.toContain("Publish partner availability");
});
