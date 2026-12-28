import { err, ok } from "@forge-ahead/errors";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  records: new Map<string, unknown>(),
  logRows: new Map<string, { expiresAt: string }>(),
  logStorageUnavailable: false,
  rejectPublicationWrite: false,
  rejectSourceWrite: false,
  elapsed: 0,
  lookupElapsed: 0,
  lookupUnavailable: false,
  requests: 0,
  ingestions: 0,
  failNextIngestion: false,
  subjectStatus: 200,
  summary: "Shared subject",
  registrationPresent: true,
  sharingAllowed: true,
  connection: "development-loopback",
  revoked: false,
  enqueue:
    vi.fn<
      (event: {
        body: AsyncEvent["body"];
        delayInSeconds: number;
      }) => Promise<{ jobId: string }>
    >(),
  signals: [] as AbortSignal[],
}));
vi.mock("@forge/api", () => ({
  getAppContext: () => ({
    environmentType: "DEVELOPMENT",
    installationAri: { installationId: "test-installation" },
    environmentAri: { environmentId: "test-environment" },
  }),
  assumeTrustedRoute: (path: string) => path,
  default: {
    asUser: () => ({
      requestJira: (path: string, init: RequestInit) => {
        state.signals.push(init.signal as AbortSignal);
        return fetch(
          `https://api.atlassian.com/rest/api/3${path.replace("/rest/api/3", "")}`,
          init,
        );
      },
    }),
  },
}));
vi.mock("@forge/events", async (original) => ({
  ...(await original<typeof import("@forge/events")>()),
  Queue: class {
    push = state.enqueue;
  },
}));
vi.mock("@forge/kvs", async (original) => {
  const actual = await original<typeof import("@forge/kvs")>();
  return {
    ...actual,
    kvs: Object.assign(Object.create(actual.kvs), {
      entity(name: string) {
        if (name !== "log-event") throw Error("Unexpected entity");
        const query = {
          index: () => query,
          where: () => query,
          sort: () => query,
          limit: () => query,
          getMany: async () => ({
            results: [...state.logRows].reverse().map(([key, value]) => ({
              key,
              value,
              expireTime: value.expiresAt,
            })),
          }),
        };
        return {
          set: async (key: string, value: { expiresAt: string }) => {
            if (state.logStorageUnavailable) throw Error("storage offline");
            state.logRows.set(key, structuredClone(value));
          },
          query: () => query,
        };
      },
    }),
  };
});
vi.mock("../../../src/exchange/exchange-storage", () => ({
  exchangeStore: {
    read: async (key: string) => structuredClone(state.records.get(key)),
    readProgress: async (key: string) => {
      const current = state.records.get(key) as
        | Record<string, unknown>
        | undefined;
      if (!current) return undefined;
      const { workdown: _workdown, ...progress } = current;
      return structuredClone(progress);
    },
    compareAndSet: async (
      key: string,
      previous: number,
      value: { updateSequenceNumber: number; publishedSequence?: number },
    ) => {
      if (
        state.rejectSourceWrite ||
        (state.rejectPublicationWrite && value.publishedSequence)
      )
        throw Error("private storage diagnostic");
      const current = state.records.get(key) as
        | { updateSequenceNumber: number }
        | undefined;
      if ((current?.updateSequenceNumber ?? 0) !== previous) return false;
      state.records.set(
        key,
        structuredClone(
          previous === value.updateSequenceNumber
            ? { ...current, ...value }
            : value,
        ),
      );
      return true;
    },
  },
}));
vi.mock("../../../src/exchange/exchange-registry", () => ({
  rememberExchange: async () => {},
  findRegistration: async (
    cloudId: string,
    connection: string,
    document: string,
  ) => {
    vi.advanceTimersByTime(state.lookupElapsed);
    if (state.registrationPresent)
      return { cloudId, connection, document, accountId: "admin" };
    return undefined;
  },
  registrationsForSubject: async (cloudId: string) => {
    vi.advanceTimersByTime(state.lookupElapsed);
    if (state.lookupUnavailable) throw Error("private lookup failure");
    if (!state.registrationPresent) return [];
    return [
      {
        cloudId,
        connection: state.connection,
        document: `ari:cloud:jira:${cloudId}:issue/10042`,
        accountId: "admin",
      },
    ];
  },
}));
vi.mock(
  "../../../src/peer-connection/connection-storage",
  async (original) => ({
    ...(await original<
      typeof import("../../../src/peer-connection/connection-storage")
    >()),
    readLifecycle: async (connectionId: string) => ({
      revision: "test-revision",
      payload: {
        record: {
          connectionId,
          state: state.revoked ? "revoked" : "active",
          direction: "outgoing",
          readiness: "confirmed",
          credentialGeneration: 1,
          invitationExpiresAt: "2026-12-24T00:00:00.000Z",
        },
      },
    }),
  }),
);
vi.mock("../../../src/adapters/twg/graph", () => ({
  ingestWorkdown: async () => {
    state.ingestions++;
    if (state.failNextIngestion) {
      state.failNextIngestion = false;
      return err({ kind: "rate-limited", retryAfter: "5" });
    }
    return ok(undefined);
  },
  dispatchPublication: async () => ok("disabled"),
}));

import type { AsyncEvent } from "@forge/events";
import { onJiraChange } from "../../../src/adapters/jira/jira-trigger";
import { handler as logsHandler } from "../../../src/logging/log-resolver";
import { onRetry } from "../../../src/retry-trigger";
import { outputValidators } from "../../../src/rpc/generated/validators.js";
import {
  cloudId,
  failure,
  forgeContext,
  harness,
  success,
} from "../../support/installation";

const context = forgeContext();
const document = `ari:cloud:jira:${cloudId}:issue/10042`;
const params = {
  connection: "development-loopback",
  profile: "jira-epic",
  issue: "10042",
};
const jiraRoutes: [suffix: string, respond: () => Response][] = [
  [
    "/myself",
    () =>
      Response.json({
        accountId: "admin",
        active: true,
        accountType: "atlassian",
      }),
  ],
  [
    "/mypermissions",
    () =>
      Response.json({
        permissions: {
          ADMINISTER: { havePermission: true },
          ADMINISTER_PROJECTS: { havePermission: state.sharingAllowed },
        },
      }),
  ],
  [
    "/field/search",
    () => Response.json({ startAt: 0, total: 0, isLast: true, values: [] }),
  ],
  [
    "/serverInfo",
    () => Response.json({ baseUrl: "https://source.example.com" }),
  ],
  ["/search/jql", () => Response.json({ isLast: true, issues: [] })],
];
function subjectResponse() {
  if (state.subjectStatus !== 200)
    return new Response(null, {
      status: state.subjectStatus,
      headers: state.subjectStatus === 429 ? { "Retry-After": "901" } : {},
    });
  return Response.json({
    id: "10042",
    key: "DEMO-42",
    fields: {
      summary: state.summary,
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
}
const webtrigger = harness();
const rpc = (method: string, input: Record<string, unknown> = params) =>
  success(webtrigger.call(method, input));
beforeEach(() => {
  vi.useFakeTimers();
  state.records.clear();
  state.logRows.clear();
  state.logStorageUnavailable = false;
  state.elapsed = 0;
  state.lookupElapsed = 0;
  state.lookupUnavailable = false;
  state.requests = 0;
  state.ingestions = 0;
  state.failNextIngestion = false;
  state.rejectPublicationWrite = false;
  state.subjectStatus = 200;
  state.summary = "Shared subject";
  state.registrationPresent = true;
  state.sharingAllowed = true;
  state.connection = "development-loopback";
  state.revoked = false;
  state.enqueue.mockReset().mockResolvedValue({ jobId: "synthetic-job" });
  state.signals = [];
  vi.stubGlobal("fetch", async (url: string) => {
    state.requests++;
    const path = new URL(url).pathname;
    vi.advanceTimersByTime(state.elapsed);
    const route = jiraRoutes.find(([suffix]) => path.endsWith(suffix));
    if (route) return route[1]();
    if (path.includes("/issue/")) return subjectResponse();
    throw new Error("Unexpected request");
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("returns HTTP 503 after a stalled authentication request reaches 10 seconds", async () => {
  let signal: AbortSignal | undefined;
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
    signal = init.signal ?? undefined;
    return new Promise<Response>(() => {});
  });
  const response = webtrigger.request({
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "rpc.discover" }),
  });
  await vi.advanceTimersByTimeAsync(10_000);
  expect((await response).statusCode).toBe(503);
  expect(signal?.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("does not issue Jira reads after retry registration lookup consumes 35 seconds", async () => {
  state.lookupElapsed = 35_000;
  await onRetry(
    {
      body: {
        connection: params.connection,
        document,
        stage: "delivery",
        sequence: 1,
      },
    } as unknown as AsyncEvent,
    context,
  );
  expect(state.requests).toBe(0);
});

it("preserves source and destination state when an authenticated refresh exhausts its deadline", async () => {
  expect(await rpc("exchange.start")).toHaveProperty("updateSequenceNumber", 1);
  const read = { connection: params.connection, document };
  const previous = await Promise.all([
    rpc("document.get", read),
    rpc("publication.status", read),
    rpc("exchange.status", read),
  ]);
  state.elapsed = 7_000;
  expect(
    await failure(webtrigger.call("exchange.start", params)),
  ).toMatchObject({
    kind: "rpc",
    code: -32004,
  });
  state.elapsed = 0;
  expect(
    await Promise.all([
      rpc("document.get", read),
      rpc("publication.status", read),
      rpc("exchange.status", read),
    ]),
  ).toEqual(previous);
  expect(state.ingestions).toBe(1);
});

it("delivers an Exchange retry from the RPC queue to the Forge consumer", async () => {
  state.failNextIngestion = true;
  const read = { connection: params.connection, document };
  expect(await rpc("exchange.start")).toHaveProperty("updateSequenceNumber", 1);
  expect(await rpc("publication.status", read)).toMatchObject({
    ingestion: { state: "retrying", attempts: 1 },
  });
  expect(state.enqueue).toHaveBeenCalledOnce();
  const queued = state.enqueue.mock.calls[0]?.[0];
  if (!queued) throw new Error("Expected a queued Exchange retry");

  await vi.advanceTimersByTimeAsync(queued.delayInSeconds * 1_000);
  await onRetry(
    {
      body: queued.body,
      queueName: "workdown-retries",
      jobId: "synthetic-job",
      eventId: "synthetic-event",
    },
    context,
  );

  expect(await rpc("publication.status", read)).toMatchObject({
    ingestion: {
      state: "succeeded",
      attempts: 2,
      lastSuccessfulSequence: 1,
    },
  });
  expect(state.ingestions).toBe(2);
  expect(state.enqueue).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(1);
  const { page } = await operationalLogs();
  const queuedLog = page.events
    .map(({ data }) => data)
    .find(
      (data) =>
        "event" in data &&
        data.event === "workdown.background" &&
        data.stage === "ingestion" &&
        data.outcome === "queued",
    );
  expect(queuedLog).toMatchObject({
    correlationId: expect.any(String),
    invocationId: expect.any(String),
  });
  if (!queuedLog || !("correlationId" in queuedLog))
    throw Error("Missing handoff");
  const trace = await operationalLogs(queuedLog.correlationId);
  const completed = trace.page.events
    .map(({ data }) => data)
    .find(
      (data) =>
        "event" in data &&
        data.event === "workdown.background" &&
        data.stage === "ingestion" &&
        data.outcome === "succeeded",
    );
  expect(completed).toMatchObject({
    correlationId: queuedLog.correlationId,
    attempt: 2,
    invocationId: expect.any(String),
  });
  expect(completed).not.toMatchObject({
    invocationId:
      "invocationId" in queuedLog ? queuedLog.invocationId : undefined,
  });
});

it.each(["authorization", "exhausted"] as const)(
  "shows when an exchange retry stops: %s",
  async (stop) => {
    state.failNextIngestion = true;
    await rpc("exchange.start");
    const queued = state.enqueue.mock.calls[0]?.[0];
    if (!queued) throw Error("Missing initial retry");
    const event = {
      queueName: "workdown-retries",
      jobId: "job",
      eventId: "event",
      body: queued.body,
    };
    await vi.advanceTimersByTimeAsync(queued.delayInSeconds * 1_000);
    state.sharingAllowed = stop !== "authorization";
    state.failNextIngestion = true;
    await onRetry(
      stop === "exhausted"
        ? ({ ...event, retryContext: { retryCount: 3 } } as AsyncEvent)
        : event,
      context,
    );
    vi.advanceTimersByTime(1);
    const handoffId = queued.body["handoffId"];
    if (typeof handoffId !== "string") throw Error("Missing handoff ID");
    const { page } = await operationalLogs(handoffId);
    expect(page.events.map(({ data }) => data)).toContainEqual(
      expect.objectContaining(
        stop === "authorization"
          ? {
              stage: "ingestion",
              outcome: "failed",
              reason: "authorization",
            }
          : {
              stage: "ingestion",
              outcome: "exhausted",
              reason: "rate-limited",
              attempt: 4,
            },
      ),
    );
    expect(state.ingestions).toBe(stop === "authorization" ? 1 : 2);
  },
);

it("reads back remote acknowledgement without a confirmed publication write", async () => {
  state.rejectPublicationWrite = true;
  await rpc("exchange.start");
  vi.advanceTimersByTime(1);
  const { page } = await operationalLogs();
  const details = page.events.map(({ data }) => data);
  expect(details).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        stage: "ingestion",
        outcome: "acknowledged",
        attempt: 1,
      }),
      expect.objectContaining({
        stage: "ingestion",
        outcome: "storage-failed",
        attempt: 1,
      }),
    ]),
  );
  expect(details).not.toContainEqual(
    expect.objectContaining({ stage: "ingestion", outcome: "succeeded" }),
  );
  expect(JSON.stringify(details)).not.toContain("private storage diagnostic");
});

it("uses the 15-second product-event deadline and preserves the last Publication", async () => {
  expect(await rpc("exchange.start")).toHaveProperty("updateSequenceNumber", 1);
  const read = { connection: params.connection, document };
  const previousDocument = await rpc("document.get", read);
  const previousPublication = await rpc("publication.status", read);
  expect(state.ingestions).toBe(1);
  state.elapsed = 5_000;
  state.requests = 0;
  await onJiraChange(
    { eventType: "avi:jira:updated:issue", issue: { id: "10042" } },
    context,
  );
  expect(state.requests).toBe(3); // permission, Subject, catalog; no server or children.
  expect(state.signals.length).toBe(3);
  expect(state.signals.every((signal) => signal instanceof AbortSignal)).toBe(
    true,
  );
  expect(state.ingestions).toBe(1);
  state.elapsed = 0;
  expect(await rpc("document.get", read)).toEqual(previousDocument);
  expect(await rpc("publication.status", read)).toEqual(previousPublication);
});

const changeEvent = {
  eventType: "avi:jira:updated:issue",
  issue: { id: "10042" },
};

function queuedRefresh(): AsyncEvent {
  const queued = state.enqueue.mock.calls[0]?.[0];
  if (!queued) throw new Error("Expected a queued Jira refresh");
  return {
    body: queued.body,
    queueName: "workdown-retries",
    jobId: "job",
    eventId: "event",
  };
}

async function operationalLogs(correlationId?: string) {
  const response = await logsHandler(
    {
      call: {
        functionKey: "logs.list",
        payload: {
          kind: "operational",
          ...(correlationId && { correlationId }),
        },
      },
      context: { ...context, accountId: "admin", cloudId },
    },
    { ...context, principal: { accountId: "admin" } },
  );
  const page = (response as { page?: unknown }).page;
  if (!outputValidators["logs.list"](page))
    throw Error(
      `Expected an Operational log page: ${JSON.stringify(response)}`,
    );
  return { ...(response as object), page };
}

function enqueueCorrelation(logs: Awaited<ReturnType<typeof operationalLogs>>) {
  const data = logs.page.events.find(
    ({ data }) =>
      "event" in data &&
      data.event === "workdown.jira-refresh" &&
      data.outcome === "queued",
  )?.data;
  if (!data || !("correlationId" in data) || !data.correlationId)
    throw Error("Expected a correlated enqueue in the Operational log page");
  return data.correlationId;
}

it("distinguishes a durable retry decision from a rejected enqueue", async () => {
  await rpc("exchange.start");
  state.summary = "Updated subject";
  state.failNextIngestion = true;
  state.enqueue.mockRejectedValueOnce(Error("private queue error"));
  await onJiraChange(
    { eventType: "avi:jira:updated:issue", issue: { id: "10042" } },
    context,
  );

  vi.advanceTimersByTime(1);
  const { page } = await operationalLogs();
  const details = page.events.map(({ data }) => data);
  expect(details).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        event: "workdown.background",
        stage: "ingestion",
        outcome: "retrying",
        reason: "rate-limited",
        attempt: 1,
      }),
      expect.objectContaining({
        event: "workdown.background",
        stage: "ingestion",
        outcome: "enqueue-unconfirmed",
      }),
    ]),
  );
  expect(JSON.stringify(details)).not.toMatch(
    /private queue error|10042|Updated subject/,
  );
});

it("lets a Site Admin follow an acknowledged refresh enqueue to its completion", async () => {
  state.subjectStatus = 503;
  await onJiraChange(changeEvent, context);
  vi.advanceTimersByTime(1);
  const enqueued = await operationalLogs();
  expect(enqueued).toMatchObject({
    ok: true,
    page: {
      events: expect.arrayContaining([
        expect.objectContaining({
          data: expect.objectContaining({
            event: "workdown.jira-refresh",
            outcome: "queued",
            correlationId: expect.any(String),
          }),
        }),
      ]),
    },
  });
  const correlationId = enqueueCorrelation(enqueued);
  state.subjectStatus = 200;
  await onRetry(queuedRefresh(), context);
  vi.advanceTimersByTime(1);
  const trace = await operationalLogs(correlationId);
  expect(trace).toMatchObject({
    ok: true,
    page: {
      events: [
        {
          data: {
            event: "workdown.jira-refresh",
            outcome: "completed",
            correlationId,
          },
        },
        {
          data: {
            event: "workdown.jira-refresh",
            outcome: "queued",
            correlationId,
          },
        },
      ],
    },
  });
  expect(JSON.stringify(trace)).not.toMatch(/"10042"|DEMO-42|Shared subject/);
});

it("reports an unconfirmed enqueue without exposing the queue error", async () => {
  state.subjectStatus = 503;
  state.enqueue.mockRejectedValueOnce(Error("private queue error"));
  await onJiraChange(changeEvent, context);
  vi.advanceTimersByTime(1);
  const trace = await operationalLogs();
  expect(trace).toMatchObject({
    ok: true,
    page: {
      events: expect.arrayContaining([
        expect.objectContaining({
          data: expect.objectContaining({
            event: "workdown.jira-refresh",
            outcome: "enqueue-unconfirmed",
            correlationId: expect.any(String),
          }),
        }),
      ]),
    },
  });
  expect(JSON.stringify(trace)).not.toContain("private queue error");
});

it("ties a retry request and an exhausted refresh to the same enqueue", async () => {
  state.subjectStatus = 503;
  await onJiraChange(changeEvent, context);
  vi.advanceTimersByTime(1);
  const enqueued = await operationalLogs();
  const correlationId = enqueueCorrelation(enqueued);
  const event = queuedRefresh();
  const attempt = (retryCount: number) =>
    onRetry(
      {
        ...event,
        retryContext: {
          retryCount,
          retryReason: "FUNCTION_RETRY_REQUEST",
          retryData: {},
        },
      },
      context,
    );
  expect(await attempt(0)).toMatchObject({ _retry: true });
  vi.advanceTimersByTime(1);
  expect(await attempt(2)).toBeUndefined();
  vi.advanceTimersByTime(1);
  expect(await operationalLogs(correlationId)).toMatchObject({
    ok: true,
    page: {
      events: [
        { data: { outcome: "failed", reason: "exhausted", attempt: 3 } },
        { data: { outcome: "retry-requested", attempt: 1 } },
        { data: { outcome: "queued" } },
      ],
    },
  });
});

it("shows that queued recovery skipped a registration that was removed", async () => {
  state.subjectStatus = 503;
  await onJiraChange(changeEvent, context);
  vi.advanceTimersByTime(1);
  const enqueued = await operationalLogs();
  const correlationId = enqueueCorrelation(enqueued);
  state.registrationPresent = false;
  await onRetry(queuedRefresh(), context);
  vi.advanceTimersByTime(1);
  expect(await operationalLogs(correlationId)).toMatchObject({
    ok: true,
    page: {
      events: [
        { data: { outcome: "skipped", reason: "no-registration", attempt: 1 } },
        { data: { outcome: "queued" } },
      ],
    },
  });
});

it("traces Subject lookup recovery when the job has no specific registration", async () => {
  state.lookupUnavailable = true;
  await onJiraChange(changeEvent, context);
  vi.advanceTimersByTime(1);
  const enqueued = await operationalLogs();
  const correlationId = enqueueCorrelation(enqueued);
  const event = queuedRefresh();
  expect(await onRetry(event, context)).toMatchObject({
    _retry: true,
    retryOptions: { retryReason: "FUNCTION_RETRY_REQUEST" },
  });
  vi.advanceTimersByTime(1);
  state.lookupUnavailable = false;
  expect(
    await onRetry(
      {
        ...event,
        retryContext: {
          retryCount: 1,
          retryReason: "FUNCTION_RETRY_REQUEST",
          retryData: {},
        },
      },
      context,
    ),
  ).toBeUndefined();
  vi.advanceTimersByTime(1);
  expect(state.enqueue).toHaveBeenCalledOnce();
  expect(await operationalLogs(correlationId)).toMatchObject({
    ok: true,
    page: {
      events: [
        { data: { outcome: "completed", attempt: 2 } },
        { data: { outcome: "retry-requested", attempt: 1 } },
        { data: { outcome: "queued" } },
      ],
    },
  });
});

it("runs a refresh job without tracing its untrusted correlation ID", async () => {
  await onRetry(
    {
      body: {
        kind: "jira-refresh",
        issue: params.issue,
        connection: params.connection,
        correlationId: "private-untrusted-value",
      },
      queueName: "workdown-retries",
      jobId: "job",
      eventId: "event",
    },
    context,
  );
  expect(state.ingestions).toBe(1);
  vi.advanceTimersByTime(1);
  const logs = await operationalLogs();
  expect(logs).toMatchObject({ ok: true });
  expect(
    logs.page.events.map(({ data }) =>
      "event" in data ? data.event : undefined,
    ),
  ).not.toContain("workdown.jira-refresh");
});

it("recovers queued work when Operational storage is unavailable", async () => {
  state.logStorageUnavailable = true;
  state.subjectStatus = 503;
  await onJiraChange(changeEvent, context);
  state.subjectStatus = 200;
  await onRetry(queuedRefresh(), context);
  expect(state.ingestions).toBe(1);
  vi.advanceTimersByTime(1);
  expect(await operationalLogs()).toMatchObject({
    ok: true,
    page: { events: [] },
  });
});

it("publishes a changed Subject after the queued recovery of a temporary Jira read failure", async () => {
  expect(await rpc("exchange.start")).toHaveProperty("updateSequenceNumber", 1);
  state.summary = "Edited subject";
  state.subjectStatus = 503;
  await onJiraChange(changeEvent, context);
  expect(state.ingestions).toBe(1);
  expect(state.enqueue).toHaveBeenCalledOnce();
  state.subjectStatus = 200;
  await onRetry(queuedRefresh(), context);
  expect(
    await rpc("document.get", { connection: params.connection, document }),
  ).toHaveProperty("updateSequenceNumber", 2);
  expect(state.ingestions).toBe(2);
  expect(state.enqueue).toHaveBeenCalledOnce();
});

it.each([
  "removed registration",
  "lost project permission",
  "revoked Peer Connection",
])("does not publish on recovery after %s", async (reason) => {
  if (reason === "revoked Peer Connection")
    state.connection = "00000000-0000-4000-8000-000000000003";
  state.subjectStatus = 503;
  await onJiraChange(changeEvent, context);
  expect(state.enqueue).toHaveBeenCalledOnce();
  state.subjectStatus = 200;
  state.registrationPresent = reason !== "removed registration";
  state.sharingAllowed = reason !== "lost project permission";
  state.revoked = reason === "revoked Peer Connection";
  state.requests = 0;
  expect(await onRetry(queuedRefresh(), context)).toBeUndefined();
  expect(state.requests).toBe(reason === "removed registration" ? 0 : 1);
  expect(state.records.size).toBe(0);
  expect(state.enqueue).toHaveBeenCalledOnce();
});

it("does not queue recovery for a forbidden Subject read", async () => {
  state.subjectStatus = 403;
  await onJiraChange(changeEvent, context);
  expect(state.enqueue).not.toHaveBeenCalled();
  expect(state.ingestions).toBe(0);
});

it.each(["change", "retry"] as const)(
  "reports budget exhaustion once on a Jira refresh %s",
  async (origin) => {
    let event: AsyncEvent | undefined;
    if (origin === "retry") {
      state.subjectStatus = 503;
      await onJiraChange(changeEvent, context);
      event = queuedRefresh();
      state.subjectStatus = 200;
    }
    state.logRows.clear();
    state.enqueue.mockClear();
    state.lookupElapsed = 35_000;
    const result = await (event
      ? onRetry(event, context)
      : onJiraChange(changeEvent, context));
    if (event) expect(result).toMatchObject({ _retry: true });
    else expect(result).toBeUndefined();
    vi.advanceTimersByTime(1);
    state.lookupElapsed = 0;
    const { page } = await operationalLogs();
    const stage = event ? "jira-refresh" : "jira-change";
    const outcome = event ? "retry-requested" : "queued";
    const details = page.events.map(({ data }) => data);
    expect(
      details.filter((data) => "stage" in data && data.stage === stage),
    ).toMatchObject([{ outcome, reason: "deadline", attempt: 1 }]);
    expect(
      details.filter(
        (data) => "event" in data && data.event === "workdown.jira-refresh",
      ),
    ).toMatchObject([{ outcome }]);
    expect(state.enqueue).toHaveBeenCalledTimes(event ? 0 : 1);
  },
);

it.each(["change", "retry"] as const)(
  "does not retry unsupported provider delays on a Jira refresh %s",
  async (origin) => {
    let event: AsyncEvent | undefined;
    if (origin === "retry") {
      state.subjectStatus = 503;
      await onJiraChange(changeEvent, context);
      event = queuedRefresh();
    }
    state.logRows.clear();
    state.enqueue.mockClear();
    state.subjectStatus = 429;
    expect(
      await (event
        ? onRetry(event, context)
        : onJiraChange(changeEvent, context)),
    ).toBeUndefined();
    expect(state.enqueue).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    const { page } = await operationalLogs();
    const details = page.events.map(({ data }) => data);
    const stage = event ? "jira-refresh" : "jira-change";
    expect(
      details.filter((data) => "stage" in data && data.stage === stage),
    ).toMatchObject([
      { outcome: "retry-delay-unsupported", reason: "rate-limited" },
    ]);
    expect(
      details.filter(
        (data) => "event" in data && data.event === "workdown.jira-refresh",
      ),
    ).toMatchObject(
      event
        ? [{ outcome: "failed", reason: "retry-delay-unsupported", attempt: 1 }]
        : [],
    );
  },
);

it.each(["change", "retry"] as const)(
  "reports Exchange storage failure on a Jira refresh %s without retrying",
  async (origin) => {
    let event: AsyncEvent | undefined;
    if (origin === "retry") {
      state.subjectStatus = 503;
      await onJiraChange(changeEvent, context);
      event = queuedRefresh();
      state.subjectStatus = 200;
    }
    state.logRows.clear();
    state.enqueue.mockClear();
    state.rejectSourceWrite = true;
    expect(
      await (event
        ? onRetry(event, context)
        : onJiraChange(changeEvent, context)),
    ).toBeUndefined();
    state.rejectSourceWrite = false;
    expect(state.enqueue).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    const { page } = await operationalLogs();
    const details = page.events.map(({ data }) => data);
    const stage = event ? "jira-refresh" : "jira-change";
    expect(
      details.filter((data) => "stage" in data && data.stage === stage),
    ).toMatchObject([{ outcome: "storage-failed", attempt: 1 }]);
    expect(
      details.filter(
        (data) => "event" in data && data.event === "workdown.jira-refresh",
      ),
    ).toMatchObject(event ? [{ outcome: "failed", attempt: 1 }] : []);
  },
);

it("skips invalid queued refresh work without tracing it as a registration miss", async () => {
  state.subjectStatus = 503;
  await onJiraChange(changeEvent, context);
  const event = queuedRefresh();
  state.logRows.clear();
  state.enqueue.mockClear();
  expect(
    await onRetry(
      { ...event, body: { ...event.body, issue: "invalid" } },
      context,
    ),
  ).toBeUndefined();
  expect(state.enqueue).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  const { page } = await operationalLogs();
  const details = page.events.map(({ data }) => data);
  expect(
    details.filter((data) => "stage" in data && data.stage === "jira-refresh"),
  ).toMatchObject([{ outcome: "skipped", reason: "invalid-work", attempt: 1 }]);
  expect(
    details.filter(
      (data) => "event" in data && data.event === "workdown.jira-refresh",
    ),
  ).toEqual([]);
});

it("does not add a refresh job when downstream ingestion already owns the retry", async () => {
  state.failNextIngestion = true;
  await onJiraChange(changeEvent, context);
  expect(state.ingestions).toBe(1);
  expect(state.enqueue).toHaveBeenCalledOnce();
  expect(state.enqueue.mock.calls[0]?.[0].body).toMatchObject({
    stage: "ingestion",
  });
});
