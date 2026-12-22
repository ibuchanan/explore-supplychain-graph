import { readFileSync } from "node:fs";
import { err, ok } from "@forge-ahead/errors";
import * as fc from "fast-check";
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
it("links only new peer Bugs to the recipient viewer without changing Workdown bytes", async () => {
  const peer = {
    ...binding,
    connection: "00000000-0000-4000-8000-000000000003",
  };
  const bug = {
    ...record,
    workdown: workdown.replace('work_type: "Epic"', 'work_type: "Bug"'),
  };
  const receivedBugUrl = vi.fn(
    async () => "https://blue.example.com/jira/apps/app/env",
  );
  const setObjects = vi.fn(async () => ({ success: false }));
  const deps = { connectionId: async () => "connector", setObjects };
  const ingest = createGraphPublisher({ ...deps, receivedBugUrl });
  await ingest(bug, peer);
  expect(receivedBugUrl).toHaveBeenCalledWith(peer, bug.document);
  expect(setObjects).toHaveBeenLastCalledWith(
    expect.objectContaining({
      objects: [
        expect.objectContaining({
          url: "https://blue.example.com/jira/apps/app/env",
          "atlassian:document": expect.objectContaining({
            content: { mimeType: "text/plain", text: bug.workdown },
          }),
        }),
      ],
    }),
  );
  const sourceUrl = expect.stringContaining("/browse/");
  for (const [candidate, target] of [
    [record, peer],
    [bug, binding],
  ] as const) {
    await ingest(candidate, target);
    expect(setObjects).toHaveBeenLastCalledWith(
      expect.objectContaining({
        objects: [expect.objectContaining({ url: sourceUrl })],
      }),
    );
  }
  await createGraphPublisher(deps)(bug, peer);
  expect(setObjects).toHaveBeenLastCalledWith(
    expect.objectContaining({
      objects: [expect.objectContaining({ url: sourceUrl })],
    }),
  );
  expect(receivedBugUrl).toHaveBeenCalledTimes(1);
});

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
it("reports only allowlisted SDK diagnostic values from controlled results", async () => {
  const validStatus = fc.integer({ min: 100, max: 599 });
  const invalidStatus = fc.oneof(
    fc.integer({ min: 90, max: 99 }),
    fc.integer({ min: 600, max: 609 }),
    validStatus.map((value) => value + 0.5),
    validStatus.map(String),
    fc.constantFrom(null, undefined, true),
  );
  const hexChar = fc.constantFrom(..."0123456789abcdefABCDEF");
  const validTraceId = fc.string({
    unit: hexChar,
    minLength: 32,
    maxLength: 32,
  });
  const invalidTraceId = fc.oneof(
    fc.string({ unit: hexChar, maxLength: 31 }),
    validTraceId.map((value) => `${value}\n`),
    validTraceId.map((value) => `g${value.slice(1)}`),
    validTraceId.map((value) => `private-${value.repeat(4)}`),
    fc.integer(),
    fc.constantFrom(null, undefined, true, {}),
  );

  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.oneof(
        validStatus.map((value) => ({ valid: true as const, value })),
        invalidStatus.map((value) => ({ valid: false as const, value })),
      ),
      fc.oneof(
        validTraceId.map((value) => ({ valid: true as const, value })),
        invalidTraceId.map((value) => ({ valid: false as const, value })),
      ),
      fc.integer({ min: 1 }),
      async (success, status, traceId, markerId) => {
        const marker = `ignored-diagnostic-${markerId}`;
        const report = vi.fn();
        const publish = createGraphPublisher({
          connectionId: async () => "private-connection",
          setObjects: async () => ({
            success,
            results: success
              ? {
                  accepted: [
                    {
                      entityType: "atlassian:document",
                      entityId: { id: record.document },
                    },
                  ],
                }
              : undefined,
            error: `private-error-${marker}`,
            originalError: {
              status: status.value,
              traceId: traceId.value,
              responseBody: `private-body-${marker}`,
              message: `private-message-${marker}`,
              nested: { secret: `private-nested-${marker}` },
            },
          }),
          report,
        });

        expect(await publish(record, binding)).toBe(success);
        const expectedDetails = {
          sdkSuccess: success,
          acceptedCount: success ? 1 : 0,
          rejectedCount: 0,
          matchingAccepted: success,
          ...(status.valid ? { httpStatus: status.value } : {}),
          ...(traceId.valid ? { traceId: traceId.value } : {}),
        };
        expect(report.mock.calls).toStrictEqual([
          [success ? "acknowledged" : "not-acknowledged", expectedDetails],
        ]);
        expect(JSON.stringify(report.mock.calls)).not.toContain(marker);
      },
    ),
  );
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
