import { expect, it, vi } from "vitest";
import {
  destination,
  endpoint,
  forge,
  jiraAdmin,
  peerState,
  rpc,
  sourceCloud,
  webhookConfiguration,
  webhookConnection,
  webhookDestination,
} from "./peer-harness";

it("lets a Destination Site Admin replace and remove a private webhook", async () => {
  webhookDestination();
  const connection = webhookConnection;
  const get = async () =>
    JSON.parse((await rpc("webhooks.get", { connection })).body);
  const set = async (configuration: unknown) =>
    JSON.parse((await rpc("webhooks.set", { connection, configuration })).body);
  expect((await get()).result).toEqual({ connection, configured: false });
  expect((await set(webhookConfiguration)).result).toEqual({
    connection,
    configured: true,
  });
  expect((await get()).result).toEqual({ connection, configured: true });
  expect(
    (
      await set({
        ...webhookConfiguration,
        webhookSecret: "synthetic-replacement",
      })
    ).result,
  ).toEqual({ connection, configured: true });
  expect((await set(null)).result).toEqual({ connection, configured: false });
  expect((await get()).result).toEqual({ connection, configured: false });
  expect(forge.peerFetch).not.toHaveBeenCalled();
  expect(JSON.stringify(forge.audit.mock.calls)).not.toMatch(
    /synthetic-token|api-private\.atlassian\.com/,
  );
});

const webhookCall = async (
  method: string,
  params: unknown,
  id: number | null = 1,
) => JSON.parse((await rpc(`webhooks.${method}`, params, id)).body);
const webhookSet = (configuration: unknown) =>
  webhookCall("set", { connection: webhookConnection, configuration });
const webhookGet = () => webhookCall("get", { connection: webhookConnection });

it("denies webhook get and set without current Destination Site Admin authority", async () => {
  webhookDestination();
  jiraAdmin(false);
  expect(await webhookGet()).toMatchObject({ error: { code: -32001 } });
  expect(await webhookSet(webhookConfiguration)).toMatchObject({
    error: { code: -32001 },
  });
  expect(forge.readEntity).not.toHaveBeenCalled();
});

it("rejects a webhook set without a configuration or as a notification", async () => {
  webhookDestination();
  expect(
    await webhookCall("set", { connection: webhookConnection }),
  ).toMatchObject({ error: { code: -32602 } });
  expect(
    await webhookCall(
      "set",
      { connection: webhookConnection, configuration: webhookConfiguration },
      null,
    ),
  ).toMatchObject({ error: { code: -32600 } });
});

it.each([
  [
    "an untrusted host",
    webhookConfiguration.url.replace("api-private", "untrusted"),
  ],
  ["a query string", `${webhookConfiguration.url}?x=ignored`],
  ["a trailing newline", `${webhookConfiguration.url}\n`],
])("rejects a webhook URL with %s", async (_label, url) => {
  webhookDestination();
  expect(await webhookSet({ ...webhookConfiguration, url })).toMatchObject({
    error: { code: -32602 },
  });
});

it.each([
  ["an outgoing Connection", { direction: "outgoing" }],
  ["a pending Connection", { state: "pending" }],
  ["a revoked Connection", { state: "revoked" }],
])("refuses webhook get and set for %s", async (_label, record) => {
  webhookDestination(record);
  expect(await webhookSet(webhookConfiguration)).toMatchObject({
    error: { code: -32010 },
  });
  expect(await webhookGet()).toMatchObject({ error: { code: -32010 } });
});

it("does not store a webhook secret when the durable audit fails", async () => {
  webhookDestination();
  forge.audit.mockRejectedValue(new Error("Unavailable"));
  expect(await webhookSet(webhookConfiguration)).toMatchObject({
    error: { code: -32603 },
  });
  expect(forge.setSecret).not.toHaveBeenCalled();
  expect(forge.peerFetch).not.toHaveBeenCalled();
});

it("does not revoke a Connection if the durable attempt audit fails", async () => {
  jiraAdmin();
  forge.audit.mockRejectedValue(new Error("Unavailable"));
  const response = await rpc("connections.revoke", {
    connectionId: "77777777-7777-4777-8777-777777777777",
  });
  expect(JSON.parse(response.body)).toMatchObject({ error: { code: -32603 } });
  expect(forge.readEntity).not.toHaveBeenCalled();
  expect(forge.transact).not.toHaveBeenCalled();
  expect(forge.peerFetch).not.toHaveBeenCalled();
});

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

it("checks admin authority before rejecting a conflicting installation identity", async () => {
  jiraAdmin();
  forge.getUrl.mockResolvedValue(endpoint);
  const { result: invitation } = JSON.parse(
    (await rpc("connections.invite", { destination })).body,
  );
  vi.clearAllMocks();
  peerState.installationCloudOverride = destination.cloudId;

  for (const [method, params] of [
    ["connections.invite", { destination }],
    ["connections.import", { invitation }],
    ["connections.list", {}],
    ["connections.accept", { connectionId: webhookConnection }],
    ["connections.revoke", { connectionId: webhookConnection }],
  ] as const) {
    jiraAdmin(false);
    expect(JSON.parse((await rpc(method, params)).body)).toMatchObject({
      error: { code: -32001 },
    });
    jiraAdmin();
    expect(JSON.parse((await rpc(method, params)).body)).toMatchObject({
      error: { code: -32015 },
    });
  }
  expect(forge.getUrl).not.toHaveBeenCalled();
  expect(forge.query).not.toHaveBeenCalled();
  expect(forge.readEntity).not.toHaveBeenCalled();
  expect(forge.setSecret).not.toHaveBeenCalled();
  expect(forge.transact).not.toHaveBeenCalled();
});

const invitationEndpoint =
  "https://66666666-6666-4666-8666-666666666666.webtrigger.atlassian.app/public/synthetic-endpoint";

async function inviteOnce() {
  jiraAdmin();
  forge.getUrl.mockResolvedValue(invitationEndpoint);
  const response = await rpc("connections.invite", { destination });
  return { response, result: JSON.parse(response.body).result };
}
const auditTypes = () =>
  forge.audit.mock.calls.map(([, value]) => value.event.type);

it("returns a no-store invitation with a 24-hour life and a 32-byte bootstrap secret", async () => {
  const issuedAt = Date.parse("2026-12-15T00:00:00.000Z");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(issuedAt);
  const { response, result } = await inviteOnce();
  expect(result).toMatchObject({
    destination,
    source: { cloudId: sourceCloud, peerEndpoint: invitationEndpoint },
    protocolVersion: 1,
  });
  expect(Buffer.from(result.bootstrapSecret, "base64url")).toHaveLength(32);
  expect(result.expiresAt).toBe(new Date(issuedAt + 86_400_000).toISOString());
  expect(response.headers).toMatchObject({ "Cache-Control": ["no-store"] });
});

it("stores the invitation secret as a secret, apart from the Connection record", async () => {
  const { result } = await inviteOnce();
  expect(forge.setSecret).toHaveBeenCalledWith(
    expect.any(String),
    result.bootstrapSecret,
    expect.objectContaining({ keyPolicy: "FAIL_IF_EXISTS" }),
  );
  expect(JSON.stringify(forge.set.mock.calls)).not.toContain(
    result.bootstrapSecret,
  );
});

it("audits the invitation attempt durably before writing its secret", async () => {
  await inviteOnce();
  const attempt = auditTypes().indexOf("com.forge-ahead.rpc.attempt");
  expect(attempt).toBeGreaterThanOrEqual(0);
  const secretWrite = forge.setSecret.mock.invocationCallOrder[0];
  if (secretWrite === undefined) throw new Error("Missing encrypted write");
  expect(forge.audit.mock.invocationCallOrder[attempt]).toBeLessThan(
    secretWrite,
  );
  expect(
    forge.audit.mock.calls.map(([, value]) => value.event),
  ).not.toContainEqual(
    expect.objectContaining({
      type: "com.forge-ahead.rpc.outcome",
      data: expect.objectContaining({
        method: "connections.invite",
        reason: "succeeded",
      }),
    }),
  );
});

it("audits invitation creation only after the Connection record is written", async () => {
  const { result } = await inviteOnce();
  const lifecycleEvents = forge.audit.mock.calls.filter(
    ([, value]) =>
      value.event.type === "com.workdown.connection.invitation-created",
  );
  expect(lifecycleEvents.map(([, value]) => value.event.data)).toEqual([
    {
      installationId: "66666666-6666-4666-8666-666666666666",
      environment: "33333333-3333-4333-8333-333333333333",
      connectionId: result.connectionId,
      direction: "outgoing",
    },
  ]);
  const created = auditTypes().indexOf(
    "com.workdown.connection.invitation-created",
  );
  const recordWrite = forge.set.mock.invocationCallOrder[0];
  if (recordWrite === undefined) throw new Error("Missing Connection write");
  expect(forge.audit.mock.invocationCallOrder[created]).toBeGreaterThan(
    recordWrite,
  );
});

it("keeps the endpoint and bootstrap secret out of the audit log", async () => {
  const { result } = await inviteOnce();
  const audit = JSON.stringify(forge.audit.mock.calls);
  expect(audit).not.toContain(endpoint);
  expect(audit).not.toContain(result.bootstrapSecret);
});

it("mints a distinct Connection and secret for each invitation", async () => {
  const { result: first } = await inviteOnce();
  const second = JSON.parse(
    (await rpc("connections.invite", { destination })).body,
  ).result;
  expect(second.connectionId).not.toBe(first.connectionId);
  expect(second.bootstrapSecret).not.toBe(first.bootstrapSecret);
});

it.each(["bootstrap", "record"])(
  "does not audit an invitation with an unconfirmed %s write",
  async (stage) => {
    jiraAdmin();
    forge.getUrl.mockResolvedValue(endpoint);
    (stage === "bootstrap" ? forge.setSecret : forge.set).mockRejectedValue(
      Error("Write unavailable"),
    );
    expect(
      JSON.parse((await rpc("connections.invite", { destination })).body),
    ).toMatchObject({ error: { code: -32012 } });
    expect(
      forge.audit.mock.calls.map(([, value]) => value.event.type),
    ).not.toContain("com.workdown.connection.invitation-created");
  },
);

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
  peerState.localCloud = destination.cloudId;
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

it("cancels a local invitation without a peer and rejects subsequent acceptance", async () => {
  jiraAdmin();
  forge.getUrl.mockResolvedValue(endpoint);
  const records = new Map<string, unknown>();
  forge.get.mockImplementation(async (key) => records.get(key));
  forge.set.mockImplementation(async (key, value) => {
    records.set(key, value);
  });
  forge.readEntity.mockImplementation(async (key) => records.get(key));
  forge.transact.mockReturnValue({
    set: (key: string, value: unknown) => ({
      execute: async () => {
        records.set(key, value);
      },
    }),
  });
  const { result: invitation } = JSON.parse(
    (await rpc("connections.invite", { destination })).body,
  );
  const params = { connectionId: invitation.connectionId };
  const revoke = async () =>
    JSON.parse((await rpc("connections.revoke", params)).body);
  const first = await revoke();
  expect(first.result).toMatchObject({
    ...params,
    direction: "outgoing",
    state: "revoked",
    revocationNotification: "not-applicable",
  });
  expect((await revoke()).result).toEqual(first.result);
  expect(
    JSON.parse((await rpc("connections.accept", params)).body).error.code,
  ).toBe(-32016);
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

it("reports unknown withdrawal for a legacy revoked Destination Connection", async () => {
  jiraAdmin();
  const value = {
    connectionId: "77777777-7777-4777-8777-777777777777",
    direction: "incoming",
    state: "revoked",
    peer: {
      cloudId: destination.cloudId,
      environmentId: destination.environmentId,
    },
    invitationExpiresAt: "2026-01-01T00:00:00.000Z",
  };
  forge.query.mockReturnValue({
    where: () => ({
      limit: () => ({
        getMany: async () => ({
          results: [{ key: `peer-connection:v1:${value.connectionId}`, value }],
        }),
      }),
    }),
  });
  const { result } = JSON.parse((await rpc("connections.list", {})).body);
  const unknown = { state: "unknown", lastFailure: null, nextAttemptAt: null };
  expect(result.connections[0]).toMatchObject({
    state: "revoked",
    withdrawal: { storage: unknown, twg: unknown },
  });
});

it("lists an inconsistent stored Connection unchanged and logs why", async () => {
  jiraAdmin();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  // No writer stores an active Connection without readiness.
  const value = {
    connectionId: "88888888-8888-4888-8888-888888888888",
    direction: "outgoing",
    state: "active",
    peer: {
      cloudId: destination.cloudId,
      environmentId: destination.environmentId,
    },
    invitationExpiresAt: "2026-01-01T00:00:00.000Z",
    credentialGeneration: 1,
  };
  forge.query.mockReturnValue({
    where: () => ({
      limit: () => ({
        getMany: async () => ({
          results: [{ key: `peer-connection:v1:${value.connectionId}`, value }],
        }),
      }),
    }),
  });
  const { result } = JSON.parse((await rpc("connections.list", {})).body);
  expect(result.connections).toEqual([value]);
  expect(warn.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual(
    expect.objectContaining({
      msg: "workdown.connection.phase-inconsistent",
      connectionId: value.connectionId,
      reason: "active-without-readiness",
    }),
  );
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
  peerState.localCloud = destination.cloudId;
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
    peerState.localCloud = destination.cloudId;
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

it.each(["connections.accept", "connections.revoke"])(
  "denies %s without current Site Admin authority",
  async (method) => {
    jiraAdmin(false);
    const response = await rpc(method, {
      connectionId: "77777777-7777-4777-8777-777777777777",
    });
    expect(JSON.parse(response.body)).toMatchObject({
      error: { code: -32001 },
    });
    expect(forge.get).not.toHaveBeenCalled();
    expect(forge.set).not.toHaveBeenCalled();
  },
);

it("refuses to accept a local outgoing invitation", async () => {
  jiraAdmin();
  forge.getUrl.mockResolvedValue(endpoint);
  const { result: invitation } = JSON.parse(
    (await rpc("connections.invite", { destination })).body,
  );
  forge.get.mockResolvedValue(forge.set.mock.calls[0]?.[1]);
  forge.set.mockClear();
  forge.setSecret.mockClear();
  const response = await rpc("connections.accept", {
    connectionId: invitation.connectionId,
  });
  expect(JSON.parse(response.body)).toMatchObject({ error: { code: -32016 } });
  expect(forge.getSecret).not.toHaveBeenCalled();
  expect(forge.set).not.toHaveBeenCalled();
  expect(forge.setSecret).not.toHaveBeenCalled();
});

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
  peerState.localCloud = destination.cloudId;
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
          peerState.localCloud,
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
