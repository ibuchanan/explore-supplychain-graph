import { expect, it, vi } from "vitest";
import {
  destination,
  destinationEndpoint,
  endpoint,
  failure,
  forge,
  jiraAdmin,
  peerState,
  rpc,
  rpcResult,
  sourceCloud,
  success,
  transportPeer,
  webhookConfiguration,
  webhookConnection,
  webhookDestination,
  webtrigger,
} from "./peer-harness";

it.each(["confirmed", "unconfirmed"])(
  "lets a Destination Site Admin configure a webhook when Connection readiness is %s",
  async (readiness) => {
    webhookDestination({ readiness });
    transportPeer.disconnect(webhookConfiguration.url);
    const connection = webhookConnection;
    const get = () => rpc("webhooks.get", { connection });
    const set = (configuration: unknown) =>
      rpc("webhooks.set", { connection, configuration });
    expect(await get()).toEqual({ connection, configured: false });
    expect(await set(webhookConfiguration)).toEqual({
      connection,
      configured: true,
    });
    expect(await get()).toEqual({ connection, configured: true });
    expect(
      await set({
        ...webhookConfiguration,
        webhookSecret: "synthetic-replacement",
      }),
    ).toEqual({ connection, configured: true });
    expect(await set(null)).toEqual({ connection, configured: false });
    expect(await get()).toEqual({ connection, configured: false });
    expect(transportPeer.requests).toHaveLength(0);
    expect(JSON.stringify(forge.audit.mock.calls)).not.toMatch(
      /synthetic-token|api-private\.atlassian\.com/,
    );
  },
);

const webhookCall = (method: string, params: object) =>
  rpcResult(`webhooks.${method}`, params);
const webhookSet = (configuration: unknown) =>
  webhookCall("set", { connection: webhookConnection, configuration });
const webhookGet = () => webhookCall("get", { connection: webhookConnection });

it("rejects a webhook set without a configuration or as a notification", async () => {
  webhookDestination();
  expect(
    await failure(webhookCall("set", { connection: webhookConnection })),
  ).toMatchObject({ kind: "rpc", code: -32602 });
  const notification = await webtrigger().request({
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: null,
      method: "webhooks.set",
      params: {
        connection: webhookConnection,
        configuration: webhookConfiguration,
      },
    }),
  });
  expect(JSON.parse(notification.body)).toMatchObject({
    error: { code: -32600 },
  });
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
  expect(
    await failure(webhookSet({ ...webhookConfiguration, url })),
  ).toMatchObject({
    kind: "rpc",
    code: -32602,
  });
});

it.each([
  ["an outgoing Connection", { direction: "outgoing" }],
  ["a pending Connection", { state: "pending" }],
  ["a revoked Connection", { state: "revoked" }],
  ["an inconsistent active Connection", { readiness: undefined }],
])("refuses webhook get and set for %s", async (_label, record) => {
  webhookDestination(record);
  expect(await failure(webhookSet(webhookConfiguration))).toMatchObject({
    kind: "rpc",
    code: -32010,
  });
  expect(await failure(webhookGet())).toMatchObject({
    kind: "rpc",
    code: -32010,
  });
});

it("does not store a webhook secret when the durable audit fails", async () => {
  webhookDestination();
  transportPeer.disconnect(webhookConfiguration.url);
  forge.audit.mockRejectedValue(new Error("Unavailable"));
  expect(await failure(webhookSet(webhookConfiguration))).toMatchObject({
    kind: "rpc",
    code: -32603,
  });
  expect(forge.setSecret).not.toHaveBeenCalled();
  expect(transportPeer.requests).toHaveLength(0);
});

it("does not revoke a Connection if the durable attempt audit fails", async () => {
  jiraAdmin();
  transportPeer.disconnect(endpoint);
  transportPeer.disconnect(destinationEndpoint);
  forge.audit.mockRejectedValue(new Error("Unavailable"));
  const response = await failure(
    rpcResult("connections.revoke", {
      connectionId: "77777777-7777-4777-8777-777777777777",
    }),
  );
  expect(response).toMatchObject({ kind: "rpc", code: -32603 });
  expect(forge.readEntity).not.toHaveBeenCalled();
  expect(forge.transact).not.toHaveBeenCalled();
  expect(transportPeer.requests).toHaveLength(0);
});

it("does not mint or store an invitation if the durable attempt audit fails", async () => {
  jiraAdmin();
  forge.audit.mockImplementation(async (_key, value) => {
    if (value.event.type === "com.forge-ahead.rpc.attempt")
      throw new Error("Unavailable");
  });
  const response = await failure(
    rpcResult("connections.invite", { destination }),
  );
  expect(response).toMatchObject({ kind: "rpc", code: -32603 });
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
  const invitation = await rpc("connections.invite", { destination });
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
    expect(await failure(rpcResult(method, params))).toMatchObject({
      kind: "rpc",
      code: -32001,
    });
    jiraAdmin();
    expect(await failure(rpcResult(method, params))).toMatchObject({
      kind: "rpc",
      code: -32015,
    });
  }
  expect(forge.getUrl).not.toHaveBeenCalled();
  expect(forge.query).not.toHaveBeenCalled();
  expect(forge.readEntity).not.toHaveBeenCalled();
  expect(forge.setSecret).not.toHaveBeenCalled();
  expect(forge.transact).not.toHaveBeenCalled();
});

async function inviteOnce() {
  jiraAdmin();
  forge.getUrl.mockResolvedValue(endpoint);
  const response = await webtrigger().request({
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "connections.invite",
      params: { destination },
    }),
  });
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
    source: { cloudId: sourceCloud, peerEndpoint: endpoint },
    protocolVersion: 1,
  });
  expect(Buffer.from(result.bootstrapSecret, "base64url")).toHaveLength(32);
  expect(result.expiresAt).toBe(new Date(issuedAt + 86_400_000).toISOString());
  expect(response.headers).toMatchObject({ "Cache-Control": ["no-store"] });

  const listing = await webtrigger().request({
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "connections.list",
      params: {},
    }),
  });
  expect(JSON.parse(listing.body)).toHaveProperty("result");
  expect(listing.headers).not.toHaveProperty("Cache-Control");
});

it("marks an invitation request without authentication as no-store", async () => {
  const response = await webtrigger().request({
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "connections.invite",
      params: { destination },
    }),
    headers: { "Content-Type": ["application/json"] },
  });

  expect(response.statusCode).toBe(401);
  expect(response.headers).toMatchObject({ "Cache-Control": ["no-store"] });
});

it("marks an invitation request with invalid parameters as no-store", async () => {
  jiraAdmin();
  const response = await webtrigger().request({
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "connections.invite",
      params: {},
    }),
  });

  expect(JSON.parse(response.body)).toMatchObject({ error: { code: -32602 } });
  expect(response.headers).toMatchObject({ "Cache-Control": ["no-store"] });
});

it("does not assign a Command's cache policy to an unparseable body", async () => {
  jiraAdmin();
  const response = await webtrigger().request({
    body: '{"method":"connections.invite",',
  });

  expect(JSON.parse(response.body)).toMatchObject({ error: { code: -32700 } });
  expect(response.headers).not.toHaveProperty("Cache-Control");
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

it("records an invitation attempt without a generic success audit", async () => {
  await inviteOnce();
  expect(auditTypes()).toContain("com.forge-ahead.rpc.attempt");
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

it("audits successful invitation creation against the new Connection", async () => {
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
      callPath: "web",
      authenticationMechanism: "jira-basic",
      changeSummary: "pending-invitation-created",
      actor: { kind: "human", id: "admin", role: "site-admin" },
      networkOrigin: "unavailable",
    },
  ]);
});

it("keeps the endpoint and bootstrap secret out of the audit log", async () => {
  const { result } = await inviteOnce();
  const audit = JSON.stringify(forge.audit.mock.calls);
  expect(audit).not.toContain(endpoint);
  expect(audit).not.toContain(result.bootstrapSecret);
});

it("mints a distinct Connection and secret for each invitation", async () => {
  const { result: first } = await inviteOnce();
  const second = await rpc("connections.invite", { destination });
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
      await failure(rpcResult("connections.invite", { destination })),
    ).toMatchObject({ kind: "rpc", code: -32012 });
    expect(
      forge.audit.mock.calls.map(([, value]) => value.event.type),
    ).not.toContain("com.workdown.connection.invitation-created");
    expect(
      forge.audit.mock.calls.map(([, value]) => value.event),
    ).toContainEqual(
      expect.objectContaining({
        type: "com.forge-ahead.rpc.outcome",
        data: expect.objectContaining({
          method: "connections.invite",
          reason: "failed",
          changeSummary: "unavailable",
        }),
      }),
    );
  },
);

it("imports only at the intended Destination and refuses a repeat without replacing credentials", async () => {
  jiraAdmin();
  forge.getUrl.mockResolvedValue(endpoint);
  const invitation = await rpc("connections.invite", { destination });
  const warnings = vi.spyOn(console, "warn");
  try {
    expect(
      (await failure(rpcResult("connections.import", { invitation }))).code,
    ).toBe(-32016);
    const lines = warnings.mock.calls.map(([line]) => JSON.parse(String(line)));
    const commands = lines.filter(({ msg }) => msg === "workdown.command");
    const setups = lines.filter(
      ({ msg }) => msg === "workdown.connection.setup",
    );
    // One request, one requestId: the outcome joins the setup refusal.
    expect(setups).toEqual([
      expect.objectContaining({
        stage: "import",
        outcome: "refused",
        requestId: commands[0]?.requestId,
      }),
    ]);
    expect(commands[0]?.requestId).toEqual(expect.any(String));
    expect(commands).toEqual([
      expect.objectContaining({
        method: "connections.import",
        callPath: "web",
        outcome: "refused",
        statusCode: 200,
        rpcErrorCode: -32016,
      }),
    ]);
    expect(commands[0]).not.toHaveProperty("gate");
    expect(JSON.stringify(commands)).not.toContain(invitation.bootstrapSecret);
  } finally {
    warnings.mockRestore();
  }
  const records = new Map<string, unknown>();
  peerState.localCloud = destination.cloudId;
  forge.get.mockImplementation(async (key) => records.get(key));
  forge.set.mockImplementation(async (key, value) => {
    records.set(key, value);
  });
  const result = await rpc("connections.import", { invitation });
  expect(result).toEqual({
    connectionId: invitation.connectionId,
    direction: "incoming",
    state: "pending",
    phase: "invited",
    peer: {
      cloudId: sourceCloud,
      environmentId: invitation.source.environmentId,
      installationId: invitation.source.installationId,
    },
    invitationExpiresAt: invitation.expiresAt,
    invitationExpired: false,
  });
  expect(
    (await failure(rpcResult("connections.import", { invitation }))).code,
  ).toBe(-32017);
  expect(forge.setSecret).toHaveBeenCalledTimes(2);
  expect(forge.audit.mock.calls.map(([, value]) => value.event)).toContainEqual(
    expect.objectContaining({
      type: "com.workdown.resource.resolved",
      data: expect.objectContaining({
        method: "connections.import",
        target: {
          kind: "peer-connection",
          location: "peer-source",
          connectionId: invitation.connectionId,
        },
      }),
    }),
  );
  expect(JSON.stringify(forge.audit.mock.calls)).not.toContain(
    invitation.bootstrapSecret,
  );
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
  const invitation = await rpc("connections.invite", { destination });
  const params = { connectionId: invitation.connectionId };
  const revoke = () => rpc("connections.revoke", params);
  const first = await revoke();
  expect(first).toMatchObject({
    ...params,
    direction: "outgoing",
    state: "revoked",
    revocationNotification: "not-applicable",
  });
  expect(await revoke()).toEqual(first);
  expect((await failure(rpcResult("connections.accept", params))).code).toBe(
    -32016,
  );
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
  const result = await rpc("connections.list", {});
  expect(result).toEqual({
    connections: [
      {
        connectionId: value.connectionId,
        direction: "incoming",
        state: "pending",
        phase: "invitation-expired",
        peer: value.peer,
        invitationExpiresAt: value.invitationExpiresAt,
        invitationExpired: true,
      },
    ],
  });
  expect(JSON.stringify(result)).not.toContain(endpoint);
});

it.each([false, true])(
  "lists a Source-refused acceptance (expired=%s)",
  async (invitationExpired) => {
    jiraAdmin();
    const record = {
      connectionId: "77777777-7777-4777-8777-777777777777",
      direction: "incoming",
      state: "pending",
      peer: {
        cloudId: destination.cloudId,
        environmentId: destination.environmentId,
      },
      invitationExpiresAt: new Date(
        Date.now() + (invitationExpired ? -60_000 : 60_000),
      ).toISOString(),
    };
    forge.query.mockReturnValue({
      where: () => ({
        limit: () => ({
          getMany: async () => ({
            results: [
              {
                key: `peer-connection:v1:${record.connectionId}`,
                value: record,
              },
            ],
          }),
        }),
      }),
    });
    forge.readEntity.mockResolvedValue({
      revision: "refused",
      payload: {
        record,
        accept: {
          operationId: "88888888-8888-4888-8888-888888888888",
          startedAt: Date.now() - 120_000,
          sends: 1,
          digest: "synthetic-digest",
        },
        refused: true,
      },
    });

    const expected = {
      connections: [{ ...record, phase: "refused", invitationExpired }],
    };
    expect(await rpc("connections.list", {})).toEqual(expected);
    const { listConnections } = await import(
      "../../src/scout/connections-action"
    );
    expect(
      await listConnections(
        {},
        {
          installContext: `ari:cloud:jira::site/${sourceCloud}`,
          principal: { accountId: "admin" },
        },
      ),
    ).toEqual({ ok: true, status: expected });
  },
);

it.each(["acceptance", "readiness"] as const)(
  "lists Destination %s after its send window closes",
  async (step) => {
    jiraAdmin();
    const record = {
      connectionId: "77777777-7777-4777-8777-777777777777",
      direction: "incoming",
      peer: {
        cloudId: destination.cloudId,
        environmentId: destination.environmentId,
      },
      invitationExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      ...(step === "acceptance"
        ? { state: "pending", acceptanceProgress: "unconfirmed" }
        : { state: "active", readiness: "unconfirmed" }),
    };
    forge.query.mockReturnValue({
      where: () => ({
        limit: () => ({
          getMany: async () => ({ results: [{ value: record }] }),
        }),
      }),
    });
    forge.readEntity.mockResolvedValue({
      revision: "exhausted",
      payload: {
        record,
        [step === "acceptance" ? "accept" : "ready"]: {
          operationId: "88888888-8888-4888-8888-888888888888",
          startedAt: Date.now() - 600_000,
          sends: 1,
          digest: "synthetic-digest",
        },
      },
    });

    const result = await rpc("connections.list", {});
    const { presentConnection } = await import(
      "../../src/frontend/connection-workflow"
    );
    const connection = result.connections[0];
    expect(connection).toMatchObject({ phase: `${step}-exhausted` });
    const presentation = presentConnection(connection, false);
    expect(presentation.accept).toBeUndefined();
    expect(presentation.nextStep).toBe("Revoke and request a new invitation.");
    const { listConnections } = await import(
      "../../src/scout/connections-action"
    );
    expect(
      await listConnections(
        {},
        {
          installContext: `ari:cloud:jira::site/${sourceCloud}`,
          principal: { accountId: "admin" },
        },
      ),
    ).toEqual({ ok: true, status: result });
  },
);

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
  const result = await rpc("connections.list", {});
  const unknown = { state: "unknown", lastFailure: null, nextAttemptAt: null };
  expect(result.connections[0]).toMatchObject({
    state: "revoked",
    withdrawal: { storage: unknown, twg: unknown },
  });
});

const peerSite = {
  cloudId: "22222222-2222-4222-8222-222222222222",
  environmentId: "44444444-4444-4444-8444-444444444444",
};
const later = "2999-01-01T00:00:00.000Z";
const earlier = "2026-01-01T00:00:00.000Z";
// No writer stores these; each reports the phase its stored state implies.
it.each([
  {
    reason: "active-without-readiness",
    stored: { direction: "outgoing", state: "active", credentialGeneration: 1 },
    listed: { phase: "readiness-pending" },
  },
  {
    reason: "ready-without-credential",
    stored: { direction: "incoming", state: "active", readiness: "confirmed" },
    listed: { phase: "ready" },
  },
  {
    reason: "acceptance-progress-without-attempt",
    stored: {
      direction: "incoming",
      state: "pending",
      invitationExpiresAt: later,
      acceptanceProgress: "unconfirmed",
    },
    listed: { phase: "acceptance-pending", invitationExpired: false },
  },
  {
    reason: "outgoing-acceptance",
    stored: {
      direction: "outgoing",
      state: "pending",
      acceptanceProgress: "unconfirmed",
    },
    omitted: "acceptanceProgress",
    listed: { phase: "invitation-expired", invitationExpired: true },
  },
])(
  "lists an inconsistent $reason Connection by its stored state and logs why",
  async ({ reason, stored, listed, omitted }) => {
    jiraAdmin();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const value = {
      connectionId: "88888888-8888-4888-8888-888888888888",
      peer: peerSite,
      invitationExpiresAt: earlier,
      ...stored,
    };
    forge.query.mockReturnValue({
      where: () => ({
        limit: () => ({
          getMany: async () => ({
            results: [
              { key: `peer-connection:v1:${value.connectionId}`, value },
            ],
          }),
        }),
      }),
    });
    const result = await rpc("connections.list", {});
    const { [omitted ?? "none"]: _omitted, ...summary } = value as Record<
      string,
      unknown
    >;
    expect(result.connections).toEqual([{ ...summary, ...listed }]);
    expect(warn.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        msg: "workdown.connection.phase-inconsistent",
        connectionId: value.connectionId,
        reason,
      }),
    );
  },
);

it("binds continuations to the installation and original page size", async () => {
  jiraAdmin();
  forge.getSecret.mockResolvedValue(Buffer.alloc(32, 3).toString("base64"));
  const secondPage = vi.fn().mockResolvedValue({ results: [] });
  const limit = vi.fn().mockReturnValue({
    getMany: async () => ({ results: [], nextCursor: "native-cursor" }),
    cursor: () => ({ getMany: secondPage }),
  });
  forge.query.mockReturnValue({ where: () => ({ limit }) });
  const invoke = (params: object) => rpcResult("connections.list", params);
  const first = (await success(invoke({ limit: 1 }))) as { nextCursor: string };
  const cursor = first.nextCursor;
  expect(typeof cursor).toBe("string");
  expect(cursor).not.toContain("native-cursor");
  expect((await failure(invoke({ cursor, limit: 2 }))).code).toBe(-32602);
  expect((await failure(invoke({ cursor: `A${cursor}` }))).code).toBe(-32602);
  expect(await success(invoke({ cursor }))).toEqual({ connections: [] });
  expect(limit).toHaveBeenLastCalledWith(1);
  peerState.localCloud = destination.cloudId;
  expect((await failure(invoke({ cursor }))).code).toBe(-32602);
  expect(secondPage).toHaveBeenCalledOnce();
});

it("denies all admin RPC methods to a non-admin without reading or writing Connection storage", async () => {
  jiraAdmin();
  forge.getUrl.mockResolvedValue(endpoint);
  const invitation = await rpc("connections.invite", { destination });
  webhookDestination();
  vi.clearAllMocks();
  jiraAdmin(false);
  const connection = webhookConnection;
  for (const [method, params] of [
    [
      "connections.invite",
      { destination: { ...destination, cloudId: sourceCloud } },
    ],
    ["connections.import", { invitation }],
    ["connections.list", {}],
    ["connections.accept", { connectionId: connection }],
    ["connections.revoke", { connectionId: connection }],
    ["webhooks.get", { connection }],
    ["webhooks.set", { connection, configuration: webhookConfiguration }],
  ] as const) {
    expect(await failure(rpcResult(method, params)), method).toMatchObject({
      kind: "rpc",
      code: -32001,
    });
  }
  expect(forge.get).not.toHaveBeenCalled();
  expect(forge.getSecret).not.toHaveBeenCalled();
  expect(forge.query).not.toHaveBeenCalled();
  expect(forge.readEntity).not.toHaveBeenCalled();
  expect(forge.set).not.toHaveBeenCalled();
  expect(forge.setSecret).not.toHaveBeenCalled();
  expect(forge.deleteSecret).not.toHaveBeenCalled();
  expect(forge.transact).not.toHaveBeenCalled();
});

it("refuses to accept a local outgoing invitation", async () => {
  jiraAdmin();
  forge.getUrl.mockResolvedValue(endpoint);
  const invitation = await rpc("connections.invite", { destination });
  forge.get.mockResolvedValue(forge.set.mock.calls[0]?.[1]);
  forge.set.mockClear();
  forge.setSecret.mockClear();
  const response = await failure(
    rpcResult("connections.accept", {
      connectionId: invitation.connectionId,
    }),
  );
  expect(response).toMatchObject({ kind: "rpc", code: -32016 });
  expect(forge.getSecret).not.toHaveBeenCalled();
  expect(forge.set).not.toHaveBeenCalled();
  expect(forge.setSecret).not.toHaveBeenCalled();
});

it("does not process a notification or unrecognized invite parameter", async () => {
  jiraAdmin();
  expect(
    JSON.parse(
      (
        await webtrigger().request({
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            method: "connections.invite",
            params: { destination },
          }),
        })
      ).body,
    ).error.code,
  ).toBe(-32600);
  expect(
    (
      await failure(
        rpcResult("connections.invite", {
          destination,
          installationId: sourceCloud,
        }),
      )
    ).code,
  ).toBe(-32602);
  expect(forge.setSecret).not.toHaveBeenCalled();
});

it("refuses expired or unsafe invitations before storing a secret", async () => {
  jiraAdmin();
  forge.getUrl.mockResolvedValue(endpoint);
  const invitation = await rpc("connections.invite", { destination });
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
      (
        await failure(
          rpcResult("connections.import", {
            invitation: { ...invitation, ...change },
          }),
        )
      ).code,
    ).toBe(-32016);
  }
  expect(forge.setSecret).not.toHaveBeenCalled();
});
