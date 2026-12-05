import { readFileSync } from "node:fs";
import { err, ok } from "@forge-ahead/errors";
import { expect, it, vi } from "vitest";
import {
  createGraphPublisher,
  createPublicationDispatcher,
} from "../../src/publication/publication";

const workdown = readFileSync(
  new URL(
    "../fixtures/workdown-export/epic-empty-description.workdown",
    import.meta.url,
  ),
  "utf8",
);
const record = {
  document: "ari:cloud:jira:00000000-0000-4000-8000-000000000001:issue/10042",
  updateSequenceNumber: 7,
  workdown,
};
const binding = {
  cloudId: "00000000-0000-4000-8000-000000000001",
  connection: "development-loopback",
};
it("reports bounded ingestion outcomes without content, identities or raw SDK errors", async () => {
  const outcomes: unknown[] = [];
  const deps = {
    connectionId: async () => undefined as string | undefined,
    setObjects: async () => ({
      success: false,
      error: "private-sdk-diagnostic",
    }),
    report: (outcome: string) => {
      outcomes.push(outcome);
    },
  };
  expect(await createGraphPublisher(deps)(record, binding)).toBe(false);
  expect(outcomes).toEqual(["connection-unavailable"]);
  deps.connectionId = async () => "private-connection";
  expect(await createGraphPublisher(deps)(record, binding)).toBe(false);
  expect(outcomes).toEqual(["connection-unavailable", "not-acknowledged"]);
  deps.setObjects = async () => {
    throw new Error("private-sdk-diagnostic");
  };
  expect(await createGraphPublisher(deps)(record, binding)).toBe(false);
  expect(outcomes).toEqual([
    "connection-unavailable",
    "not-acknowledged",
    "exception",
  ]);
  expect(JSON.stringify(outcomes)).not.toContain("private");
});
it("reports only bounded response counts and HTTP status for an unacknowledged SDK result", async () => {
  const reports: unknown[] = [];
  const ingest = createGraphPublisher({
    connectionId: async () => "private-connection",
    setObjects: async () => ({
      success: false,
      error: "private-error",
      originalError: { status: 403, responseBody: "private-body" },
    }),
    report: (...args) => {
      reports.push(args);
    },
  });
  expect(await ingest(record, binding)).toBe(false);
  expect(reports).toEqual([
    [
      "not-acknowledged",
      {
        sdkSuccess: false,
        acceptedCount: 0,
        rejectedCount: 0,
        matchingAccepted: false,
        httpStatus: 403,
      },
    ],
  ]);
});
it("reports a validated service trace ID but excludes malformed IDs and raw errors", async () => {
  const reports: unknown[][] = [];
  let traceId: unknown = "0123456789abcdef0123456789abcdef";
  const ingest = createGraphPublisher({
    connectionId: async () => "private-connection",
    setObjects: async () => ({
      success: false,
      error: "private-error",
      originalError: { status: 401, traceId, responseBody: "private-body" },
    }),
    report: (...args) => {
      reports.push(args);
    },
  });
  expect(await ingest(record, binding)).toBe(false);
  expect(reports[0]).toEqual([
    "not-acknowledged",
    {
      sdkSuccess: false,
      acceptedCount: 0,
      rejectedCount: 0,
      matchingAccepted: false,
      httpStatus: 401,
      traceId: "0123456789abcdef0123456789abcdef",
    },
  ]);
  for (const invalid of [
    undefined,
    null,
    123,
    {},
    "",
    "private-body",
    "a".repeat(129),
    "0123456789abcdef0123456789abcdef\n",
  ]) {
    traceId = invalid;
    expect(await ingest(record, binding)).toBe(false);
    expect(reports.at(-1)?.[1]).not.toHaveProperty("traceId");
  }
  expect(JSON.stringify(reports)).not.toContain("private");
});
it("matches runtime and documented acknowledgment identities without accepting unrelated objects", async () => {
  const reports: unknown[][] = [];
  let accepted: unknown;
  let rejected: unknown[] = [];
  const ingest = createGraphPublisher({
    connectionId: async () => "private-connection",
    setObjects: async () => ({
      success: true,
      results: { accepted: [accepted], rejected },
    }),
    report: (...args) => reports.push(args),
  });
  for (const entityId of [
    { entityId: record.document },
    { id: record.document },
  ]) {
    accepted = { entityType: "atlassian:document", entityId };
    expect(await ingest(record, binding)).toBe(true);
    rejected = [{}];
    expect(await ingest(record, binding)).toBe(false);
    rejected = [];
  }
  for (const mismatch of [
    { entityType: "document", entityId: { entityId: record.document } },
    {
      entityType: "atlassian:message",
      entityId: { entityId: record.document },
    },
    { entityType: "atlassian:document", entityId: { entityId: "other" } },
    {
      entityType: "atlassian:document",
      entityId: { entityId: "other", id: record.document },
    },
    {
      entityType: "atlassian:document",
      entityId: { externalId: record.document },
    },
    { entityType: "atlassian:document", entityId: record.document },
    { entityType: "atlassian:document" },
  ]) {
    accepted = mismatch;
    expect(await ingest(record, binding)).toBe(false);
  }
  expect(JSON.stringify(reports)).not.toContain(record.document);
  expect(JSON.stringify(reports)).not.toContain("private");
});
it("dispatches only valid identity-only JSON-RPC notifications to local handlers and propagates delivery failure", async () => {
  const seen: unknown[] = [];
  const dispatch = createPublicationDispatcher([
    async (event) => {
      seen.push(event);
      return ok("delivered");
    },
  ]);
  const notification = {
    jsonrpc: "2.0",
    method: "publication.published",
    params: {
      connection: binding.connection,
      loopback: true,
      document: record.document,
      updateSequenceNumber: 7,
    },
  };
  await expect(dispatch(notification)).resolves.toEqual(ok("delivered"));
  expect(seen).toEqual([notification]);
  await expect(
    createPublicationDispatcher([async () => ok("disabled")])(notification),
  ).resolves.toEqual(ok("disabled"));
  const failure = err({ kind: "rate-limited" as const, retryAfter: "60" });
  await expect(
    createPublicationDispatcher([async () => failure])(notification),
  ).resolves.toEqual(failure);
  await expect(dispatch({ ...notification, id: 1 })).rejects.toThrow();
  await expect(
    dispatch({ ...notification, params: { ...notification.params, workdown } }),
  ).rejects.toThrow();
  await expect(
    createPublicationDispatcher([
      async () => {
        throw new Error("consumer unavailable");
      },
    ])(notification),
  ).rejects.toThrow("consumer unavailable");
});
it("ingests exact Workdown bytes as a workspace-visible document and rejects partial or absent acknowledgments", async () => {
  const requests: unknown[] = [];
  let response: unknown = {
    success: true,
    results: {
      accepted: [
        { entityType: "atlassian:document", entityId: { id: record.document } },
      ],
    },
  };
  const ingest = createGraphPublisher({
    connectionId: async () => "platform-connection",
    setObjects: async (request) => {
      requests.push(request);
      return response;
    },
  });
  expect(await ingest(record, binding)).toBe(true);
  expect(requests[0]).toMatchObject({
    connectionId: "platform-connection",
    objects: [
      {
        id: record.document,
        updateSequenceNumber: 7,
        permissions: [
          {
            accessControls: [{ principals: [{ type: "ATLASSIAN_WORKSPACE" }] }],
          },
        ],
        "atlassian:document": {
          type: { category: "DOCUMENT" },
          content: { mimeType: "text/plain", text: workdown },
        },
      },
    ],
  });
  for (const invalid of [
    undefined,
    { success: true },
    { success: false },
    { success: true, results: { accepted: [] } },
    {
      success: true,
      results: {
        accepted: [
          { entityType: "atlassian:document", entityId: { id: "other" } },
        ],
      },
    },
    {
      success: true,
      results: {
        accepted: [
          {
            entityType: "atlassian:document",
            entityId: { id: record.document },
          },
        ],
        rejected: [{}],
      },
    },
  ]) {
    response = invalid;
    expect(await ingest(record, binding)).toBe(false);
  }
});
it("classifies failures by kind and extracts Retry-After header only", async () => {
  const failures: unknown[] = [];

  // Test 401 authorization
  await createGraphPublisher({
    connectionId: async () => "platform-connection",
    setObjects: async () => ({
      success: false,
      originalError: { status: 401 },
    }),
    failure: (failure) => {
      failures.push(failure);
    },
  })(record, binding);
  expect(failures).toContainEqual({ kind: "authorization" });

  // Test 403 authorization
  await createGraphPublisher({
    connectionId: async () => "platform-connection",
    setObjects: async () => ({
      success: false,
      originalError: { status: 403 },
    }),
    failure: (failure) => {
      failures.push(failure);
    },
  })(record, binding);
  expect(failures).toContainEqual({ kind: "authorization" });

  // Test 400 validation
  await createGraphPublisher({
    connectionId: async () => "platform-connection",
    setObjects: async () => ({
      success: false,
      originalError: { status: 400 },
    }),
    failure: (failure) => {
      failures.push(failure);
    },
  })(record, binding);
  expect(failures).toContainEqual({ kind: "validation" });

  // Test 404 validation
  await createGraphPublisher({
    connectionId: async () => "platform-connection",
    setObjects: async () => ({
      success: false,
      originalError: { status: 404 },
    }),
    failure: (failure) => {
      failures.push(failure);
    },
  })(record, binding);
  expect(failures).toContainEqual({ kind: "validation" });

  // Test 422 validation
  await createGraphPublisher({
    connectionId: async () => "platform-connection",
    setObjects: async () => ({
      success: false,
      originalError: { status: 422 },
    }),
    failure: (failure) => {
      failures.push(failure);
    },
  })(record, binding);
  expect(failures).toContainEqual({ kind: "validation" });

  // Test 429 rate-limited with Retry-After
  await createGraphPublisher({
    connectionId: async () => "platform-connection",
    setObjects: async () => ({
      success: false,
      originalError: {
        status: 429,
        headers: { "Retry-After": "60" },
      },
    }),
    failure: (failure) => {
      failures.push(failure);
    },
  })(record, binding);
  expect(failures).toContainEqual({ kind: "rate-limited", retryAfter: "60" });

  // Test 503 unavailable
  await createGraphPublisher({
    connectionId: async () => "platform-connection",
    setObjects: async () => ({
      success: false,
      originalError: { status: 503 },
    }),
    failure: (failure) => {
      failures.push(failure);
    },
  })(record, binding);
  expect(failures).toContainEqual({ kind: "unavailable" });

  // Test TimeoutError
  await createGraphPublisher({
    connectionId: async () => "platform-connection",
    setObjects: async () => {
      const err = new Error("timeout");
      err.name = "TimeoutError";
      throw err;
    },
    failure: (failure) => {
      failures.push(failure);
    },
  })(record, binding);
  expect(failures).toContainEqual({ kind: "timeout" });

  // Test AbortError
  await createGraphPublisher({
    connectionId: async () => "platform-connection",
    setObjects: async () => {
      const err = new Error("abort");
      err.name = "AbortError";
      throw err;
    },
    failure: (failure) => {
      failures.push(failure);
    },
  })(record, binding);
  expect(failures).toContainEqual({ kind: "timeout" });

  // Test 418 unknown status
  await createGraphPublisher({
    connectionId: async () => "platform-connection",
    setObjects: async () => ({
      success: false,
      originalError: { status: 418 },
    }),
    failure: (failure) => {
      failures.push(failure);
    },
  })(record, binding);
  expect(failures).toContainEqual({ kind: "unknown" });

  // Test missing binding → unavailable
  await createGraphPublisher({
    connectionId: async () => undefined,
    setObjects: async () => ({}),
    failure: (failure) => {
      failures.push(failure);
    },
  })(record, binding);
  expect(failures).toContainEqual({ kind: "unavailable" });
});

it.each([null, false, "malformed"])(
  "treats a non-object SDK response %j as unavailable",
  async (response) => {
    const report = vi.fn();
    const failure = vi.fn();
    const publish = createGraphPublisher({
      connectionId: async () => "test-connection",
      setObjects: async () => response,
      report,
      failure,
    });
    expect(await publish(record, binding)).toBe(false);
    expect(report.mock.calls).toEqual([["not-acknowledged"]]);
    expect(failure.mock.calls).toEqual([[{ kind: "unavailable" }]]);
  },
);

it.each([[null], { length: 1 }] as const)(
  "reports malformed accepted entries as a classified exception (%j)",
  async (accepted) => {
    const report = vi.fn();
    const failure = vi.fn();
    const publish = createGraphPublisher({
      connectionId: async () => "test-connection",
      setObjects: async () => ({ success: true, results: { accepted } }),
      report,
      failure,
    });
    expect(await publish(record, binding)).toBe(false);
    expect(report.mock.calls).toEqual([["exception"]]);
    expect(failure.mock.calls).toEqual([[{ kind: "unknown" }]]);
  },
);

it("reports a matching acceptance with diagnostic metadata without treating it as a failure", async () => {
  const report = vi.fn();
  const failure = vi.fn();
  const traceId = "ABCDEF0123456789ABCDEF0123456789";
  const publish = createGraphPublisher({
    connectionId: async () => "test-connection",
    setObjects: async () => ({
      success: true,
      results: {
        accepted: [
          {
            entityType: "atlassian:document",
            entityId: { id: record.document },
          },
        ],
      },
      originalError: { status: 599, traceId, body: "private" },
    }),
    report,
    failure,
  });
  expect(await publish(record, binding)).toBe(true);
  expect(report.mock.calls).toEqual([
    [
      "acknowledged",
      {
        sdkSuccess: true,
        acceptedCount: 1,
        rejectedCount: 0,
        matchingAccepted: true,
        traceId,
        httpStatus: 599,
      },
    ],
  ]);
  expect(failure).not.toHaveBeenCalled();
});

it.each([99, 600, "403", 403.5])(
  "omits out-of-contract HTTP status %j from the report",
  async (status) => {
    const report = vi.fn();
    const publish = createGraphPublisher({
      connectionId: async () => "test-connection",
      setObjects: async () => ({ success: false, originalError: { status } }),
      report,
    });
    expect(await publish(record, binding)).toBe(false);
    expect(report.mock.calls).toEqual([
      [
        "not-acknowledged",
        {
          sdkSuccess: false,
          acceptedCount: 0,
          rejectedCount: 0,
          matchingAccepted: false,
        },
      ],
    ]);
  },
);

it("uses the creation time only when the update time is absent", async () => {
  const report = vi.fn();
  const failure = vi.fn();
  const setObjects = vi.fn(async () => undefined);
  const publish = createGraphPublisher({
    connectionId: async () => "test-connection",
    setObjects,
    report,
    failure,
  });
  const timestamp = "2026-11-15T10:30:00.000Z";
  const withoutUpdate = {
    ...record,
    workdown: `---\ntitle: Test\nresource: https://example.com\ncreated_at: "${timestamp}"\n---\n`,
  };
  await publish(withoutUpdate, binding);
  expect(setObjects).toHaveBeenCalledWith(
    expect.objectContaining({
      objects: [
        expect.objectContaining({
          createdAt: timestamp,
          lastUpdatedAt: timestamp,
        }),
      ],
    }),
  );
  setObjects.mockClear();
  report.mockClear();
  failure.mockClear();
  expect(
    await publish(
      {
        ...withoutUpdate,
        workdown: withoutUpdate.workdown.replace("created_at:", "unused:"),
      },
      binding,
    ),
  ).toBe(false);
  expect(setObjects).not.toHaveBeenCalled();
  expect(report.mock.calls).toEqual([["source-time-unavailable"]]);
  expect(failure.mock.calls).toEqual([[{ kind: "validation" }]]);
});
