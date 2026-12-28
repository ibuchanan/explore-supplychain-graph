import { expect, it, vi } from "vitest";

const webhook = vi.hoisted(() => ({
  direction: "incoming",
  secrets: new Map<string, unknown>(),
}));
vi.mock("@forge/kvs", async (original) => ({
  ...(await original<object>()),
  kvs: {
    entity: () => ({
      get: async (connectionId: string) => ({
        payload: {
          record: {
            connectionId,
            state: "active",
            direction: webhook.direction,
            readiness: "confirmed",
            credentialGeneration: 1,
            invitationExpiresAt: "2026-12-24T00:00:00.000Z",
          },
        },
      }),
    }),
    query: () => ({ where: () => ({ limit: () => ({ getMany: readPage }) }) }),
    getSecret: async (key: string) => webhook.secrets.get(key),
    setSecret: async (key: string, value: unknown) =>
      webhook.secrets.set(key, value),
    deleteSecret: async (key: string) => webhook.secrets.delete(key),
  },
}));

it("does not configure an incoming webhook when its critical audit attempt fails", async () => {
  read.mockImplementation(async (path: string) =>
    Response.json(
      path.endsWith("myself")
        ? {
            accountId: context.accountId,
            active: true,
            accountType: "atlassian",
          }
        : { permissions: { ADMINISTER: { havePermission: true } } },
    ),
  );
  publish.mockRejectedValue(new Error("unavailable"));
  const connection = "00000000-0000-4000-8000-000000000003";
  const configuration = {
    url: "https://api-private.atlassian.com/automation/webhooks/jira/a/example/rule",
    webhookSecret: "synthetic-token",
  };
  await expect(
    invoke("webhooks.set", { connection, configuration }),
  ).resolves.toMatchObject({ ok: false });
  expect(publish).toHaveBeenCalledWith(
    "audit",
    expect.objectContaining({
      type: "com.forge-ahead.rpc.attempt",
      data: expect.objectContaining({ method: "webhooks.set" }),
    }),
  );
  expect(JSON.stringify(publish.mock.calls)).not.toContain(
    configuration.webhookSecret,
  );
  expect(JSON.stringify(publish.mock.calls)).not.toContain(configuration.url);
  publish.mockReset();
  await expect(invoke("webhooks.get", { connection })).resolves.toEqual({
    ok: true,
    result: { connection, configured: false },
  });
});

const read = vi.hoisted(() => vi.fn());
const readPage = vi.hoisted(() => vi.fn());
const appContext = vi.hoisted(() =>
  vi.fn(() => ({
    appAri: { appId: cloudId },
    installationAri: { installationId: cloudId },
    environmentAri: { environmentId },
  })),
);
const publish = vi.hoisted(() => vi.fn());
const invite = vi.hoisted(() => vi.fn());
vi.mock("@forge/api", () => ({
  default: { asUser: () => ({ requestJira: read }) },
  assumeTrustedRoute: (path: string) => path,
  getAppContext: appContext,
}));
vi.mock("../../src/logging/log-events", async (original) => ({
  ...(await original<object>()),
  runtimeIdentity: () => ({
    installationId: cloudId,
    environment: "development",
  }),
  persistEvent: publish,
}));
vi.mock("../../src/peer-connection/connection-commands", async (original) => ({
  ...(await original<object>()),
  connectionCommands: { invite },
}));

import { handler } from "../../src/logging/log-resolver";

const cloudId = "00000000-0000-4000-8000-000000000001";
const environmentId = "00000000-0000-4000-8000-000000000002";
const context = {
  accountId: "site-admin",
  cloudId,
  installContext: `ari:cloud:jira::site/${cloudId}`,
};
const invoke = (functionKey: string, payload: unknown) =>
  handler(
    { call: { functionKey, payload }, context },
    {
      installContext: context.installContext,
      principal: { accountId: context.accountId },
    },
  );

it("keeps webhook credentials write-only and denies non-admin or outgoing access", async () => {
  const connection = "00000000-0000-4000-8000-000000000003";
  const write = {
    connection,
    configuration: {
      url: "https://api-private.atlassian.com/automation/webhooks/jira/a/example/rule",
      webhookSecret: "another-test-token",
    },
  };
  let isAdmin = false;
  read.mockImplementation(async (path: string) =>
    Response.json(
      path.endsWith("myself")
        ? {
            accountId: context.accountId,
            active: true,
            accountType: "atlassian",
          }
        : { permissions: { ADMINISTER: { havePermission: isAdmin } } },
    ),
  );
  publish.mockReset();
  for (const [method, payload] of [
    ["webhooks.get", { connection }],
    ["webhooks.set", write],
  ] as const) {
    await expect(invoke(method, payload)).resolves.toEqual({
      ok: false,
      code: -32001,
    });
  }
  isAdmin = true;
  webhook.direction = "outgoing";
  try {
    for (const [method, payload] of [
      ["webhooks.get", { connection }],
      ["webhooks.set", write],
    ] as const) {
      await expect(invoke(method, payload)).resolves.toEqual({
        ok: false,
        code: -32010,
      });
    }
  } finally {
    webhook.direction = "incoming";
  }
  const status = (configured: boolean) => ({
    ok: true,
    result: { connection, configured },
  });
  await expect(invoke("webhooks.get", { connection })).resolves.toEqual(
    status(false),
  );
  await expect(invoke("webhooks.set", write)).resolves.toEqual(status(true));
  await expect(invoke("webhooks.get", { connection })).resolves.toEqual(
    status(true),
  );
  await expect(
    invoke("webhooks.set", { connection, configuration: null }),
  ).resolves.toEqual(status(false));
  await expect(invoke("webhooks.get", { connection })).resolves.toEqual(
    status(false),
  );
});

it("does not run an invitation Command for a caller without current Site Admin permission", async () => {
  read.mockImplementation(async (path: string) =>
    Response.json(
      path.endsWith("myself")
        ? {
            accountId: context.accountId,
            active: true,
            accountType: "atlassian",
          }
        : { permissions: { ADMINISTER: { havePermission: false } } },
    ),
  );
  await expect(
    invoke("connections.invite", { destination: { cloudId, environmentId } }),
  ).resolves.toEqual({ ok: false, code: -32001 });
  expect(invite).not.toHaveBeenCalled();
});

it("fails closed if the critical invitation attempt cannot be persisted", async () => {
  read.mockImplementation(async (path: string) =>
    Response.json(
      path.endsWith("myself")
        ? {
            accountId: context.accountId,
            active: true,
            accountType: "atlassian",
          }
        : { permissions: { ADMINISTER: { havePermission: true } } },
    ),
  );
  publish.mockRejectedValue(new Error("unavailable"));
  const destination = {
    cloudId: "00000000-0000-4000-8000-000000000004",
    environmentId,
  };
  expect(await invoke("connections.invite", { destination })).toMatchObject({
    ok: false,
  });
  expect(invite).not.toHaveBeenCalled();
  expect(publish).toHaveBeenCalledWith(
    "audit",
    expect.objectContaining({
      type: "com.forge-ahead.rpc.attempt",
      data: expect.objectContaining({
        accountId: context.accountId,
        method: "connections.invite",
      }),
    }),
  );
  expect(JSON.stringify(publish.mock.calls)).not.toContain(destination.cloudId);
});

it("keeps the connections page when the site-details read fails", async () => {
  readPage.mockResolvedValueOnce({ results: [] });
  appContext.mockImplementationOnce(() => {
    throw new Error("runtime context temporarily unavailable");
  });
  mockAdmin(true);
  await expect(invoke("connections.overview", {})).resolves.toEqual({
    ok: true,
    result: {
      site: { ok: false, code: -32603 },
      page: { ok: true, result: { connections: [] } },
    },
  });
});

it("returns no protected data and does not read connections for a non-admin", async () => {
  mockAdmin(false);
  readPage.mockClear();
  appContext.mockClear();
  await expect(invoke("connections.overview", {})).resolves.toEqual({
    ok: false,
    code: -32001,
  });
  expect(appContext).not.toHaveBeenCalled();
  expect(readPage).not.toHaveBeenCalled();
});

it("keeps site details when connection storage is unavailable", async () => {
  mockAdmin(true);
  readPage.mockRejectedValueOnce(new Error("private storage details"));
  await expect(invoke("connections.overview", {})).resolves.toEqual({
    ok: true,
    result: {
      site: { ok: true, result: { cloudId, environmentId } },
      page: { ok: false, code: -32012 },
    },
  });
});

function mockAdmin(isAdmin: boolean) {
  read.mockImplementation(async (path: string) =>
    Response.json(
      path.endsWith("myself")
        ? {
            accountId: context.accountId,
            active: true,
            accountType: "atlassian",
          }
        : { permissions: { ADMINISTER: { havePermission: isAdmin } } },
    ),
  );
}

it("loads the admin overview with one permission check and trusted site details", async () => {
  read.mockClear();
  readPage.mockResolvedValueOnce({ results: [] });
  read.mockImplementation(async (path: string) =>
    Response.json(
      path.endsWith("myself")
        ? {
            accountId: context.accountId,
            active: true,
            accountType: "atlassian",
          }
        : { permissions: { ADMINISTER: { havePermission: true } } },
    ),
  );
  await expect(
    invoke("connections.overview", {
      cloudId: "untrusted",
      environmentId: "untrusted",
      cursor: "untrusted",
    }),
  ).resolves.toEqual({
    ok: true,
    result: {
      site: { ok: true, result: { cloudId, environmentId } },
      page: { ok: true, result: { connections: [] } },
    },
  });
  expect(read.mock.calls.map(([path]) => path)).toEqual([
    expect.stringMatching(/myself$/),
    expect.stringMatching(/mypermissions/),
  ]);
});
