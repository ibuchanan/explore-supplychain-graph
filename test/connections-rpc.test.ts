import { afterEach, expect, it, vi } from "vitest";
import { runSync } from "../src/index";

const forge = vi.hoisted(() => ({
  audit: vi.fn(),
  setSecret: vi.fn(),
  getSecret: vi.fn(),
  set: vi.fn(),
  get: vi.fn(),
  getUrl: vi.fn(),
  query: vi.fn(),
}));
vi.mock("@forge/api", async (original) => ({
  ...(await original<typeof import("@forge/api")>()),
  getAppContext: () => ({
    appAri: { appId: "55555555-5555-4555-8555-555555555555" },
    environmentAri: {
      environmentId:
        localCloud === sourceCloud
          ? "33333333-3333-4333-8333-333333333333"
          : destination.environmentId,
    },
    installationAri: {
      installationId:
        localCloud === sourceCloud
          ? "66666666-6666-4666-8666-666666666666"
          : "99999999-9999-4999-8999-999999999999",
    },
    environmentType: "DEVELOPMENT",
  }),
  webTrigger: { getUrl: forge.getUrl },
}));
vi.mock("@forge/kvs", async (original) => ({
  ...(await original<typeof import("@forge/kvs")>()),
  kvs: { ...forge, entity: () => ({ set: forge.audit }) },
}));

let localCloud = "11111111-1111-4111-8111-111111111111";
afterEach(() => {
  localCloud = sourceCloud;
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

const sourceCloud = "11111111-1111-4111-8111-111111111111";
const destination = {
  cloudId: "22222222-2222-4222-8222-222222222222",
  environmentId: "44444444-4444-4444-8444-444444444444",
};

function jiraAdmin(isAdmin = true) {
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/myself"))
      return Response.json({
        accountId: "admin",
        active: true,
        accountType: "atlassian",
      });
    if (url.endsWith("/mypermissions?permissions=ADMINISTER"))
      return Response.json({
        permissions: { ADMINISTER: { havePermission: isAdmin } },
      });
    throw new Error("Unexpected request");
  });
}

function rpc(method: string, params: unknown, id: number | null = 1) {
  return runSync(
    {
      method: "POST",
      headers: {
        "Content-Type": ["application/json"],
        Authorization: ["Basic dGVzdDpmYWtl"],
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    },
    { installContext: `ari:cloud:jira::site/${localCloud}` },
  );
}

it("does not mint or store an invitation if the durable attempt audit fails", async () => {
  jiraAdmin();
  forge.audit.mockImplementation(async (_key, value) => {
    if (value.event.type === "com.forge-ahead.rpc.attempt")
      throw new Error("Unavailable");
  });
  const response = await rpc("connections.invite", { destination });
  expect(JSON.parse(response.body)).toMatchObject({ error: { code: -32603 } });
  expect(forge.audit).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({
      event: expect.objectContaining({ type: "com.forge-ahead.rpc.attempt" }),
    }),
    expect.any(Object),
  );
  expect(forge.getUrl).not.toHaveBeenCalled();
  expect(forge.setSecret).not.toHaveBeenCalled();
  expect(forge.set).not.toHaveBeenCalled();
});

const endpoint =
  "https://66666666-6666-4666-8666-666666666666.webtrigger.atlassian.app/public/synthetic-endpoint";

it("returns a one-time invitation only after durable audit and stores its secret separately", async () => {
  jiraAdmin();
  forge.getUrl.mockResolvedValue(endpoint);
  const response = await rpc("connections.invite", { destination });
  const { result } = JSON.parse(response.body);
  expect(result).toMatchObject({
    destination,
    source: { cloudId: sourceCloud, peerEndpoint: endpoint },
    protocolVersion: 1,
  });
  expect(Buffer.from(result.bootstrapSecret, "base64url")).toHaveLength(32);
  expect(Date.parse(result.expiresAt) - Date.now()).toBeGreaterThan(86_390_000);
  expect(response.headers).toMatchObject({ "Cache-Control": ["no-store"] });
  expect(forge.setSecret).toHaveBeenCalledWith(
    expect.any(String),
    result.bootstrapSecret,
    expect.objectContaining({ keyPolicy: "FAIL_IF_EXISTS" }),
  );
  expect(JSON.stringify(forge.set.mock.calls)).not.toContain(
    result.bootstrapSecret,
  );
  const attempt = forge.audit.mock.calls.findIndex(
    ([, value]) => value.event.type === "com.forge-ahead.rpc.attempt",
  );
  expect(attempt).toBeGreaterThanOrEqual(0);
  const secretWrite = forge.setSecret.mock.invocationCallOrder[0];
  if (secretWrite === undefined) throw new Error("Missing encrypted write");
  expect(forge.audit.mock.invocationCallOrder[attempt]).toBeLessThan(
    secretWrite,
  );
  expect(JSON.stringify(forge.audit.mock.calls)).not.toContain(endpoint);
  expect(JSON.stringify(forge.audit.mock.calls)).not.toContain(
    result.bootstrapSecret,
  );
  const second = JSON.parse(
    (await rpc("connections.invite", { destination })).body,
  ).result;
  expect(second.connectionId).not.toBe(result.connectionId);
  expect(second.bootstrapSecret).not.toBe(result.bootstrapSecret);
});

it("imports only at the intended Destination and refuses a repeat without replacing credentials", async () => {
  jiraAdmin();
  forge.getUrl.mockResolvedValue(endpoint);
  const { result: invitation } = JSON.parse(
    (await rpc("connections.invite", { destination })).body,
  );
  expect(
    JSON.parse((await rpc("connections.import", { invitation })).body).error
      .code,
  ).toBe(-32016);
  const records = new Map<string, unknown>();
  localCloud = destination.cloudId;
  forge.get.mockImplementation(async (key) => records.get(key));
  forge.set.mockImplementation(async (key, value) => {
    records.set(key, value);
  });
  const { result } = JSON.parse(
    (await rpc("connections.import", { invitation })).body,
  );
  expect(result).toEqual({
    connectionId: invitation.connectionId,
    direction: "incoming",
    state: "pending",
    peer: {
      cloudId: sourceCloud,
      environmentId: invitation.source.environmentId,
      installationId: invitation.source.installationId,
    },
    invitationExpiresAt: invitation.expiresAt,
    invitationExpired: false,
  });
  expect(
    JSON.parse((await rpc("connections.import", { invitation })).body).error
      .code,
  ).toBe(-32017);
  expect(forge.setSecret).toHaveBeenCalledTimes(2);
});

it("lists expired pending Connections without disclosing endpoints or credentials", async () => {
  jiraAdmin();
  const value = {
    connectionId: "77777777-7777-4777-8777-777777777777",
    direction: "incoming",
    state: "pending",
    peer: {
      cloudId: destination.cloudId,
      environmentId: destination.environmentId,
    },
    invitationExpiresAt: "2026-01-01T00:00:00.000Z",
    peerEndpoint: endpoint,
  };
  const getMany = vi.fn().mockResolvedValue({
    results: [{ key: `peer-connection:v1:${value.connectionId}`, value }],
  });
  forge.query.mockReturnValue({
    where: () => ({ limit: () => ({ getMany }) }),
  });
  const { result } = JSON.parse((await rpc("connections.list", {})).body);
  expect(result).toEqual({
    connections: [
      {
        connectionId: value.connectionId,
        direction: "incoming",
        state: "pending",
        peer: value.peer,
        invitationExpiresAt: value.invitationExpiresAt,
        invitationExpired: true,
      },
    ],
  });
  expect(JSON.stringify(result)).not.toContain(endpoint);
});

it("binds continuations to the installation and original page size", async () => {
  jiraAdmin();
  forge.getSecret.mockResolvedValue(Buffer.alloc(32, 3).toString("base64"));
  const secondPage = vi.fn().mockResolvedValue({ results: [] });
  const limit = vi.fn().mockReturnValue({
    getMany: async () => ({ results: [], nextCursor: "native-cursor" }),
    cursor: () => ({ getMany: secondPage }),
  });
  forge.query.mockReturnValue({ where: () => ({ limit }) });
  const invoke = async (params: unknown) =>
    JSON.parse((await rpc("connections.list", params)).body);
  const first = await invoke({ limit: 1 });
  const cursor = first.result.nextCursor;
  expect(typeof cursor).toBe("string");
  expect(cursor).not.toContain("native-cursor");
  expect((await invoke({ cursor, limit: 2 })).error.code).toBe(-32602);
  expect((await invoke({ cursor: `A${cursor}` })).error.code).toBe(-32602);
  expect((await invoke({ cursor })).result).toEqual({ connections: [] });
  expect(limit).toHaveBeenLastCalledWith(1);
  localCloud = destination.cloudId;
  expect((await invoke({ cursor })).error.code).toBe(-32602);
  expect(secondPage).toHaveBeenCalledOnce();
});

it.each(["connections.invite", "connections.import", "connections.list"])(
  "%s checks local Site Admin authority before any Connection storage access",
  async (method) => {
    jiraAdmin();
    forge.getUrl.mockResolvedValue(endpoint);
    const { result: invitation } = JSON.parse(
      (await rpc("connections.invite", { destination })).body,
    );
    localCloud = destination.cloudId;
    vi.clearAllMocks();
    jiraAdmin(false);
    const params =
      method === "connections.invite"
        ? { destination: { ...destination, cloudId: sourceCloud } }
        : method === "connections.import"
          ? { invitation }
          : {};
    expect(JSON.parse((await rpc(method, params)).body).error.code).toBe(
      -32001,
    );
    expect(forge.get).not.toHaveBeenCalled();
    expect(forge.query).not.toHaveBeenCalled();
    expect(forge.set).not.toHaveBeenCalled();
    expect(forge.setSecret).not.toHaveBeenCalled();
  },
);

it("does not process a notification or unrecognized invite parameter", async () => {
  jiraAdmin();
  expect(
    JSON.parse((await rpc("connections.invite", { destination }, null)).body)
      .error.code,
  ).toBe(-32600);
  expect(
    JSON.parse(
      (
        await rpc("connections.invite", {
          destination,
          installationId: sourceCloud,
        })
      ).body,
    ).error.code,
  ).toBe(-32602);
  expect(forge.setSecret).not.toHaveBeenCalled();
});

it("refuses expired or unsafe invitations before storing a secret", async () => {
  jiraAdmin();
  forge.getUrl.mockResolvedValue(endpoint);
  const { result: invitation } = JSON.parse(
    (await rpc("connections.invite", { destination })).body,
  );
  localCloud = destination.cloudId;
  vi.clearAllMocks();
  for (const change of [
    { expiresAt: "2026-01-01T00:00:00.000Z" },
    { protocolVersion: 2 },
    {
      source: {
        ...invitation.source,
        peerEndpoint: `${endpoint}?credential=synthetic`,
      },
    },
    {
      source: {
        ...invitation.source,
        peerEndpoint: endpoint.replace(
          "atlassian.app",
          "atlassian.app.example.invalid",
        ),
      },
    },
    {
      source: {
        ...invitation.source,
        peerEndpoint: endpoint.replace("atlassian.app", "atlassian.app:443"),
      },
    },
    {
      source: {
        ...invitation.source,
        peerEndpoint: endpoint.replace(
          invitation.source.installationId,
          localCloud,
        ),
      },
    },
  ]) {
    expect(
      JSON.parse(
        (
          await rpc("connections.import", {
            invitation: { ...invitation, ...change },
          })
        ).body,
      ).error.code,
    ).toBe(-32016);
  }
  expect(forge.setSecret).not.toHaveBeenCalled();
});
