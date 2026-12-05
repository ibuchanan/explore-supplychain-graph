import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { onJiraChange } from "../../src/adapters/jira/jira-trigger";
import { onPeer, runSync } from "../../src/index";
import type { Lifecycle } from "../../src/peer-connection/connection-storage";
import {
  digest,
  encodeHeaders,
  keys,
  requestFields,
  sign,
} from "../../src/peer-connection/peer-wire";
import { onRetry } from "../../src/retry-trigger";

vi.mock("../../src/adapters/jira/jira-event-adapter", () => ({
  eventPrincipal: (accountId: string) => ({
    accountId,
    authorization: async (path: string) =>
      fetch(`https://api.atlassian.com/rest/api/3/${path}`),
  }),
}));

const transferDocument = `ari:cloud:jira:11111111-1111-4111-8111-111111111111:issue/10042`;
const transferWorkdown = () =>
  readFileSync(
    new URL(
      "../fixtures/workdown-export/epic-empty-description.workdown",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll(
    "00000000-0000-4000-8000-000000000001",
    "11111111-1111-4111-8111-111111111111",
  );

vi.mock("@forge/events", async (original) => ({
  ...(await original<typeof import("@forge/events")>()),
  Queue: class {
    push = forge.enqueue;
  },
}));

const forge = vi.hoisted(() => ({
  audit: vi.fn(),
  setObjects: vi.fn(),
  deleteObjects: vi.fn(),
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
          : destinationInstallation,
    },
    installation: {
      ari: {
        installationId:
          localCloud === sourceCloud
            ? "66666666-6666-4666-8666-666666666666"
            : destinationInstallation,
      },
      contexts: [{ cloudId: installationCloudOverride ?? localCloud }],
    },
    environmentType: "DEVELOPMENT",
  }),
  webTrigger: { getUrl: forge.getUrl },
  fetch: forge.peerFetch,
}));
vi.mock("@forge/teamwork-graph", async (original) => ({
  ...(await original<typeof import("@forge/teamwork-graph")>()),
  graph: {
    setObjects: forge.setObjects,
    deleteObjectsByExternalId: forge.deleteObjects,
  },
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
const defaultDestinationInstallation = "99999999-9999-4999-8999-999999999999";
let destinationInstallation = defaultDestinationInstallation;
let installationCloudOverride: string | undefined;
afterEach(() => {
  installationCloudOverride = undefined;
  localCloud = sourceCloud;
  destinationInstallation = defaultDestinationInstallation;
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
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

const webhookConnection = "77777777-7777-4777-8777-777777777777";
const webhookConfiguration = {
  url: "https://api-private.atlassian.com/automation/webhooks/jira/a/00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002",
  webhookSecret: "synthetic-token",
};

function webhookDestination(overrides: Record<string, unknown> = {}) {
  localCloud = destination.cloudId;
  jiraAdmin();
  forge.readEntity.mockImplementation(async (id: string) =>
    id === webhookConnection
      ? {
          revision: "current",
          payload: {
            record: {
              connectionId: id,
              direction: "incoming",
              state: "active",
              ...overrides,
            },
          },
        }
      : undefined,
  );
  const secrets = new Map<string, unknown>();
  forge.setSecret.mockImplementation(async (key, value) => {
    secrets.set(key, value);
  });
  forge.getSecret.mockImplementation(async (key) => secrets.get(key));
  forge.deleteSecret.mockImplementation(async (key) => {
    secrets.delete(key);
  });
}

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

it("rejects unsafe configuration and requires current Destination admin authority and critical audit", async () => {
  const connection = webhookConnection;
  const call = async (method: string, params: unknown, id: number | null = 1) =>
    JSON.parse((await rpc(`webhooks.${method}`, params, id)).body);
  const set = (configuration: unknown) =>
    call("set", { connection, configuration });
  webhookDestination();
  jiraAdmin(false);
  expect(await call("get", { connection })).toMatchObject({
    error: { code: -32001 },
  });
  expect(await set(webhookConfiguration)).toMatchObject({
    error: { code: -32001 },
  });
  expect(forge.readEntity).not.toHaveBeenCalled();
  jiraAdmin();
  expect(await call("set", { connection })).toMatchObject({
    error: { code: -32602 },
  });
  expect(
    await call(
      "set",
      { connection, configuration: webhookConfiguration },
      null,
    ),
  ).toMatchObject({ error: { code: -32600 } });
  for (const url of [
    webhookConfiguration.url.replace("api-private", "untrusted"),
    `${webhookConfiguration.url}?x=ignored`,
    `${webhookConfiguration.url}\n`,
  ])
    expect(await set({ ...webhookConfiguration, url })).toMatchObject({
      error: { code: -32602 },
    });
  for (const record of [
    { direction: "outgoing" },
    { state: "pending" },
    { state: "revoked" },
  ]) {
    webhookDestination(record);
    expect(await set(webhookConfiguration)).toMatchObject({
      error: { code: -32010 },
    });
    expect(await call("get", { connection })).toMatchObject({
      error: { code: -32010 },
    });
  }
  webhookDestination();
  forge.audit.mockRejectedValue(new Error("Unavailable"));
  expect(await set(webhookConfiguration)).toMatchObject({
    error: { code: -32603 },
  });
  expect(forge.setSecret).not.toHaveBeenCalled();
  expect(forge.peerFetch).not.toHaveBeenCalled();
});

function enableRealDelivery() {
  vi.stubEnv(
    "WORKDOWN_REAL_PEER_INSTALLATIONS",
    `66666666-6666-4666-8666-666666666666,${destinationInstallation}`,
  );
}

it("reads retained Workdown locally on an enabled incoming Peer Connection", async () => {
  vi.stubEnv(
    "WORKDOWN_REAL_PEER_INSTALLATIONS",
    "66666666-6666-4666-8666-666666666666",
  );
  jiraAdmin(false);
  localCloud = destination.cloudId;
  const connection = "77777777-7777-4777-8777-777777777777";
  const document = `ari:cloud:jira:${sourceCloud}:issue/10042`;
  const workdown = readFileSync(
    new URL(
      "../fixtures/workdown-export/epic-empty-description.workdown",
      import.meta.url,
    ),
    "utf8",
  ).replaceAll("00000000-0000-4000-8000-000000000001", sourceCloud);
  const key = createHash("sha256")
    .update(JSON.stringify([localCloud, connection, "destination", document]))
    .digest("hex");
  forge.readEntity.mockImplementation(async (id: string) => {
    if (id === connection)
      return {
        revision: "current",
        payload: {
          record: {
            connectionId: connection,
            direction: "incoming",
            state: "active",
            readiness: "confirmed",
            credentialGeneration: 1,
            peer: {
              cloudId: sourceCloud,
              environmentId: "33333333-3333-4333-8333-333333333333",
              installationId: "66666666-6666-4666-8666-666666666666",
            },
            peerEndpoint: endpoint,
          },
        },
      };
    if (id === key) return { version: "12", payload: { document } };
    if (id.startsWith(`${key}:`))
      return {
        version: "12",
        payload: id.endsWith(":0")
          ? Buffer.from(workdown).toString("base64")
          : "",
      };
    return undefined;
  });
  const read = () => rpc("document.get", { connection, document });
  expect(JSON.parse((await read()).body)).toMatchObject({
    error: { code: -32010 },
  });
  enableRealDelivery();
  const { result } = JSON.parse((await read()).body);
  expect(result).toEqual({
    connection,
    document,
    loopback: false,
    updateSequenceNumber: 12,
    workdown,
  });
  expect(forge.peerFetch).not.toHaveBeenCalled();
});

async function signedPeerPublication(webhook: string) {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-03T15:22:32.000Z"));
  try {
    jiraAdmin(false);
    localCloud = destination.cloudId;
    const connection = "77777777-7777-4777-8777-777777777777";
    const document = transferDocument;
    const workdown = transferWorkdown();
    const path = "/public/synthetic-destination";
    destinationInstallation = "88888888-8888-4888-8888-888888888888";
    enableRealDelivery();
    const storage = new Map<string, unknown>();
    storage.set(connection, {
      revision: "current",
      payload: {
        record: {
          connectionId: connection,
          direction: "incoming",
          state: "active",
          readiness: "confirmed",
          credentialGeneration: 1,
          peer: {
            cloudId: sourceCloud,
            environmentId: "33333333-3333-4333-8333-333333333333",
            installationId: "66666666-6666-4666-8666-666666666666",
          },
          peerEndpoint:
            "https://66666666-6666-4666-8666-666666666666.webtrigger.atlassian.app/public/synthetic-source",
        },
      },
    });
    forge.getUrl.mockResolvedValue(
      `https://88888888-8888-4888-8888-888888888888.webtrigger.atlassian.app${path}`,
    );
    const secrets = new Map<string, unknown>();
    forge.getSecret.mockImplementation(
      async (key) =>
        secrets.get(key) ??
        (key.endsWith(":operational")
          ? Buffer.alloc(32, 1).toString("base64url")
          : undefined),
    );
    forge.setSecret.mockImplementation(async (key, value) => {
      secrets.set(key, value);
    });
    forge.deleteSecret.mockImplementation(async (key) => {
      secrets.delete(key);
    });
    forge.readEntity.mockImplementation(async (key) => storage.get(key));
    forge.transact.mockImplementation(() => {
      const writes = new Map<string, unknown>();
      const tx = {
        check: () => tx,
        set: (key: string, value: unknown) => {
          writes.set(key, value);
          return tx;
        },
        execute: async () => {
          for (const [key, value] of writes) storage.set(key, value);
        },
      };
      return tx;
    });
    const configure = async (
      configuration: typeof webhookConfiguration | null,
    ) => {
      jiraAdmin();
      try {
        expect(
          JSON.parse(
            (await rpc("webhooks.set", { connection, configuration })).body,
          ).result,
        ).toEqual({ connection, configured: configuration !== null });
      } finally {
        jiraAdmin(false);
      }
    };
    if (webhook !== "unconfigured") {
      vi.mocked(Date.now).mockRestore();
      await configure(webhookConfiguration);
      vi.spyOn(Date, "now").mockReturnValue(
        Date.parse("2026-12-03T15:22:32.000Z"),
      );
    }
    forge.peerFetch.mockResolvedValueOnce(
      new Response(null, { status: 429, headers: { "Retry-After": "60" } }),
    );
    const response = await onPeer(
      {
        method: "POST",
        path,
        queryParameters: {},
        headers: {
          "Content-Type": ["application/json"],
          "Workdown-Version": ["1"],
          "Workdown-Connection-Id": [connection],
          "Workdown-Generation": ["1"],
          "Workdown-Operation-Id": ["11111111-1111-4111-8111-000000000046"],
          "Workdown-Nonce": ["aaaaaaaa-aaaa-4aaa-8aaa-000000000046"],
          "Workdown-Timestamp": ["2026-12-03T15:22:32.000Z"],
          "Workdown-Signature": ["sw85rQxelPehlaqei6tZCMAXHJ3rFraGyAWnoWGlk8w"],
        },
        body: JSON.stringify({
          operation: "deliver",
          document,
          updateSequenceNumber: 12,
          workdown,
        }),
      },
      { installContext: `ari:cloud:jira::site/${localCloud}` },
    );
    expect(response.statusCode).toBe(200);
    expect(forge.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        body: { connection, document, sequence: 12, stage: "ingestion" },
      }),
    );
    expect(response.headers?.["Workdown-Signature"]).toEqual([
      "683-q-gA7Pq02LZkygWmAsIw3OaG97HqrScr2g0MKJo",
    ]);
    expect(JSON.parse(response.body ?? "null")).toEqual({
      outcome: "accepted",
      document,
      updateSequenceNumber: 12,
    });
    expect(
      JSON.parse((await rpc("document.get", { connection, document })).body)
        .result,
    ).toMatchObject({ workdown, updateSequenceNumber: 12, loopback: false });
    const externalId = `workdown:v1:${createHash("sha256")
      .update(JSON.stringify([connection, document]))
      .digest("hex")}`;
    forge.get.mockImplementation(async (key) =>
      key === `workdown-graph:${localCloud}:development-loopback`
        ? "synthetic-twg-connector"
        : undefined,
    );
    forge.setObjects.mockResolvedValue({
      success: true,
      results: {
        accepted: [
          { entityType: "atlassian:document", entityId: { id: externalId } },
        ],
      },
    });
    await onRetry(
      {
        queueName: "workdown-retries",
        jobId: "synthetic-job",
        eventId: "synthetic-event",
        body: { connection, document, sequence: 12, stage: "ingestion" },
      },
      { installContext: `ari:cloud:jira::site/${localCloud}` },
    );
    expect(forge.setObjects).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "synthetic-twg-connector",
        objects: [
          expect.objectContaining({
            id: externalId,
            updateSequenceNumber: 12,
          }),
        ],
      }),
    );
    expect(
      JSON.parse(
        (await rpc("publication.status", { connection, document })).body,
      ).result,
    ).toMatchObject({ loopback: false, publishedSequence: 12 });
    const notice = async () =>
      JSON.parse(
        (await rpc("publication.status", { connection, document })).body,
      ).result.notification;
    if (webhook === "unconfigured") {
      expect(await notice()).toMatchObject({ state: "disabled" });
      expect(forge.peerFetch).not.toHaveBeenCalled();
      return;
    }
    const payload = { connection, document, updateSequenceNumber: 12 };
    const assertPost = (call: number, config: typeof webhookConfiguration) => {
      const [url, init] = forge.peerFetch.mock.calls[call] ?? [];
      expect(url).toBe(config.url);
      expect(init).toMatchObject({ method: "POST", redirect: "manual" });
      expect(new Headers(init.headers).get("X-Automation-Webhook-Token")).toBe(
        config.webhookSecret,
      );
      expect(new Headers(init.headers).get("Content-Type")).toBe(
        "application/json",
      );
      expect(JSON.parse(init.body)).toEqual(payload);
    };
    assertPost(0, webhookConfiguration);
    expect(await notice()).toMatchObject({
      state: "retrying",
      lastFailure: "rate-limited",
    });
    expect(forge.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        body: { connection, document, sequence: 12, stage: "notification" },
        delayInSeconds: 60,
      }),
    );
    const replacement = {
      url: webhookConfiguration.url.replace(/2$/, "3"),
      webhookSecret: "synthetic-replacement",
    };
    // Real time for the critical config audit, then move the retry clock forward.
    vi.mocked(Date.now).mockRestore();
    await configure(webhook === "remove" ? null : replacement);
    vi.spyOn(Date, "now").mockReturnValue(
      Date.parse("2026-12-03T15:23:32.000Z"),
    );
    forge.peerFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await onRetry(
      {
        queueName: "workdown-retries",
        jobId: "synthetic-job",
        eventId: "synthetic-retry",
        body: { connection, document, sequence: 12, stage: "notification" },
      },
      { installContext: `ari:cloud:jira::site/${localCloud}` },
    );
    expect(forge.setObjects).toHaveBeenCalledOnce();
    if (webhook === "remove") {
      expect(forge.peerFetch).toHaveBeenCalledOnce();
      expect(await notice()).toMatchObject({ state: "disabled" });
    } else {
      expect(forge.peerFetch).toHaveBeenCalledTimes(2);
      assertPost(1, replacement);
      expect(await notice()).toMatchObject({
        state: "succeeded",
        lastSuccessfulSequence: 12,
      });
    }
  } finally {
    vi.mocked(Date.now).mockRestore();
  }
}

it.each(["unconfigured", "replace", "remove"])(
  "publishes a signed peer update with webhook scenario: %s",
  signedPeerPublication,
);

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

it("rejects conflicting installation identity before accessing connection state", async () => {
  jiraAdmin();
  installationCloudOverride = destination.cloudId;

  for (const [method, params] of [
    ["connections.invite", { destination }],
    ["connections.list", {}],
    ["connections.accept", { connectionId: webhookConnection }],
    ["connections.revoke", { connectionId: webhookConnection }],
  ] as const) {
    const response = await rpc(method, params);
    expect(JSON.parse(response.body)).toMatchObject({
      error: { code: -32015 },
    });
  }
  expect(forge.getUrl).not.toHaveBeenCalled();
  expect(forge.query).not.toHaveBeenCalled();
  expect(forge.readEntity).not.toHaveBeenCalled();
  expect(forge.setSecret).not.toHaveBeenCalled();
  expect(forge.transact).not.toHaveBeenCalled();
});

const endpoint =
  "https://66666666-6666-4666-8666-666666666666.webtrigger.atlassian.app/public/synthetic-endpoint";

function peerRequestFixture(phase: "accept" | "ready") {
  const now = Date.parse("2026-01-01T00:00:00.000Z");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  vi.stubEnv("WORKDOWN_REAL_PEER_INSTALLATIONS", "");
  const connectionId = "77777777-7777-4777-8777-777777777777";
  const operationId = "88888888-8888-4888-8888-888888888888";
  const source = {
    cloudId: sourceCloud,
    environmentId: "33333333-3333-4333-8333-333333333333",
    appId: "55555555-5555-4555-8555-555555555555",
    installationId: "66666666-6666-4666-8666-666666666666",
    peerEndpoint: endpoint,
  };
  const peer = {
    ...destination,
    appId: source.appId,
    installationId: defaultDestinationInstallation,
    peerEndpoint: `https://${defaultDestinationInstallation}.webtrigger.atlassian.app/public/synthetic-destination`,
  };
  const bootstrapSecret = Buffer.alloc(32, 1).toString("base64url");
  const operationalSecret = Buffer.alloc(32, 2).toString("base64url");
  const bootstrap = phase === "accept";
  const generation = bootstrap ? "0" : "1";
  const key = keys(
    bootstrap ? bootstrapSecret : operationalSecret,
    source,
    peer,
    connectionId,
    generation,
  );
  const body = JSON.stringify(
    bootstrap
      ? { operation: phase, destination: peer, operationalSecret }
      : { operation: phase },
  );
  const lifecycle: Lifecycle = {
    revision: "test-revision",
    payload: {
      record: {
        connectionId,
        direction: "outgoing",
        state: bootstrap ? "pending" : "active",
        peer,
        peerEndpoint: peer.peerEndpoint,
        invitationExpiresAt: new Date(now + 1000).toISOString(),
        ...(bootstrap
          ? {}
          : { credentialGeneration: 1, readiness: "unconfirmed" }),
      },
    },
  };
  const record = lifecycle.payload.record;
  forge.readEntity.mockResolvedValue(lifecycle);
  forge.getUrl.mockResolvedValue(endpoint);
  forge.getSecret.mockImplementation(async (name: string) => {
    if (name.endsWith(":bootstrap")) return bootstrapSecret;
    if (name.endsWith(":operational")) return operationalSecret;
    if (name.endsWith(":receipt-keys")) return key;
    return undefined;
  });
  const commit = vi.fn();
  forge.transact.mockReturnValue({ set: () => ({ execute: commit }) });
  const request = (contents = body): Parameters<typeof onPeer>[0] => {
    const metadata = {
      connectionId,
      generation,
      operationId,
      nonce: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      timestamp: new Date(now).toISOString(),
    };
    const fields = requestFields(source, peer, metadata, contents);
    const headers = encodeHeaders(metadata, sign(key.request, fields));
    return {
      method: "POST",
      queryParameters: {},
      path: new URL(endpoint).pathname,
      headers: Object.fromEntries(
        Object.entries(headers).map(([name, value]) => [name, [value]]),
      ),
      body: contents,
    };
  };
  return {
    now,
    body,
    record,
    lifecycle,
    request,
    commit,
    receipt: { operationId, digest: digest(body), committedAt: now },
    context: { installContext: `ari:cloud:jira::site/${sourceCloud}` },
  };
}

const hiddenPeer = {
  statusCode: 404,
  headers: { "Content-Type": ["text/plain"] },
  body: "Not found",
};
const unavailablePeer = {
  statusCode: 503,
  headers: { "Content-Type": ["text/plain"] },
  body: "Unavailable",
};
const signedPeerRejection = {
  statusCode: 409,
  headers: { "Workdown-Signature": [expect.any(String)] },
  body: '{"outcome":"rejected"}',
};

it.each([
  ["missing headers", { headers: {} }],
  ["non-POST method", { method: "GET" }],
  ["user path", { userPath: "/extra" }],
  ["query parameters", { queryParameters: { extra: ["1"] } }],
  ["oversized UTF-8 body", { body: "é".repeat(2049) }],
  ["empty body", { body: "" }],
  ["wrong endpoint", { path: "/other" }],
] satisfies [string, Partial<Parameters<typeof onPeer>[0]>][])(
  "hides the peer endpoint for %s before reading state",
  async (_label, patch) => {
    const { request, context } = peerRequestFixture("ready");
    expect(await onPeer({ ...request(), ...patch }, context)).toEqual(
      hiddenPeer,
    );
    expect(forge.readEntity).not.toHaveBeenCalled();
  },
);

it("hides invalid binding, missing lifecycle, and a mismatched lifecycle ID", async () => {
  const { request, context, record, lifecycle } = peerRequestFixture("ready");
  expect(await onPeer(request(), {})).toEqual(hiddenPeer);
  expect(forge.getUrl).not.toHaveBeenCalled();
  forge.readEntity.mockResolvedValueOnce(undefined);
  expect(await onPeer(request(), context)).toEqual(hiddenPeer);
  record.connectionId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  forge.readEntity.mockResolvedValue(lifecycle);
  expect(await onPeer(request(), context)).toEqual(hiddenPeer);
  expect(forge.getSecret).not.toHaveBeenCalled();
});

it("keeps the handshake byte limit even when delivery is enabled", async () => {
  const { request, context, body } = peerRequestFixture("ready");
  enableRealDelivery();
  const atLimit = request(body.padEnd(4096));
  Reflect.deleteProperty(atLimit, "queryParameters");
  expect((await onPeer(atLimit, context)).statusCode).toBe(200);
  forge.getSecret.mockClear();
  expect(await onPeer(request(body.padEnd(4097)), context)).toEqual(hiddenPeer);
  expect(forge.getSecret).not.toHaveBeenCalled();
});

it.each([
  "{",
  "null",
  "{}",
  '{"operation":"ready","extra":true}',
  '{"operation":"ready","operation":"ready"}',
  '{"operation":"revoke","extra":true}',
])("hides invalid operational body %s before secret lookup", async (body) => {
  const { request, context } = peerRequestFixture("ready");
  expect(await onPeer(request(body), context)).toEqual(hiddenPeer);
  expect(forge.getSecret).not.toHaveBeenCalled();
});

it.each([
  ["malformed JSON", () => "{"],
  ["wrong operation", (body: string) => body.replace('"accept"', '"ready"')],
  [
    "duplicate nested member",
    (body: string) =>
      body.replace('"destination":{', '"destination":{"cloudId":"ignored",'),
  ],
] as const)("hides bootstrap payload with %s", async (_label, change) => {
  const { request, context, body } = peerRequestFixture("accept");
  expect(await onPeer(request(change(body)), context)).toEqual(hiddenPeer);
  expect(forge.getSecret).not.toHaveBeenCalled();
});

it("hides bootstrap requests outside the invitation binding or time window", async () => {
  const { request, context, record, now } = peerRequestFixture("accept");
  const peer = record.peer;
  record.peer = { ...peer, cloudId: sourceCloud };
  expect(await onPeer(request(), context)).toEqual(hiddenPeer);
  record.peer = { ...peer, environmentId: sourceCloud };
  expect(await onPeer(request(), context)).toEqual(hiddenPeer);
  record.peer = peer;
  record.invitationExpiresAt = new Date(now).toISOString();
  expect(await onPeer(request(), context)).toEqual(hiddenPeer);
  expect(forge.getSecret).not.toHaveBeenCalled();
});

it.each([
  ["incoming direction", { direction: "incoming" }],
  ["revoked state", { state: "revoked" }],
  ["missing endpoint", { peerEndpoint: undefined }],
  ["unexpected credential generation", { credentialGeneration: 2 }],
] as const)("hides readiness with %s", async (_label, patch) => {
  const { request, context, record } = peerRequestFixture("ready");
  Object.assign(record, patch);
  expect(await onPeer(request(), context)).toEqual(hiddenPeer);
  expect(forge.set).not.toHaveBeenCalled();
});

it("hides unavailable signing material and a failed nonce claim without auditing", async () => {
  const { request, context } = peerRequestFixture("ready");
  forge.getSecret.mockResolvedValueOnce(undefined);
  expect(await onPeer(request(), context)).toEqual(hiddenPeer);
  forge.set.mockRejectedValueOnce(new Error("Nonce already claimed"));
  expect(await onPeer(request(), context)).toEqual(hiddenPeer);
  expect(forge.audit).not.toHaveBeenCalled();
});

it("rejects authenticated readiness while pending or after confirmation without a receipt", async () => {
  const { request, context, record } = peerRequestFixture("ready");
  record.state = "pending";
  expect(await onPeer(request(), context)).toMatchObject(signedPeerRejection);
  record.state = "active";
  record.readiness = "confirmed";
  expect(await onPeer(request(), context)).toMatchObject(signedPeerRejection);
  expect(forge.set).toHaveBeenCalledTimes(2);
  expect(forge.audit).not.toHaveBeenCalled();
});

it("rejects a conflicting readiness receipt, expires it at the boundary, and rechecks active state", async () => {
  const { request, context, receipt, now, lifecycle } =
    peerRequestFixture("ready");
  lifecycle.payload.readied = { ...receipt, digest: digest("different") };
  expect(await onPeer(request(), context)).toMatchObject(signedPeerRejection);
  lifecycle.payload.readied = { ...receipt, committedAt: now - 600_000 };
  expect(await onPeer(request(), context)).toEqual(unavailablePeer);
  lifecycle.payload.readied = receipt;
  forge.readEntity
    .mockResolvedValueOnce(lifecycle)
    .mockResolvedValueOnce(undefined);
  expect(await onPeer(request(), context)).toMatchObject(signedPeerRejection);
  expect(forge.audit).not.toHaveBeenCalled();
});

it("rechecks bootstrap expiry after claiming the nonce and before persisting acceptance", async () => {
  const { request, context, now, commit } = peerRequestFixture("accept");
  forge.set.mockImplementationOnce(async () => {
    vi.setSystemTime(now + 1000);
  });
  expect(await onPeer(request(), context)).toMatchObject(signedPeerRejection);
  expect(forge.audit).not.toHaveBeenCalled();

  vi.setSystemTime(now);
  forge.setSecret.mockImplementationOnce(async () => {
    vi.setSystemTime(now + 1000);
  });
  expect(await onPeer(request(), context)).toEqual(unavailablePeer);
  expect(commit).not.toHaveBeenCalled();
});

it("rejects fresh bootstrap on an active record without a receipt", async () => {
  const { request, context, record } = peerRequestFixture("accept");
  record.state = "active";
  expect(await onPeer(request(), context)).toMatchObject(signedPeerRejection);
  expect(forge.audit).not.toHaveBeenCalled();
});

it.each(["operational", "receipt keys"])(
  "does not commit acceptance on conflicting %s",
  async (conflict) => {
    const { request, context, commit } = peerRequestFixture("accept");
    const writeConflict = new Error("Credential already stored");
    if (conflict === "operational") {
      forge.setSecret.mockRejectedValueOnce(writeConflict);
      forge.getSecret
        .mockResolvedValueOnce(Buffer.alloc(32, 1).toString("base64url"))
        .mockResolvedValueOnce("different");
    } else {
      forge.setSecret
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(writeConflict);
      forge.getSecret
        .mockResolvedValueOnce(Buffer.alloc(32, 1).toString("base64url"))
        .mockResolvedValueOnce({ request: "different", response: "different" });
    }
    const response = await onPeer(request(), context);
    if (conflict === "operational")
      expect(response).toMatchObject(signedPeerRejection);
    else expect(response).toEqual(unavailablePeer);
    expect(commit).not.toHaveBeenCalled();
    expect(forge.deleteSecret).not.toHaveBeenCalled();
    expect(forge.audit).toHaveBeenCalledTimes(1);
  },
);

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
  "deliver",
  "withdraw-published",
  "withdraw-rate-limited",
  "withdraw-uncertain",
  "withdraw-next-target",
  "withdraw-racing",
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
  forge.readEntity.mockImplementation(
    async (key) =>
      localStore().get(`lifecycle:${key}`) ?? localStore().get(key),
  );
  forge.transact.mockImplementation(() => {
    const writes = new Map<string, unknown>();
    const removals = new Set<string>();
    type Options = {
      entityName: string;
      conditions?: {
        filters(): { property: string; condition: string; values: unknown[] }[];
      };
    };
    const storedKey = (key: string, options?: Options) =>
      options?.entityName === "peer-lifecycle" ? `lifecycle:${key}` : key;
    const conditions: Array<[string, NonNullable<Options["conditions"]>]> = [];
    const check = (key: string, options?: Options) => {
      if (options?.conditions)
        conditions.push([storedKey(key, options), options.conditions]);
      return tx;
    };
    const tx = {
      check,
      delete: (key: string) => {
        removals.add(key);
        return tx;
      },
      set: (key: string, value: unknown, options?: Options) => {
        writes.set(storedKey(key, options), value);
        return check(key, options);
      },
      execute: async () => {
        for (const [key, condition] of conditions) {
          const current = localStore().get(key) as
            | Record<string, unknown>
            | undefined;
          for (const filter of condition.filters()) {
            const actual = current?.[filter.property];
            if (
              filter.condition === "NOT_EXISTS"
                ? actual !== undefined
                : actual !== filter.values[0]
            )
              throw Error("Transaction condition failed");
          }
        }
        for (const key of removals) localStore().delete(key);
        for (const [key, value] of writes) localStore().set(key, value);
      },
    };
    return tx;
  });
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
          (lost.startsWith("withdraw-") && operation === "deliver") ||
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
  if (lost === "deliver" || lost.startsWith("withdraw-")) {
    forge.query.mockImplementation(() => ({
      where: () => ({
        limit: () => ({
          getMany: async () => ({
            results: [...localStore()]
              .filter(([key]) => key.startsWith("exchange-registration:"))
              .map(([key, value]) => ({ key, value })),
          }),
        }),
      }),
    }));
    enableRealDelivery();
    const connection = invitation.connectionId;
    localCloud = sourceCloud;
    let summary = "Shared subject";
    vi.stubGlobal("fetch", async (url: string) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/myself"))
        return Response.json({
          accountId: "admin",
          active: true,
          accountType: "atlassian",
        });
      if (path.endsWith("/mypermissions"))
        return Response.json({
          permissions: { ADMINISTER_PROJECTS: { havePermission: true } },
        });
      if (path.endsWith("/field/search"))
        return Response.json({
          startAt: 0,
          total: 0,
          isLast: true,
          values: [],
        });
      if (path.endsWith("/serverInfo"))
        return Response.json({ baseUrl: "https://source.example.com" });
      if (path.endsWith("/search/jql"))
        return Response.json({ isLast: true, issues: [] });
      if (path.includes("/issue/"))
        return Response.json({
          id: "10042",
          key: "DEMO-42",
          fields: {
            summary,
            issuetype: { name: "Epic", hierarchyLevel: 1 },
            updated: "2026-11-15T10:30:00.000Z",
            description: null,
            security: null,
            project: { id: "10000", simplified: false },
            status: null,
            resolution: null,
            priority: null,
            labels: [],
            created: null,
            duedate: null,
          },
        });
      throw Error("Unexpected Jira request");
    });
    expect(
      JSON.parse(
        (
          await rpc("exchange.start", {
            connection,
            profile: "jira-epic",
            issue: "DEMO-42",
          })
        ).body,
      ),
    ).toMatchObject({ error: { code: -32011 } });
    expect(dropped).toBe(true);
    expect(
      JSON.parse(
        (
          await rpc("exchange.status", {
            connection,
            document: transferDocument,
          })
        ).body,
      ).result,
    ).toMatchObject({ loopback: false, delivery: { state: "retrying" } });
    const sends = () =>
      forge.peerFetch.mock.calls
        .map(([, request]) => request as RequestInit)
        .filter(
          (request) => JSON.parse(String(request.body)).operation === "deliver",
        );
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_000);
    try {
      const scheduled = forge.enqueue.mock.calls.find(
        ([event]) => event.body.stage === "delivery",
      )?.[0];
      expect(scheduled).toBeDefined();
      await onRetry(
        {
          queueName: "workdown-retries",
          jobId: "synthetic-job",
          eventId: "synthetic-delivery",
          body: scheduled.body,
        },
        { installContext: `ari:cloud:jira::site/${localCloud}` },
      );
      expect(
        JSON.parse(
          (
            await rpc("exchange.status", {
              connection,
              document: transferDocument,
            })
          ).body,
        ).result,
      ).toMatchObject({
        loopback: false,
        delivery: {
          state: "succeeded",
          lastSuccessfulSequence: 1,
          attempts: 2,
        },
      });
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
    const [first, retry] = sends();
    expect(sends()).toHaveLength(2);
    expect(retry?.body).toBe(first?.body);
    expect(new Headers(retry?.headers).get("workdown-operation-id")).toBe(
      new Headers(first?.headers).get("workdown-operation-id"),
    );
    expect(new Headers(retry?.headers).get("workdown-nonce")).not.toBe(
      new Headers(first?.headers).get("workdown-nonce"),
    );
    expect(
      forge.enqueue.mock.calls.filter(
        ([event]) => event.body.stage === "ingestion",
      ),
    ).toHaveLength(1);
    localCloud = destination.cloudId;
    const read = { connection, document: transferDocument };
    expect(
      JSON.parse((await rpc("document.get", read)).body).result,
    ).toMatchObject({ loopback: false, updateSequenceNumber: 1 });
    summary = "Updated shared subject";
    localCloud = sourceCloud;
    await onJiraChange(
      { eventType: "avi:jira:updated:issue", issue: { id: "10042" } },
      { installContext: `ari:cloud:jira::site/${localCloud}` },
    );
    localCloud = destination.cloudId;
    expect(
      JSON.parse((await rpc("document.get", read)).body).result,
    ).toMatchObject({
      updateSequenceNumber: 2,
      workdown: expect.stringContaining(summary),
    });
    const withdrawing = lost.startsWith("withdraw-");
    const externalId = `workdown:v1:${createHash("sha256")
      .update(JSON.stringify([connection, transferDocument]))
      .digest("hex")}`;
    if (withdrawing) {
      localStore().set(
        `workdown-graph:${localCloud}:development-loopback`,
        "original-connector",
      );
      const accepted = {
        success: true,
        results: {
          accepted: [
            { entityType: "atlassian:document", entityId: { id: externalId } },
          ],
        },
      };
      if (lost === "withdraw-racing") {
        forge.setObjects.mockImplementationOnce(async () => {
          jiraAdmin();
          localCloud = sourceCloud;
          const { result } = JSON.parse(
            (await rpc("connections.revoke", { connectionId: connection }))
              .body,
          );
          expect(result).toMatchObject({
            state: "revoked",
            revocationNotification: "acknowledged",
          });
          expect(result).not.toHaveProperty("withdrawal");
          localCloud = destination.cloudId;
          await onRetry(
            {
              body: { kind: "withdrawal", connectionId: connection },
              queueName: "workdown-retries",
              jobId: "race",
              eventId: "race",
            },
            { installContext: `ari:cloud:jira::site/${localCloud}` },
          );
          return accepted;
        });
      } else
        forge.setObjects.mockResolvedValue(
          lost === "withdraw-uncertain" ? { success: false } : accepted,
        );
      forge.deleteObjects.mockResolvedValue({ success: true });
      if (lost === "withdraw-rate-limited")
        forge.deleteObjects.mockResolvedValueOnce({
          success: false,
          originalError: { status: 429, headers: { "Retry-After": "60" } },
        });
      const ingestion = forge.enqueue.mock.calls
        .map(([job]) => job.body)
        .filter((body) => body.stage === "ingestion")
        .at(-1);
      await onRetry(
        {
          body: ingestion,
          queueName: "workdown-retries",
          jobId: "ingest",
          eventId: "ingest",
        },
        { installContext: `ari:cloud:jira::site/${localCloud}` },
      );
      expect(forge.setObjects).toHaveBeenCalled();
      if (lost === "withdraw-next-target") {
        // Model another previously published connector for this same Workdown.
        const entry = [...localStore()].find(([key]) =>
          key.startsWith("withdrawal-item:"),
        );
        if (!entry) throw new Error("Missing withdrawal inventory item");
        const stored = entry[1] as {
          payload: { graph: Record<string, number> };
        };
        stored.payload.graph["later-connector"] = 0;
        forge.deleteObjects.mockResolvedValueOnce({
          success: false,
          originalError: { status: 403 },
        });
      }
      localStore().set(
        `workdown-graph:${localCloud}:development-loopback`,
        "replacement-connector",
      );
    }
    jiraAdmin();
    expect(
      JSON.parse(
        (await rpc("connections.revoke", { connectionId: connection })).body,
      ).result,
    ).toMatchObject({
      state: "revoked",
      withdrawal:
        lost === "withdraw-racing"
          ? { storage: { state: "succeeded" }, twg: { state: "retrying" } }
          : { storage: { state: "pending" }, twg: { state: "pending" } },
    });
    expect(forge.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        body: { kind: "withdrawal", connectionId: connection },
      }),
    );
    expect(
      JSON.parse((await rpc("document.get", read)).body).error,
    ).toMatchObject({ code: -32010 });
    const cleanup = () =>
      onRetry(
        {
          body: { kind: "withdrawal", connectionId: connection },
          queueName: "workdown-retries",
          jobId: "synthetic-job",
          eventId: "withdrawal",
        },
        { installContext: `ari:cloud:jira::site/${localCloud}` },
      );
    const inspect = async () =>
      JSON.parse(
        (await rpc("connections.revoke", { connectionId: connection })).body,
      ).result.withdrawal;
    if (lost === "withdraw-racing") {
      const { twg } = await inspect();
      vi.spyOn(Date, "now").mockReturnValue(Date.parse(twg.nextAttemptAt));
      try {
        await cleanup();
      } finally {
        vi.mocked(Date.now).mockRestore();
      }
      expect(forge.deleteObjects).toHaveBeenCalledTimes(2);
    } else await cleanup();
    if (withdrawing && lost !== "withdraw-next-target")
      expect(forge.deleteObjects).toHaveBeenCalledWith({
        connectionId: "original-connector",
        objectType: "atlassian:document",
        externalIds: [externalId],
      });
    if (lost === "withdraw-rate-limited") {
      const { storage, twg } = await inspect();
      expect(storage.state).toBe("succeeded");
      expect(twg).toMatchObject({
        state: "retrying",
        lastFailure: "rate-limited",
      });
      expect(forge.enqueue).toHaveBeenLastCalledWith(
        expect.objectContaining({
          body: { kind: "withdrawal", connectionId: connection },
          delayInSeconds: 60,
        }),
      );
      await cleanup();
      expect(forge.deleteObjects).toHaveBeenCalledTimes(1);
      vi.spyOn(Date, "now").mockReturnValue(Date.parse(twg.nextAttemptAt));
      try {
        await cleanup();
      } finally {
        vi.mocked(Date.now).mockRestore();
      }
      expect(forge.deleteObjects).toHaveBeenCalledTimes(2);
    }
    if (lost === "withdraw-next-target") {
      expect(forge.deleteObjects).toHaveBeenNthCalledWith(1, {
        connectionId: "later-connector",
        objectType: "atlassian:document",
        externalIds: [externalId],
      });
      expect((await inspect()).twg).toMatchObject({ state: "pending" });
      await cleanup();
      expect(forge.deleteObjects).toHaveBeenNthCalledWith(2, {
        connectionId: "original-connector",
        objectType: "atlassian:document",
        externalIds: [externalId],
      });
      expect(await inspect()).toMatchObject({
        storage: { state: "succeeded" },
        twg: { state: "failed", lastFailure: "authorization" },
      });
      return;
    }
    if (lost === "withdraw-uncertain") {
      for (let attempt = 1; attempt < 4; attempt++) {
        const { twg } = await inspect();
        expect(twg).toMatchObject({
          state: "retrying",
          lastFailure: "unknown",
        });
        vi.spyOn(Date, "now").mockReturnValue(Date.parse(twg.nextAttemptAt));
        try {
          await cleanup();
        } finally {
          vi.mocked(Date.now).mockRestore();
        }
      }
      expect(forge.deleteObjects).toHaveBeenCalledTimes(4);
    }
    expect(await inspect()).toMatchObject({
      storage: { state: "succeeded" },
      twg:
        lost === "withdraw-uncertain"
          ? { state: "exhausted", lastFailure: "unknown" }
          : { state: withdrawing ? "succeeded" : "not-required" },
    });
    return;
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
        const scheduled = forge.enqueue.mock.calls.filter(
          ([job]) => job.body.kind === "peer-revocation",
        )[i]?.[0];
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
      const [scheduled] =
        forge.enqueue.mock.calls.find(
          ([job]) => job.body.kind === "peer-revocation",
        ) ?? [];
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
