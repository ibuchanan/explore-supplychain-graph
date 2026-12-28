import { readFileSync } from "node:fs";
import { createRpcPeerFake } from "@forge-ahead/rpc/testing";
import { afterEach, beforeEach, expect, vi } from "vitest";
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
import { failure, harness, success } from "../support/installation";

export let transportPeer: ReturnType<typeof createRpcPeerFake>;

export function scriptPeerReply(
  url: string,
  reply: (request: {
    body?: string;
    headers?: Record<string, string[]>;
  }) => ResponseInit & { body: string },
) {
  // Signed fixtures need the actual request before they can script the reply.
  const response = createRpcPeerFake();
  transportPeer.webtrigger(
    url,
    async (request) => {
      response.raw(url, reply(request));
      const result = await response.fetch(url);
      const headers = { "Content-Type": [] as string[] } as Record<
        string,
        string[]
      > & { "Content-Type": string[] };
      result.headers.forEach((value, key) => {
        headers[key === "content-type" ? "Content-Type" : key] = [value];
      });
      return { statusCode: result.status, headers, body: await result.text() };
    },
    undefined,
  );
}

// Re-export after importing: vitest hoists vi.mock above imports, not `export … from`.
export { failure, success };

vi.mock("../../src/adapters/jira/jira-event-adapter", () => ({
  eventPrincipal: (accountId: string) => ({
    accountId,
    authorization: async (path: string) =>
      fetch(`https://api.atlassian.com/rest/api/3/${path}`),
  }),
}));

export const transferDocument = `ari:cloud:jira:11111111-1111-4111-8111-111111111111:issue/10042`;
export const transferWorkdown = () =>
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
  operational: vi.fn(),
  readAudit: vi.fn(),
  setObjects: vi.fn(),
  deleteObjects: vi.fn(),
  setSecret: vi.fn(),
  getSecret: vi.fn(),
  set: vi.fn(),
  get: vi.fn(),
  getUrl: vi.fn(),
  queryUrls: vi.fn(),
  deleteUrl: vi.fn(),
  query: vi.fn(),
  enqueue: vi.fn().mockResolvedValue({ jobId: "synthetic-job" }),
  readEntity: vi.fn(),
  transact: vi.fn(),
  deleteSecret: vi.fn(),
}));

export const sourceCloud = "11111111-1111-4111-8111-111111111111";
const defaultDestinationInstallation = "99999999-9999-4999-8999-999999999999";
export const destination = {
  cloudId: "22222222-2222-4222-8222-222222222222",
  environmentId: "44444444-4444-4444-8444-444444444444",
};
export const endpoint =
  "https://66666666-6666-4666-8666-666666666666.webtrigger.atlassian.app/public/synthetic-source";

export const destinationEndpoint =
  "https://99999999-9999-4999-8999-999999999999.webtrigger.atlassian.app/public/synthetic-destination";

export const peerState: {
  localCloud: string;
  destinationInstallation: string;
  installationCloudOverride?: string;
  environmentType?: "DEVELOPMENT" | "STAGING" | "PRODUCTION";
} = {
  localCloud: sourceCloud,
  destinationInstallation: defaultDestinationInstallation,
};

vi.mock("@forge/api", async (original) => ({
  ...(await original<typeof import("@forge/api")>()),
  getAppContext: () => ({
    appAri: { appId: "55555555-5555-4555-8555-555555555555" },
    environmentAri: {
      environmentId:
        peerState.localCloud === sourceCloud
          ? "33333333-3333-4333-8333-333333333333"
          : destination.environmentId,
    },
    installationAri: {
      installationId:
        peerState.localCloud === sourceCloud
          ? "66666666-6666-4666-8666-666666666666"
          : peerState.destinationInstallation,
    },
    installation: {
      ari: {
        installationId:
          peerState.localCloud === sourceCloud
            ? "66666666-6666-4666-8666-666666666666"
            : peerState.destinationInstallation,
      },
      contexts: [
        {
          cloudId: peerState.installationCloudOverride ?? peerState.localCloud,
        },
      ],
    },
    environmentType: peerState.environmentType ?? "DEVELOPMENT",
  }),
  default: {
    asUser: () => ({
      requestJira: (path: string) => globalThis.fetch(String(path)),
    }),
  },
  assumeTrustedRoute: (path: string) => path,
  webTrigger: {
    getUrl: forge.getUrl,
    queryUrls: forge.queryUrls,
    deleteUrl: forge.deleteUrl,
  },
  get fetch() {
    return transportPeer.fetch;
  },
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
      name === "log-event"
        ? {
            set: (key: string, value: unknown, options: unknown) =>
              (key.startsWith("operational:")
                ? forge.operational
                : forge.audit)(key, value, options),
            get: forge.readAudit,
            query: forge.query,
          }
        : { get: forge.readEntity },
  },
}));

// Storage holds no Connections unless a test seeds or scripts a query.
beforeEach(() => {
  transportPeer = createRpcPeerFake();
  const empty = {
    where: () => empty,
    limit: () => empty,
    cursor: () => empty,
    getMany: async () => ({ results: [] }),
  };
  forge.query.mockReturnValue(empty);
});

afterEach(() => {
  delete peerState.installationCloudOverride;
  delete peerState.environmentType;
  peerState.localCloud = sourceCloud;
  peerState.destinationInstallation = defaultDestinationInstallation;
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

export { onJiraChange, onPeer, onRetry };

export function jiraAdmin(isAdmin = true) {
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

/** The real webtrigger, bound to whichever site is currently local. */
export const webtrigger = () => harness(runSync, peerState.localCloud);

export const rpcResult = (method: string, params: object) =>
  webtrigger().call(method, params as Record<string, unknown>);

/** Read a successful Command response from the current local site. */
// biome-ignore lint/suspicious/noExplicitAny: suites read Command-specific results.
export const rpc = (method: string, params: object): Promise<any> =>
  success(rpcResult(method, params));

export const webhookConnection = "77777777-7777-4777-8777-777777777777";
export const webhookConfiguration = {
  url: "https://api-private.atlassian.com/automation/webhooks/jira/a/00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002",
  webhookSecret: "synthetic-token",
};

export function webhookDestination(overrides: Record<string, unknown> = {}) {
  peerState.localCloud = destination.cloudId;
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
              readiness: "confirmed",
              credentialGeneration: 1,
              invitationExpiresAt: new Date(Date.now() + 60_000).toISOString(),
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

export function peerRequestFixture(phase: "accept" | "ready") {
  const now = Date.parse("2026-01-01T00:00:00.000Z");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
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
    const fields = requestFields(source, peer, metadata, contents, source);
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

export const hiddenPeer = {
  statusCode: 404,
  headers: { "Content-Type": ["text/plain"] },
  body: "Not found",
};
export const unavailablePeer = {
  statusCode: 503,
  headers: { "Content-Type": ["text/plain"] },
  body: "Unavailable",
};
export const signedPeerRejection = {
  statusCode: 409,
  headers: { "Workdown-Signature": [expect.any(String)] },
  body: '{"outcome":"rejected"}',
};

type PeerTransport = {
  beforeSend?: (operation: string) => void;
  requestBody?: (body: string) => string;
  afterReceive?: (operation: string, status: number) => void;
};

// Each scenario gets independent installation stores and can model a network fault.
export async function invitePeer(initialHooks: PeerTransport = {}) {
  forge.enqueue.mockResolvedValue({ jobId: "synthetic-job" });
  const stores = new Map<string, Map<string, unknown>>();
  const localStore = () => {
    let store = stores.get(peerState.localCloud);
    if (!store) {
      store = new Map();
      stores.set(peerState.localCloud, store);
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
    where: (_field: string, condition: { values: [string] }) => ({
      limit: () => ({
        getMany: async () => ({
          results: [...localStore()]
            .filter(([key]) => key.startsWith(condition.values[0]))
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
  forge.getUrl.mockImplementation(async () =>
    peerState.localCloud === sourceCloud ? endpoint : destinationEndpoint,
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
  const routePeers = (hooks = initialHooks) => {
    for (const [url, receiver, expectedSender] of [
      [endpoint, sourceCloud, destination.cloudId],
      [destinationEndpoint, destination.cloudId, sourceCloud],
    ] as const) {
      const context = { installContext: `ari:cloud:jira::site/${receiver}` };
      transportPeer.webtrigger(
        url,
        async (request, context) => {
          const sender = peerState.localCloud;
          expect(sender).toBe(expectedSender);
          if (request.method !== "POST")
            throw new Error("Expected a peer POST");
          const raw = request.body ?? "";
          const operation = JSON.parse(raw).operation;
          hooks.beforeSend?.(operation);
          peerState.localCloud = receiver;
          try {
            const response = await onPeer(
              {
                method: request.method,
                headers: request.headers ?? {},
                path: new URL(url).pathname,
                userPath: "",
                queryParameters: request.queryParameters ?? {},
                body: hooks.requestBody?.(raw) ?? raw,
              },
              context,
            );
            hooks.afterReceive?.(operation, response.statusCode);
            return {
              statusCode: response.statusCode,
              body: response.body ?? "",
              headers: { "Content-Type": [], ...response.headers },
            };
          } finally {
            peerState.localCloud = sender;
          }
        },
        context,
      );
    }
  };
  routePeers();
  jiraAdmin();
  const invitation = await rpc("connections.invite", { destination });
  peerState.localCloud = destination.cloudId;
  const imported = await rpc("connections.import", { invitation });
  const acceptance = { connectionId: invitation.connectionId };
  const accept = () => rpc("connections.accept", acceptance);
  const acceptResult = () => rpcResult("connections.accept", acceptance);
  return { invitation, imported, accept, acceptResult, localStore, routePeers };
}

export { forge };
