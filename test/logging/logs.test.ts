import { getLogContext } from "@forge-ahead/logging";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Principal } from "../../src/adapters/jira/jira";
import type { Commands } from "../../src/rpc/generated/contract";
import {
  admittedInstallation,
  authorization,
  harness,
  success,
} from "../support/installation";

afterEach(() => vi.useRealTimers());

type Stored = {
  key: string;
  value: unknown;
  expireTime?: string;
};
const rows: Stored[] = [];
let nextCursor: string | undefined;
const queryCalls: unknown[] = [];
const secrets = new Map<string, unknown>();
let appContext = {
  environmentType: "DEVELOPMENT",
  installationAri: { installationId: "install-1" },
  environmentAri: { environmentId: "env-1" },
};

vi.mock("@forge/api", async (original) => ({
  ...(await original<typeof import("@forge/api")>()),
  getAppContext: () => appContext,
}));
vi.mock("@forge/events", () => ({
  Queue: class {
    push = vi.fn();
  },
}));
vi.mock("@forge/kvs", async (original) => {
  const actual = await original<typeof import("@forge/kvs")>();
  return {
    ...actual,
    kvs: {
      async getSecret(key: string) {
        return secrets.get(key);
      },
      async setSecret(key: string, value: unknown, options?: unknown) {
        if (
          (options as { keyPolicy?: string } | undefined)?.keyPolicy ===
            "FAIL_IF_EXISTS" &&
          secrets.has(key)
        ) {
          throw new Error("exists");
        }
        secrets.set(key, value);
      },
      entity(name: string) {
        return {
          async set(
            key: string,
            value: unknown,
            options: { ttl: { value: number } },
          ) {
            rows.push({
              key,
              value: structuredClone(value),
              expireTime: new Date(
                Date.now() + options.ttl.value * 86400000,
              ).toISOString(),
            });
          },
          query(options?: unknown) {
            const call: Record<string, unknown> = { name, options };
            queryCalls.push(call);
            const builder = {
              index(indexName: string, indexOptions?: unknown) {
                call["indexName"] = indexName;
                call["indexOptions"] = indexOptions;
                return builder;
              },
              where(condition: unknown) {
                call["where"] = condition;
                return builder;
              },
              sort(sort: unknown) {
                call["sort"] = sort;
                return builder;
              },
              limit(limit: number) {
                call["limit"] = limit;
                return builder;
              },
              cursor(cursor: string) {
                call["cursor"] = cursor;
                return builder;
              },
              async getMany() {
                const bounds = (call["where"] as { values: [string, string] })
                  .values;
                const candidates = rows.filter(
                  (row) =>
                    !row.value ||
                    typeof row.value !== "object" ||
                    !("timeKey" in row.value) ||
                    (String(row.value.timeKey) >= bounds[0] &&
                      String(row.value.timeKey) <= bounds[1]),
                );
                candidates.sort((a, b) =>
                  String(
                    (b.value as { timeKey?: string })?.timeKey,
                  ).localeCompare(
                    String((a.value as { timeKey?: string })?.timeKey),
                  ),
                );
                const cursor = call["cursor"];
                const offset =
                  typeof cursor === "string" && cursor.startsWith("offset:")
                    ? Number(cursor.slice(7))
                    : 0;
                const end = offset + Number(call["limit"]);
                return {
                  results: candidates.slice(offset, end),
                  nextCursor:
                    nextCursor ??
                    (end < candidates.length ? `offset:${end}` : undefined),
                };
              },
            };
            return builder;
          },
        };
      },
    },
  };
});

const adminAuth = authorization;
const nonAdminAuth = "Basic dXNlcjpmYWtl";
const context = (authorization: Principal["authorization"] = adminAuth) => ({
  installation: admittedInstallation,
  principal: { accountId: "admin", authorization },
  callPath: "web" as const,
});
const jsonResponse = (data: unknown) => ({
  ok: true,
  status: 200,
  json: async () => data,
});

const auditEvent = (
  id: string,
  time: string,
  extra: Record<string, unknown> = {},
) => ({
  specversion: "1.0",
  id,
  source: "urn:workdown:audit",
  type: "com.forge-ahead.rpc.authorization",
  time,
  data: {
    installationId: "install-1",
    environment: "env-1",
    correlationId: "corr-1",
    reason: "allowed",
    method: "logs.list",
    accountId: "admin",
  },
  ...extra,
});
const stored = (
  kind: "audit" | "operational",
  event: unknown,
  expireTime = "2099-01-01T00:00:00.000Z",
): Stored => ({
  key: `${kind}:${(event as { id: string }).id}`,
  expireTime,
  value: {
    kind,
    timeKey: `${(event as { time: string }).time}#${(event as { id: string }).id}`,
    eventType: (event as { type: string }).type,
    correlationId:
      (event as { data?: { correlationId?: string } }).data?.correlationId ??
      "",
    expiresAt: new Date(
      Date.parse((event as { time: string }).time) +
        (kind === "audit" ? 90 : 7) * 86400000,
    ).toISOString(),
    event,
  },
});

describe("logs.list reader", () => {
  beforeEach(() => {
    rows.length = 0;
    queryCalls.length = 0;
    secrets.clear();
    nextCursor = undefined;
    appContext = {
      environmentType: "DEVELOPMENT",
      installationAri: { installationId: "install-1" },
      environmentAri: { environmentId: "env-1" },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const auth =
          init?.headers && "Authorization" in init.headers
            ? init.headers["Authorization"]
            : undefined;
        if (url.endsWith("/myself"))
          return jsonResponse({
            accountId: auth === adminAuth ? "admin" : "user",
            active: true,
            accountType: "atlassian",
          });
        if (url.endsWith("/mypermissions?permissions=ADMINISTER"))
          return jsonResponse({
            permissions: { ADMINISTER: { havePermission: auth === adminAuth } },
          });
        throw new Error(url);
      }),
    );
  });

  it("shows a web Command completion under its request's correlation", async () => {
    vi.useFakeTimers();
    const now = new Date("2026-11-22T10:00:00.000Z");
    vi.setSystemTime(now);
    const requestIds: unknown[] = [];
    const stubbed = globalThis.fetch;
    vi.stubGlobal("fetch", (...args: Parameters<typeof fetch>) => {
      requestIds.push(getLogContext()["requestId"]);
      return stubbed(...args);
    });
    const rpc = harness();
    const list = async () =>
      (await success(
        rpc.call("logs.list", { kind: "operational" }),
      )) as Commands["logs.list"]["result"];
    await list();
    const [requestId] = requestIds;
    expect(requestId).toEqual(expect.any(String));
    vi.setSystemTime(now.getTime() + 1000);

    const operational = await list();
    expect(operational.events).toContainEqual(
      expect.objectContaining({
        type: "com.workdown.log.info",
        data: expect.objectContaining({
          event: "workdown.command",
          callPath: "web",
          method: "logs.list",
          outcome: "succeeded",
          statusCode: 200,
          durationMs: expect.any(Number),
          correlationId: expect.any(String),
          invocationId: requestId,
        }),
      }),
    );
  });

  it("round-trips an allowlisted target only for a local Site Admin", async () => {
    const { publishResourceAudit } = await import("../../src/logging/audit");
    const { listLogs } = await import("../../src/logging/logs");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-22T10:00:00.000Z"));
    const target = {
      kind: "retained-document",
      location: "peer-source",
      connectionId: "11111111-1111-4111-8111-111111111111",
      documentId:
        "ari:cloud:jira:22222222-2222-4222-8222-222222222222:issue/42",
    } as const;
    const reader = {
      ...context(),
      principal: { accountId: "reader", authorization: adminAuth },
      callPath: "action" as const,
    };
    await publishResourceAudit(reader, "document.get", target);
    await publishResourceAudit(reader, "document.get", {
      ...target,
      documentId: "https://example.com/PRIVATE-PATH",
    });
    const withBody = { ...target, workdown: "PRIVATE-CONTENT" };
    await publishResourceAudit(reader, "document.get", withBody);
    vi.setSystemTime(new Date("2026-11-22T10:00:01.000Z"));
    const params = {
      kind: "audit",
      type: "com.workdown.resource.resolved",
    } as const;
    const result = await listLogs(params, context());
    expect(result).toMatchObject({
      value: {
        events: [
          {
            type: params.type,
            data: {
              method: "document.get",
              target,
              callPath: "action",
              authenticationMechanism: "forge-session",
              changeSummary: "not-applicable",
              actor: { kind: "human", id: "reader", role: "not-established" },
              networkOrigin: "unavailable",
              installationId: "install-1",
              environment: "env-1",
            },
          },
        ],
      },
    });
    expect(JSON.stringify(rows)).not.toContain("PRIVATE-");
    expect(await listLogs(params, context(nonAdminAuth))).toMatchObject({
      error: "forbidden",
    });
  });

  it("round-trips an acknowledged Connection change for a local Site Admin", async () => {
    const { publishConnectionAudit } = await import("../../src/logging/audit");
    const { listLogs } = await import("../../src/logging/logs");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-22T10:00:00.000Z"));
    await publishConnectionAudit(
      { ...context(), callPath: "resolver" },
      "invitation-created",
      {
        connectionId: "11111111-1111-4111-8111-111111111111",
        direction: "outgoing",
      },
      Date.now(),
    );
    vi.setSystemTime(new Date("2026-11-22T10:00:01.000Z"));
    const params = {
      kind: "audit",
      type: "com.workdown.connection.invitation-created",
    } as const;
    await expect(listLogs(params, context())).resolves.toMatchObject({
      value: {
        events: [
          {
            type: params.type,
            data: {
              authenticationMechanism: "forge-session",
              changeSummary: "pending-invitation-created",
            },
          },
        ],
      },
    });
    await expect(
      listLogs(params, context(nonAdminAuth)),
    ).resolves.toMatchObject({
      error: "forbidden",
    });
  });

  it("derives the verified role and leaves a replayed completion unattributed", async () => {
    const { publishConnectionAudit, replayOrigin } = await import(
      "../../src/logging/audit"
    );
    const { listLogs } = await import("../../src/logging/logs");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-22T10:00:00.000Z"));
    const connection = {
      connectionId: "11111111-1111-4111-8111-111111111111",
      direction: "outgoing",
    } as const;
    await publishConnectionAudit(
      context(),
      "invitation-created",
      connection,
      Date.now(),
    );
    await publishConnectionAudit(
      replayOrigin,
      "completed",
      connection,
      Date.now(),
    );
    vi.setSystemTime(new Date("2026-11-22T10:00:01.000Z"));
    const read = async (
      type:
        | "com.workdown.connection.invitation-created"
        | "com.workdown.connection.completed",
    ) => listLogs({ kind: "audit", type }, context());
    expect(
      await read("com.workdown.connection.invitation-created"),
    ).toMatchObject({
      value: {
        events: [
          {
            data: {
              callPath: "web",
              authenticationMechanism: "jira-basic",
              actor: { kind: "human", id: "admin", role: "site-admin" },
            },
          },
        ],
      },
    });
    const replayed = await read("com.workdown.connection.completed");
    expect(replayed).toMatchObject({
      value: {
        events: [
          {
            data: {
              actor: { kind: "unavailable", role: "unavailable" },
              authenticationMechanism: "unavailable",
              changeSummary: "readiness-confirmed",
            },
          },
        ],
      },
    });
    expect(
      replayed.isOk() && replayed.value.events[0]?.data,
    ).not.toHaveProperty("callPath");
  });

  it.each(["invitation-created", "completed"])(
    "reads a stored %s event only for a local Site Admin",
    async (outcome) => {
      const { listLogs } = await import("../../src/logging/logs");
      const event = auditEvent("lifecycle-1", "2026-11-22T10:00:00.000Z", {
        type: `com.workdown.connection.${outcome}`,
        data: {
          installationId: "install-1",
          environment: "env-1",
          connectionId: "11111111-1111-4111-8111-111111111111",
          direction: "outgoing",
        },
      });
      const row = stored("audit", event);
      rows.push({
        ...row,
        value: { ...(row.value as object), correlationId: "-" },
      });
      const params = {
        kind: "audit",
        type: event.type,
        from: "2026-11-21T00:00:00.000Z",
        to: "2026-11-22T12:00:00.000Z",
      } as Parameters<typeof listLogs>[0];
      expect(await listLogs(params, context())).toMatchObject({
        value: { events: [event] },
      });
      expect(await listLogs(params, context(nonAdminAuth))).toMatchObject({
        error: "forbidden",
      });
      appContext.installationAri.installationId = "other-installation";
      expect(await listLogs(params, context())).toMatchObject({
        value: { events: [] },
      });
    },
  );

  it("authorizes the current human as Jira ADMINISTER and queries one newest-first candidate page", async () => {
    const { listLogs } = await import("../../src/logging/logs");
    rows.push(stored("audit", auditEvent("b", "2026-11-22T10:00:00.000Z")));

    await expect(
      listLogs(
        {
          kind: "audit",
          limit: 5,
          from: "2026-11-21T00:00:00.000Z",
          to: "2026-11-22T12:00:00.000Z",
        },
        context(adminAuth),
      ),
    ).resolves.toMatchObject({
      value: {
        kind: "audit",
        events: [auditEvent("b", "2026-11-22T10:00:00.000Z")],
        order: "newest-first",
      },
    });
    expect(queryCalls).toHaveLength(1);
    expect(queryCalls[0]).toMatchObject({
      name: "log-event",
      indexName: "by-kind-time",
      indexOptions: { partition: ["audit"] },
      sort: "DESC",
      limit: 5,
    });
  });

  it("rejects non-admin callers instead of accepting app authorization", async () => {
    const { listLogs } = await import("../../src/logging/logs");
    await expect(
      listLogs({ kind: "audit" }, context(nonAdminAuth)),
    ).resolves.toEqual({ error: "forbidden" });
    await expect(
      listLogs(
        { kind: "audit" },
        context(async () => jsonResponse({})),
      ),
    ).resolves.toEqual({ error: "forbidden" });
    expect(queryCalls).toHaveLength(0);
  });

  it("accepts a trusted session reader only after fresh human identity and admin checks", async () => {
    const { listLogs } = await import("../../src/logging/logs");
    const reader = vi.fn(async (path: string) =>
      jsonResponse(
        path === "myself"
          ? { accountId: "admin", active: true, accountType: "atlassian" }
          : { permissions: { ADMINISTER: { havePermission: true } } },
      ),
    );
    rows.push(
      stored("audit", auditEvent("session", "2026-11-22T10:00:00.000Z")),
    );
    await expect(
      listLogs({ kind: "audit" }, context(reader)),
    ).resolves.toMatchObject({
      value: { events: [auditEvent("session", "2026-11-22T10:00:00.000Z")] },
    });
    expect(reader.mock.calls.map(([path]) => path)).toEqual([
      "myself",
      "mypermissions?permissions=ADMINISTER",
    ]);
  });

  it("rechecks session authority for continuations and rejects identity mismatch before storage", async () => {
    const { listLogs } = await import("../../src/logging/logs");
    let allowed = true;
    let accountId = "admin";
    const reader = async (path: string) =>
      jsonResponse(
        path === "myself"
          ? { accountId, active: true, accountType: "atlassian" }
          : { permissions: { ADMINISTER: { havePermission: allowed } } },
      );
    nextCursor = "session-page";
    const first = await listLogs({ kind: "audit" }, context(reader));
    if (!first.isOk() || !first.value.nextCursor)
      throw new Error("Missing cursor");
    const calls = queryCalls.length;
    allowed = false;
    await expect(
      listLogs(
        { kind: "audit", cursor: first.value.nextCursor },
        context(reader),
      ),
    ).resolves.toEqual({ error: "forbidden" });
    allowed = true;
    accountId = "other";
    await expect(listLogs({ kind: "audit" }, context(reader))).resolves.toEqual(
      { error: "forbidden" },
    );
    await expect(
      listLogs(
        { kind: "audit" },
        context(async () => {
          throw new Error("private");
        }),
      ),
    ).resolves.toEqual({ error: "logs-unavailable" });
    expect(queryCalls).toHaveLength(calls);
  });

  it("validates retained UTC bounds semantically", async () => {
    const { listLogs } = await import("../../src/logging/logs");
    await expect(
      listLogs(
        { kind: "audit", from: "2026-02-30T00:00:00.000Z" },
        context(adminAuth),
      ),
    ).resolves.toEqual({ error: "invalid-params" });
    await expect(
      listLogs(
        {
          kind: "operational",
          from: "2026-01-01T00:00:00.000Z",
          to: "2026-01-02T00:00:00.000Z",
        },
        context(adminAuth),
      ),
    ).resolves.toEqual({ error: "invalid-params" });
  });

  it("filters and projects only valid unexpired records for the trusted runtime identity", async () => {
    const { listLogs } = await import("../../src/logging/logs");
    rows.push(
      stored("audit", auditEvent("ok", "2026-11-22T10:00:00.000Z")),
      stored(
        "audit",
        auditEvent("extra-precision", "2026-11-22T10:00:00.1234Z"),
      ),
      stored(
        "audit",
        auditEvent("wrong-type", "2026-11-22T09:00:00.000Z", {
          type: "com.workdown.log.info",
        }),
      ),
      stored(
        "audit",
        auditEvent("wrong-install", "2026-11-22T08:00:00.000Z", {
          data: {
            installationId: "other",
            environment: "env-1",
            correlationId: "corr-1",
            reason: "allowed",
          },
        }),
      ),
      stored(
        "audit",
        auditEvent("invalid-payload", "2026-11-22T08:30:00.000Z", {
          data: {
            installationId: "install-1",
            environment: "env-1",
            correlationId: "corr-1",
            reason: "not-in-schema",
          },
        }),
      ),
      stored(
        "audit",
        auditEvent("expired", "2026-11-22T07:00:00.000Z"),
        "2000-01-01T00:00:00.000Z",
      ),
    );
    await expect(
      listLogs(
        {
          kind: "audit",
          type: "com.forge-ahead.rpc.authorization",
          correlationId: "corr-1",
          from: "2026-11-21T00:00:00.000Z",
          to: "2026-11-22T12:00:00.000Z",
        },
        context(adminAuth),
      ),
    ).resolves.toMatchObject({
      value: { events: [auditEvent("ok", "2026-11-22T10:00:00.000Z")] },
    });
  });

  it("returns encrypted installation-bound cursors and rejects changed filters", async () => {
    const { listLogs } = await import("../../src/logging/logs");
    nextCursor = "forge-cursor-1";
    const first = await listLogs(
      {
        kind: "audit",
        limit: 1,
        from: "2026-11-21T00:00:00.000Z",
        to: "2026-11-22T12:00:00.000Z",
      },
      context(adminAuth),
    );
    expect("value" in first && first.value.nextCursor).toEqual(
      expect.any(String),
    );

    const cursor = "value" in first ? (first.value.nextCursor ?? "") : "";
    nextCursor = undefined;
    await expect(
      listLogs(
        {
          kind: "audit",
          limit: 1,
          from: "2026-11-21T00:00:00.000Z",
          to: "2026-11-22T12:00:00.000Z",
          cursor,
        },
        context(adminAuth),
      ),
    ).resolves.toMatchObject({ value: expect.any(Object) });
    expect(queryCalls.at(-1)).toMatchObject({ cursor: "forge-cursor-1" });
    await expect(
      listLogs(
        {
          kind: "audit",
          limit: 2,
          from: "2026-11-21T00:00:00.000Z",
          to: "2026-11-22T12:00:00.000Z",
          cursor,
        },
        context(adminAuth),
      ),
    ).resolves.toEqual({ error: "invalid-params" });
  });

  it("continues default bounds across time without extending the original token lifetime", async () => {
    const { listLogs } = await import("../../src/logging/logs");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-22T12:00:00.000Z"));
    nextCursor = "page-two";
    const first = await listLogs({ kind: "audit" }, context());
    if (!first.isOk() || !first.value.nextCursor) throw Error("Missing cursor");
    vi.setSystemTime(new Date("2026-11-22T12:01:00.000Z"));
    const second = await listLogs(
      { kind: "audit", cursor: first.value.nextCursor },
      context(),
    );
    expect(second.isOk()).toBe(true);
    if (!second.isOk() || !second.value.nextCursor)
      throw Error("Missing continuation");
    vi.setSystemTime(new Date("2026-11-22T12:15:00.001Z"));
    expect(
      await listLogs(
        { kind: "audit", cursor: second.value.nextCursor },
        context(),
      ),
    ).toMatchObject({ error: "invalid-params" });
    vi.useRealTimers();
  });
  it("fails closed with logs-unavailable when authority is indeterminate before touching storage", async () => {
    const { listLogs } = await import("../../src/logging/logs");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        jsonResponse(
          url.endsWith("/myself")
            ? { accountId: "admin", active: true, accountType: "atlassian" }
            : {},
        ),
      ),
    );
    expect(await listLogs({ kind: "audit" }, context())).toMatchObject({
      error: "logs-unavailable",
    });
    expect(queryCalls).toHaveLength(0);
  });
  it("logs one sanitized warning when the read deadline expires", async () => {
    const { listLogs } = await import("../../src/logging/logs");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      let finishRead: (response: Response) => void = () => {};
      const jira = new Promise<Response>((resolve) => {
        finishRead = resolve;
      });
      const result = listLogs(
        { kind: "operational" },
        context(() => jira),
      );
      await vi.advanceTimersByTimeAsync(1000);
      await expect(result).resolves.toEqual({ error: "logs-unavailable" });
      finishRead(Response.json({ private: "never log this" }, { status: 503 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(warn).toHaveBeenCalledTimes(1);
      const record = JSON.parse(String(warn.mock.calls[0]?.[0]));
      expect(record).toMatchObject({
        msg: "workdown.logs.read-failed",
        stage: "authorization",
        reason: "deadline",
      });
      expect(JSON.stringify(record)).not.toContain("never log this");
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });
  it.each(["cursor-open", "cursor-seal"] as const)(
    "reports %s when cursor storage is unavailable",
    async (stage) => {
      const { kvs } = await import("@forge/kvs");
      const { listLogs } = await import("../../src/logging/logs");
      nextCursor = "forge-continuation";
      const params = { kind: "operational" } as const;
      const first = await listLogs(params, context());
      if (!first.isOk() || !first.value.nextCursor)
        throw Error("Missing token");
      const input =
        stage === "cursor-open"
          ? { ...params, cursor: first.value.nextCursor }
          : params;
      const getSecret = vi
        .spyOn(kvs, "getSecret")
        .mockRejectedValue(new Error("unavailable"));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await expect(listLogs(input, context())).resolves.toEqual({
          error: "logs-unavailable",
        });
        expect(warn).toHaveBeenCalledTimes(1);
        expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
          msg: "workdown.logs.read-failed",
          stage,
          reason: "exception",
        });
      } finally {
        warn.mockRestore();
        getSecret.mockRestore();
      }
    },
  );

  it("rejects tampered and foreign continuation tokens without a storage query", async () => {
    const { listLogs } = await import("../../src/logging/logs");
    nextCursor = "private-forge-cursor";
    const first = await listLogs({ kind: "audit" }, context());
    if (!first.isOk() || !first.value.nextCursor) throw Error("Missing token");
    const cursor = first.value.nextCursor;
    expect(cursor).not.toContain("private-forge-cursor");
    const count = queryCalls.length;
    expect(
      await listLogs({ kind: "audit", cursor: `!${cursor}` }, context()),
    ).toMatchObject({ error: "invalid-params" });
    appContext.environmentAri.environmentId = "other-environment";
    expect(await listLogs({ kind: "audit", cursor }, context())).toMatchObject({
      error: "invalid-params",
    });
    expect(queryCalls).toHaveLength(count);
  });

  it("excludes malformed candidates but preserves sparse-page continuation", async () => {
    const { listLogs } = await import("../../src/logging/logs");
    rows.push(
      { key: "bad", value: null },
      stored("audit", auditEvent("outside", "2026-11-21T00:00:00.000Z")),
    );
    nextCursor = "more-candidates";
    expect(
      await listLogs(
        { kind: "audit", from: "2026-11-22T00:00:00.000Z" },
        context(),
      ),
    ).toMatchObject({ value: { events: [], nextCursor: expect.any(String) } });
  });

  it("uses descending equal-millisecond ID ties and inclusive-from exclusive-to boundaries", async () => {
    const { listLogs } = await import("../../src/logging/logs");
    vi.setSystemTime(new Date("2026-11-22T12:00:00.000Z"));
    const time = "2026-11-22T10:00:00.123Z";
    const to = "2026-11-22T11:00:00.456Z";
    const a = auditEvent("a", time);
    const b = auditEvent("b", time);
    const c = auditEvent("c", time);
    rows.push(
      stored("audit", a),
      stored("audit", c),
      stored("audit", b),
      stored("audit", auditEvent("newer", "2026-11-22T11:00:00.455Z")),
      stored("audit", auditEvent("before", "2026-11-22T10:00:00.122Z")),
      stored("audit", auditEvent("to", to)),
    );
    const query = { kind: "audit", from: time, to, limit: 2 } as const;
    const first = await listLogs(query, context());
    if (!first.isOk() || !first.value.nextCursor) throw Error("Missing page");
    expect(first.value.events).toEqual([
      auditEvent("newer", "2026-11-22T11:00:00.455Z"),
      c,
    ]);
    vi.setSystemTime(new Date("2026-11-22T12:01:00.000Z"));
    const second = await listLogs(
      { ...query, cursor: first.value.nextCursor },
      context(),
    );
    if (!second.isOk()) throw Error("Missing continuation page");
    expect(second.value.events).toEqual([b, a]);
    expect(second.value.nextCursor).toBeUndefined();
  });
});
