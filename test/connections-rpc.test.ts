import { afterEach, expect, it, vi } from "vitest";
import { onPeer, runSync } from "../src/index";
import { onRetry } from "../src/retry-trigger";

vi.mock("@forge/events", async (original) => ({
  ...(await original<typeof import("@forge/events")>()),
  Queue: class {
    push = forge.enqueue;
  },
}));

const forge = vi.hoisted(() => ({
  audit: vi.fn(),
  setSecret: vi.fn(),
  getSecret: vi.fn(),
  set: vi.fn(),
  get: vi.fn(),
  getUrl: vi.fn(),
  query: vi.fn(),
  peerFetch: vi.fn(),
  enqueue: vi.fn().mockResolvedValue({ jobId: "synthetic-job" }),
  readEntity: vi.fn(),
  transact: vi.fn(),
  deleteSecret: vi.fn(),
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
  fetch: forge.peerFetch,
}));
vi.mock("@forge/kvs", async (original) => ({
  ...(await original<typeof import("@forge/kvs")>()),
  kvs: {
    ...forge,
    entity: (name: string) =>
      name === "log-event" ? { set: forge.audit } : { get: forge.readEntity },
  },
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

it.each([
  "none",
  "accept",
  "ready",
  "tampered",
  "audit-unavailable",
  "revoke-source",
  "revoke-destination",
  "revoke-unreachable",
  "revoke-expired",
  "revoke-lost-receipt",
  "revoke-unconfirmed-acceptance",
  "revoke-blocks-readiness",
])("handles peer handshake scenario: %s", async (lost) => {
  forge.enqueue.mockResolvedValue({ jobId: "synthetic-job" });
  let dropped = false;
  if (lost === "audit-unavailable") {
    forge.audit.mockImplementation(async (_key, value) => {
      if (
        localCloud === sourceCloud &&
        value.event.type === "com.forge-ahead.rpc.attempt" &&
        value.event.data.method === "connections.accept"
      )
        throw new Error("Unavailable");
    });
  }
  const stores = new Map<string, Map<string, unknown>>();
  const localStore = () => {
    let store = stores.get(localCloud);
    if (!store) {
      store = new Map();
      stores.set(localCloud, store);
    }
    return store;
  };
  forge.get.mockImplementation(async (key) => localStore().get(key));
  forge.set.mockImplementation(async (key, value, options) => {
    if (options?.keyPolicy === "FAIL_IF_EXISTS" && localStore().has(key))
      throw new Error("Conflict");
    localStore().set(key, value);
  });
  forge.query.mockImplementation(() => ({
    where: () => ({
      limit: () => ({
        getMany: async () => ({
          results: [...localStore()]
            .filter(([key]) => key.startsWith("peer-connection:v1:"))
            .map(([key, value]) => ({ key, value })),
        }),
      }),
    }),
  }));
  forge.getSecret.mockImplementation(async (key) =>
    localStore().get(`secret:${key}`),
  );
  forge.setSecret.mockImplementation(async (key, value) => {
    const secretKey = `secret:${key}`;
    if (localStore().has(secretKey)) throw new Error("Conflict");
    localStore().set(secretKey, value);
  });
  const destinationEndpoint =
    "https://99999999-9999-4999-8999-999999999999.webtrigger.atlassian.app/public/synthetic-destination";
  forge.getUrl.mockImplementation(async () =>
    localCloud === sourceCloud ? endpoint : destinationEndpoint,
  );
  forge.readEntity.mockImplementation(async (key) =>
    localStore().get(`lifecycle:${key}`),
  );
  forge.transact.mockImplementation(() => ({
    set: (key: string, value: unknown) => ({
      execute: async () => {
        localStore().set(`lifecycle:${key}`, value);
      },
    }),
  }));
  forge.deleteSecret.mockImplementation(async (key) => {
    localStore().delete(`secret:${key}`);
  });
  forge.peerFetch.mockImplementation(async (url: string, init: RequestInit) => {
    const sender = localCloud;
    expect(url).toBe(sender === sourceCloud ? destinationEndpoint : endpoint);
    expect(init.redirect).toBe("error");
    const operation = JSON.parse(String(init.body)).operation;
    if (
      lost === "revoke-blocks-readiness" &&
      operation === "ready" &&
      !dropped
    ) {
      dropped = true;
      throw new Error("Synthetic readiness request lost before arrival");
    }
    localCloud = sender === sourceCloud ? destination.cloudId : sourceCloud;
    try {
      const response = await onPeer(
        {
          method: "POST",
          path: new URL(url).pathname,
          userPath: "",
          queryParameters: {},
          headers: Object.fromEntries(
            Object.entries(init.headers ?? {}).map(([key, value]) => [
              key,
              [String(value)],
            ]),
          ),
          body: String(init.body) + (lost === "tampered" ? " " : ""),
        },
        { installContext: `ari:cloud:jira::site/${localCloud}` },
      );
      if (
        !dropped &&
        (operation === lost ||
          (lost === "revoke-unconfirmed-acceptance" &&
            operation === "accept") ||
          (lost === "revoke-lost-receipt" && operation === "revoke"))
      ) {
        expect(response.statusCode).toBe(200);
        dropped = true;
        throw new Error("Synthetic lost acknowledgement");
      }
      return new Response(response.body, {
        status: response.statusCode,
        headers: Object.fromEntries(
          Object.entries(response.headers ?? {}).map(([key, values]) => [
            key,
            values.join(","),
          ]),
        ),
      });
    } finally {
      localCloud = sender;
    }
  });
  jiraAdmin();
  const { result: invitation } = JSON.parse(
    (await rpc("connections.invite", { destination })).body,
  );
  localCloud = destination.cloudId;
  expect(
    JSON.parse((await rpc("connections.import", { invitation })).body).result
      .state,
  ).toBe("pending");
  const accept = async () =>
    JSON.parse(
      (
        await rpc("connections.accept", {
          connectionId: invitation.connectionId,
        })
      ).body,
    );
  if (lost === "tampered" || lost === "audit-unavailable") {
    for (let attempt = 0; attempt < 4; attempt++) {
      expect(await accept()).toMatchObject({ error: { code: -32018 } });
    }
    expect(forge.peerFetch).toHaveBeenCalledTimes(3);
    expect(
      JSON.parse((await rpc("connections.list", {})).body).result.connections,
    ).toEqual([
      expect.objectContaining({
        state: "pending",
        acceptanceProgress: "unconfirmed",
      }),
    ]);
    localCloud = sourceCloud;
    expect(
      JSON.parse((await rpc("connections.list", {})).body).result.connections,
    ).toEqual([
      expect.objectContaining({ state: "pending", direction: "outgoing" }),
    ]);
    return;
  }
  if (lost === "accept" || lost === "ready") {
    expect(await accept()).toMatchObject({
      error: { code: lost === "accept" ? -32018 : -32019 },
    });
    expect(dropped).toBe(true);
  }
  const acceptance = await accept();
  if (
    lost === "revoke-unconfirmed-acceptance" ||
    lost === "revoke-blocks-readiness"
  ) {
    expect(acceptance).toMatchObject({
      error: {
        code: lost === "revoke-unconfirmed-acceptance" ? -32018 : -32019,
      },
    });
  } else {
    expect(acceptance.result).toMatchObject({
      direction: "incoming",
      state: "active",
      readiness: "confirmed",
      credentialGeneration: 1,
    });
    expect(JSON.stringify(acceptance.result)).not.toContain(
      invitation.bootstrapSecret,
    );
    expect(JSON.stringify(acceptance.result)).not.toContain(
      "webtrigger.atlassian.app",
    );
    expect(await accept()).toMatchObject({ error: { code: -32016 } });
  }
  if (lost.startsWith("revoke-")) {
    const initiator =
      lost === "revoke-source" || lost === "revoke-blocks-readiness"
        ? sourceCloud
        : destination.cloudId;
    localCloud = initiator;
    if (lost === "revoke-unreachable" || lost === "revoke-expired") {
      forge.peerFetch.mockClear();
      forge.peerFetch.mockRejectedValue(new Error("Synthetic outage"));
    }
    const { result: revoked } = JSON.parse(
      (
        await rpc("connections.revoke", {
          connectionId: invitation.connectionId,
        })
      ).body,
    );
    expect(revoked).toMatchObject({ state: "revoked" });
    if (lost === "revoke-expired") {
      expect(revoked.revocationNotification).toBe("pending");
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600_001);
      try {
        expect(
          JSON.parse((await rpc("connections.list", {})).body).result
            .connections,
        ).toEqual([
          expect.objectContaining({
            state: "revoked",
            revocationNotification: "failed",
          }),
        ]);
        expect(forge.peerFetch).toHaveBeenCalledOnce();
      } finally {
        vi.mocked(Date.now).mockRestore();
      }
      return;
    }
    if (lost === "revoke-unreachable") {
      expect(revoked.revocationNotification).toBe("pending");
      for (let i = 0; i < 3; i++) {
        const scheduled = forge.enqueue.mock.calls[i]?.[0];
        expect(scheduled?.delayInSeconds).toBeGreaterThanOrEqual(
          [5, 15, 45][i] ?? 0,
        );
        const event = {
          ...scheduled,
          queueName: "workdown-retries",
          jobId: "test",
          eventId: String(i),
        };
        const context = { installContext: `ari:cloud:jira::site/${initiator}` };
        await onRetry(event, context);
        await onRetry(event, context);
      }
      expect(forge.peerFetch).toHaveBeenCalledTimes(4);
      const requests = forge.peerFetch.mock.calls.map(
        ([, request]) => new Headers(request.headers),
      );
      expect(
        new Set(requests.map((h) => h.get("workdown-operation-id"))).size,
      ).toBe(1);
      expect(new Set(requests.map((h) => h.get("workdown-nonce"))).size).toBe(
        4,
      );
      expect(
        JSON.parse(
          (
            await rpc("connections.revoke", {
              connectionId: invitation.connectionId,
            })
          ).body,
        ).result,
      ).toMatchObject({ state: "revoked", revocationNotification: "failed" });
      expect(forge.peerFetch).toHaveBeenCalledTimes(4);
      localCloud = sourceCloud;
      expect(
        JSON.parse((await rpc("connections.list", {})).body).result.connections,
      ).toEqual([expect.objectContaining({ state: "active" })]);
      return;
    }
    if (lost === "revoke-lost-receipt") {
      expect(revoked.revocationNotification).toBe("pending");
      const [scheduled] = forge.enqueue.mock.calls[0] ?? [];
      expect(scheduled).toBeDefined();
      await onRetry(
        {
          ...scheduled,
          queueName: "workdown-retries",
          jobId: "test",
          eventId: "retry",
        },
        {
          installContext: `ari:cloud:jira::site/${initiator}`,
        },
      );
    }
    if (lost === "revoke-blocks-readiness") {
      const delayed = forge.peerFetch.mock.calls.find(
        ([, init]) => JSON.parse(String(init.body)).operation === "ready",
      );
      if (!delayed) throw Error("Missing signed readiness request");
      localCloud = destination.cloudId;
      expect((await forge.peerFetch(...delayed)).status).toBe(404);
    }
    for (const cloud of [sourceCloud, destination.cloudId]) {
      localCloud = cloud;
      expect(
        JSON.parse((await rpc("connections.list", {})).body).result.connections,
      ).toEqual([
        expect.objectContaining({
          state: "revoked",
          revocationNotification: "acknowledged",
        }),
      ]);
    }
    return;
  }
  expect(forge.peerFetch).toHaveBeenCalledTimes(lost === "none" ? 2 : 3);
  if (lost !== "none") {
    const attempts = forge.peerFetch.mock.calls
      .map(([, request]) => request as RequestInit)
      .filter(({ body }) => JSON.parse(String(body)).operation === lost);
    expect(attempts[0]?.body).toBe(attempts[1]?.body);
    const first = new Headers(attempts[0]?.headers);
    const retry = new Headers(attempts[1]?.headers);
    expect(first.get("workdown-operation-id")).toBe(
      retry.get("workdown-operation-id"),
    );
    expect(first.get("workdown-nonce")).not.toBe(retry.get("workdown-nonce"));
  }
  localCloud = sourceCloud;
  const { result: source } = JSON.parse(
    (await rpc("connections.list", {})).body,
  );
  expect(source.connections).toEqual([
    expect.objectContaining({
      connectionId: invitation.connectionId,
      direction: "outgoing",
      state: "active",
      readiness: "confirmed",
    }),
  ]);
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
