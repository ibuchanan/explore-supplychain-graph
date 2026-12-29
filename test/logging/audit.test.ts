import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  records: new Map<string, { value: unknown; expireTime: string }>(),
  fail: false,
  pending: undefined as Promise<void> | undefined,
  afterCommit: false,
  readFail: false,
}));
vi.mock("@forge/api", () => ({
  getAppContext: () => ({
    environmentType: "DEVELOPMENT",
    installationAri: { installationId: "installation-1" },
    environmentAri: { environmentId: "environment-1" },
  }),
}));
vi.mock("@forge/kvs", () => ({
  MetadataField: { EXPIRE_TIME: "EXPIRE_TIME" },
  kvs: {
    entity: () => ({
      async set(
        key: string,
        value: unknown,
        options: { keyPolicy: string; ttl: { value: number; unit: string } },
      ) {
        if (state.pending) await state.pending;
        if (state.fail) throw new Error("private storage failure");
        if (options.keyPolicy === "FAIL_IF_EXISTS" && state.records.has(key))
          throw new Error("exists");
        expect(options.ttl).toEqual({ value: 90, unit: "DAYS" });
        state.records.set(key, {
          value: structuredClone(value),
          expireTime: new Date(Date.now() + 90 * 86400000).toISOString(),
        });
        if (state.afterCommit) throw new Error("acknowledgment lost");
      },
      async get(key: string) {
        if (state.readFail) throw new Error("readback unavailable");
        if (state.fail) throw new Error("private read failure");
        return structuredClone(state.records.get(key));
      },
    }),
  },
}));

import { runAsync, runSync } from "../../src/index";
import { audit, auditFor, peerOrigin } from "../../src/logging/audit";
import {
  authorization,
  cloudId,
  failure,
  harness,
  success,
} from "../support/installation";

it("records the web entry point and Forge runtime on an admission audit", async () => {
  vi.stubGlobal("fetch", async () => new Response(null, { status: 401 }));
  await harness().request({
    headers: {
      Authorization: [authorization],
      "Content-Type": ["application/json"],
      "X-Forwarded-For": ["192.0.2.42"],
      "User-Agent": ["PRIVATE-CLIENT-CLAIM"],
      "X-Authentication-Mechanism": ["peer-connection"],
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "rpc.discover" }),
  });
  expect(JSON.stringify([...state.records.values()])).not.toMatch(
    /192\.0\.2\.42|PRIVATE-CLIENT-CLAIM|peer-connection/,
  );

  expect([...state.records.values()]).toContainEqual(
    expect.objectContaining({
      value: expect.objectContaining({
        event: expect.objectContaining({
          type: "com.forge-ahead.rpc.authentication",
          source: "urn:workdown:audit",
          data: expect.objectContaining({
            callPath: "web",
            actor: { kind: "unauthenticated", role: "not-applicable" },
            authenticationMechanism: "unavailable",
            networkOrigin: "unavailable",
            installationId: "installation-1",
            environment: "environment-1",
          }),
        }),
      }),
    }),
  );
});

it("stores only the Jira-established Subject reference for an authorized export", async () => {
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/myself"))
      return Response.json({
        accountId: "verified-human",
        active: true,
        accountType: "atlassian",
      });
    if (url.includes("/mypermissions?"))
      return Response.json({
        permissions: { ADMINISTER: { havePermission: true } },
      });
    if (url.includes("/issue/DEMO-42?"))
      return Response.json({
        id: "10042",
        key: "DEMO-42",
        fields: {
          summary: "PRIVATE-SUMMARY",
          description: {
            type: "doc",
            version: 1,
            content: [
              {
                type: "paragraph",
                content: [{ type: "text", text: "PRIVATE-DESCRIPTION" }],
              },
            ],
          },
          status: null,
          priority: null,
          issuetype: { name: "Bug", hierarchyLevel: 0, subtask: false },
          updated: "2026-11-15T10:30:00.000Z",
          security: null,
          project: { id: "10000", simplified: false },
        },
      });
    if (url.endsWith("/serverInfo"))
      return Response.json({ baseUrl: "https://source.example.com" });
    throw Error(`Unexpected Jira read: ${url}`);
  });

  expect(
    await success(
      harness().call("workdown.export", {
        issue: "DEMO-42",
      }),
    ),
  ).toContain("PRIVATE-SUMMARY");
  const stored = [...state.records.values()];
  expect(stored).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        value: expect.objectContaining({
          event: expect.objectContaining({
            type: "com.workdown.resource.resolved",
            data: expect.objectContaining({
              method: "workdown.export",
              authenticationMechanism: "jira-basic",
              changeSummary: "not-applicable",
              actor: {
                kind: "human",
                id: "verified-human",
                role: "site-admin",
              },
              networkOrigin: "unavailable",
              target: {
                kind: "subject",
                subjectId: `ari:cloud:jira:${cloudId}:issue/10042`,
              },
            }),
          }),
        }),
      }),
    ]),
  );
  expect(stored).toContainEqual(
    expect.objectContaining({
      value: expect.objectContaining({
        event: expect.objectContaining({
          type: "com.forge-ahead.rpc.authorization",
          data: expect.objectContaining({
            method: "workdown.export",
            actor: { kind: "human", id: "verified-human", role: "site-admin" },
            networkOrigin: "unavailable",
          }),
        }),
      }),
    }),
  );
  expect(JSON.stringify(stored)).not.toMatch(
    /PRIVATE-|DEMO-42|source\.example\.com/,
  );
});

it.each(["unauthenticated", "not-admin", "not-visible"])(
  "does not attest an export target when it is %s",
  async (scenario) => {
    const reads: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const path = url.split("/rest/api/3/")[1]?.split("?")[0] ?? "";
      reads.push(path);
      if (path === "myself")
        return scenario === "unauthenticated"
          ? new Response(null, { status: 401 })
          : Response.json({
              accountId: "verified-human",
              active: true,
              accountType: "atlassian",
            });
      if (path === "mypermissions")
        return Response.json({
          permissions: {
            ADMINISTER: { havePermission: scenario !== "not-admin" },
          },
        });
      if (path === "issue/PRIVATE-42")
        return new Response(null, { status: 404 });
      throw Error(`Unexpected Jira read: ${path}`);
    });
    await failure(
      harness().call("workdown.export", {
        issue: "PRIVATE-42",
      }),
    );
    expect(reads).toEqual(
      scenario === "unauthenticated"
        ? ["myself"]
        : scenario === "not-admin"
          ? ["myself", "mypermissions"]
          : ["myself", "mypermissions", "issue/PRIVATE-42"],
    );
    expect(JSON.stringify([...state.records.values()])).not.toMatch(
      /PRIVATE-42|com\.workdown\.resource\.resolved/,
    );
  },
);

it.each([runSync, runAsync])(
  "persists verified authentication through the production webtrigger",
  async (handler) => {
    vi.setSystemTime(new Date("2026-11-22T10:00:00.123Z"));
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(
        url.endsWith("/myself")
          ? {
              accountId: "verified-human",
              active: true,
              accountType: "atlassian",
            }
          : { permissions: { ADMINISTER: { havePermission: true } } },
      ),
    );
    expect(
      await success(harness(handler).call("rpc.discover", {})),
    ).toHaveProperty("openrpc");
    expect(
      [...state.records.values()].map(
        ({ value }) => (value as { event: unknown }).event,
      ),
    ).toEqual([
      expect.objectContaining({
        type: "com.forge-ahead.rpc.authentication",
        time: "2026-11-22T10:00:00.123Z",
        data: expect.objectContaining({
          installationId: "installation-1",
          environment: "environment-1",
          accountId: "verified-human",
          reason: "authenticated",
        }),
      }),
    ]);
  },
);

const event = {
  specversion: "1.0" as const,
  id: "event-1",
  source: "urn:workdown:audit",
  type: "com.forge-ahead.rpc.attempt" as const,
  time: "2026-11-22T10:00:00.000Z",
  data: {
    installationId: "installation-1",
    environment: "environment-1",
    correlationId: "correlation-1",
    reason: "started" as const,
    method: "exchange.start",
    accountId: "verified-human",
  },
};
beforeEach(() => {
  state.records.clear();
  state.fail = false;
  state.pending = undefined;
  state.afterCommit = false;
  state.readFail = false;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("fails closed before a critical handler when durable audit is unavailable or times out", async () => {
  const { createWebtrigger } = await import("@forge-ahead/rpc/webtrigger");
  const { ok } = await import("@forge-ahead/errors");
  const { options } = await import("../../src/rpc");
  const { installation } = await import("../../src/adapters/jira/jira");
  const handler = vi.fn(async () => {
    expect(
      [...state.records.values()].map(
        ({ value }) => (value as { event: typeof event }).event.type,
      ),
    ).toContain("com.forge-ahead.rpc.attempt");
    return ok({});
  });
  // Existing Command, with critical policy confined to this local test catalog.
  const critical = createWebtrigger({
    ...options,
    catalog: {
      ...options.catalog,
      methods: options.catalog.methods.map((method) =>
        method.name === "document.get"
          ? {
              ...method,
              "x-forge-ahead": {
                callPath: ["web"],
                execution: "asApp",
                audit: "critical",
              },
            }
          : method,
      ),
    },
    handlers: { ...options.handlers, "document.get": handler },
    inputValidators: { "document.get": () => true },
    outputValidators: { "document.get": () => true },
    installation,
    authenticate: async () => ({
      kind: "authenticated" as const,
      principal: {
        accountId: "verified-human",
        authorization,
      },
    }),
    context: (installation, principal) => ({
      installation,
      principal,
      callPath: "web" as const,
    }),
    audit,
  });
  const rpc = harness(critical);
  expect(await success(rpc.call("document.get", {}))).toEqual({});
  expect(handler).toHaveBeenCalledOnce();
  expect(
    [...state.records.values()].map(
      ({ value }) => (value as { event: typeof event }).event.type,
    ),
  ).toEqual([
    "com.forge-ahead.rpc.authentication",
    "com.forge-ahead.rpc.authorization",
    "com.forge-ahead.rpc.attempt",
    "com.forge-ahead.rpc.outcome",
  ]);
  handler.mockClear();
  state.fail = true;
  expect(await failure(rpc.call("document.get", {}))).toMatchObject({
    kind: "rpc",
    code: -32603,
  });
  expect(handler).not.toHaveBeenCalled();
  state.fail = false;
  vi.useFakeTimers();
  state.pending = new Promise(() => {});
  const stalled = failure(rpc.call("document.get", {}));
  await vi.runAllTimersAsync();
  expect(await stalled).toMatchObject({ kind: "rpc", code: -32603 });
  expect(handler).not.toHaveBeenCalled();
});

it("keeps standard methods available when the store is unavailable", async () => {
  state.fail = true;
  vi.stubGlobal("fetch", async (url: string) =>
    Response.json(
      url.endsWith("/myself")
        ? {
            accountId: "verified-human",
            active: true,
            accountType: "atlassian",
          }
        : { permissions: { ADMINISTER: { havePermission: true } } },
    ),
  );
  expect(await success(harness().call("rpc.discover", {}))).toHaveProperty(
    "openrpc",
  );
  await expect(audit.publish(event)).rejects.toThrow();
});

it.each([
  { data: { ...event.data, reason: "private exception" } },
  { data: { ...event.data, method: "private-request-method" } },
  { data: { ...event.data, installationId: "wrong-installation" } },
  { data: { ...event.data, environment: "wrong-environment" } },
  { id: "../invalid-key" },
])(
  "rejects non-allowlisted or misattributed event fields (%j)",
  async (changes) => {
    await expect(
      audit.publish({ ...event, ...changes } as typeof event),
    ).rejects.toThrow();
    expect(state.records.size).toBe(0);
  },
);

it.each(["docs.read", "bugSharing.get", "bugSharing.set"])(
  "persists the reviewed native Command %s",
  async (method) => {
    const record = { ...event, data: { ...event.data, method } };
    await expect(audit.publish(record)).resolves.toBeUndefined();
    expect(state.records.get("audit:event-1")?.value).toMatchObject({
      event: {
        ...record,
        data: {
          ...record.data,
          target: {
            kind: method === "docs.read" ? "not-applicable" : "unresolved",
          },
        },
      },
    });
  },
);

it("supplies runtime installation/environment identity and only verified human IDs", () => {
  expect(
    audit.identity({ cloudId: "untrusted-site", apiBase: "unused" }),
  ).toEqual({ installationId: "installation-1", environment: "environment-1" });
  expect(audit.accountId?.({ accountId: "verified-human" })).toBe(
    "verified-human",
  );
  expect(
    auditFor(peerOrigin("connection-1")).accountId?.({
      accountId: "connection-principal",
    }),
  ).toBe("");
});

it("confirms a committed write after lost acknowledgment but refuses unavailable readback", async () => {
  state.afterCommit = true;
  await expect(audit.publish(event)).resolves.toBeUndefined();
  state.readFail = true;
  await expect(audit.publish({ ...event, id: "event-2" })).rejects.toThrow();
  expect(state.records.has("audit:event-2")).toBe(true);
});

it("stores bounded rejection reasons without a fabricated human or unknown method", async () => {
  const missing = await harness().request({
    headers: { "Content-Type": ["application/json"] },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "rpc.discover" }),
  });
  expect(missing.statusCode).toBe(401);
  expect(
    [...state.records.values()].map(
      ({ value }) => (value as { event: unknown }).event,
    ),
  ).toEqual([
    expect.objectContaining({
      data: expect.objectContaining({ reason: "invalid-credentials" }),
    }),
  ]);
  expect(JSON.stringify([...state.records.values()])).not.toContain(
    "accountId",
  );
  state.records.clear();
  vi.stubGlobal("fetch", async (url: string) =>
    Response.json(
      url.endsWith("/myself")
        ? {
            accountId: "verified-human",
            active: true,
            accountType: "atlassian",
          }
        : { permissions: { ADMINISTER: { havePermission: true } } },
    ),
  );
  expect(
    await failure(harness().call("private-unknown-method", {})),
  ).toMatchObject({ kind: "rpc", code: -32601 });
  expect(state.records.size).toBe(2);
  expect(JSON.stringify([...state.records.values()])).not.toContain(
    "private-unknown-method",
  );
});

it("audits a non-admin request for an admin-only Command as an authorization denial", async () => {
  vi.stubGlobal("fetch", async (url: string) =>
    Response.json(
      url.endsWith("/myself")
        ? {
            accountId: "verified-human",
            active: true,
            accountType: "atlassian",
          }
        : { permissions: { ADMINISTER: { havePermission: false } } },
    ),
  );
  expect(await failure(harness().call("webhooks.get", {}))).toMatchObject({
    kind: "rpc",
    code: -32001,
  });
  expect(
    [...state.records.values()].map(
      ({ value }) =>
        (value as { event: { type: string; data: unknown } }).event,
    ),
  ).toEqual([
    expect.objectContaining({
      type: "com.forge-ahead.rpc.authentication",
      data: expect.objectContaining({ reason: "authenticated" }),
    }),
    expect.objectContaining({
      type: "com.forge-ahead.rpc.authorization",
      data: expect.objectContaining({
        reason: "denied",
        method: "webhooks.get",
        accountId: "verified-human",
        actor: { kind: "human", id: "verified-human", role: "not-established" },
      }),
    }),
  ]);
});

it.each([
  "2026-11-22T10:00:00Z",
  "2026-11-22T11:00:00.123+01:00",
  "2026-02-30T10:00:00.123Z",
  "2026-11-22T10:00:00.124Z",
])(
  "rejects invalid or future occurrence time %s without rewriting it",
  async (time) => {
    vi.setSystemTime(new Date("2026-11-22T10:00:00.123Z"));
    await expect(audit.publish({ ...event, time })).rejects.toThrow();
    expect(state.records.size).toBe(0);
  },
);

it("acknowledges only after storing an allowlisted event with 90-day expiry", async () => {
  let release!: () => void;
  state.pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let acknowledged = false;
  const publishing = audit
    .publish({
      ...event,
      secret: "private",
      data: { ...event.data, authorization: "private" },
    } as typeof event)
    .then(() => {
      acknowledged = true;
    });
  await Promise.resolve();
  expect(acknowledged).toBe(false);
  expect(state.records.size).toBe(0);
  release();
  await publishing;
  expect(acknowledged).toBe(true);
  expect(state.records.get("audit:event-1")?.value).toMatchObject({ event });
});
