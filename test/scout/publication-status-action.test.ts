import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const boundary = vi.hoisted(() => ({
  read: vi.fn(),
  entity: vi.fn(),
  get: vi.fn(),
  publish: vi.fn(),
  write: vi.fn(),
  remote: vi.fn(),
}));
vi.mock("@forge/api", () => ({
  default: {
    asUser: () => ({ requestJira: boundary.read }),
    asApp: boundary.remote,
    fetch: boundary.remote,
  },
  assumeTrustedRoute: (path: string) => path,
  getAppContext: () => ({
    installationAri: { installationId: "test-installation" },
    environmentAri: { environmentId: "test-environment" },
  }),
}));
vi.mock("@forge/kvs", () => ({
  kvs: {
    entity: boundary.entity,
    get: boundary.get,
    set: boundary.write,
    transact: boundary.write,
    query: boundary.write,
    getSecret: boundary.remote,
  },
}));
vi.mock("@forge/events", () => ({
  Queue: class {
    push = boundary.write;
  },
}));
vi.mock("@forge/teamwork-graph", () => ({
  default: { ingest: boundary.remote },
}));

import { checkPublicationStatus } from "../../src/scout/publication-status-action";
import { readReceivedWorkdown } from "../../src/scout/received-workdown-action";

// The Destination installation is local; the document ARI names the Source
// site. Destination-local reads must not require or inherit Source access.
const cloudId = "11111111-1111-4111-8111-111111111111";
const sourceCloudId = "00000000-0000-4000-8000-000000000001";
const context = {
  installContext: `ari:cloud:jira::site/${cloudId}`,
  principal: { accountId: "destination-reader" },
};
const params = {
  connection: "77777777-7777-4777-8777-777777777777",
  document: `ari:cloud:jira:${sourceCloudId}:issue/10042`,
};
const base = createHash("sha256")
  .update(
    JSON.stringify([
      cloudId,
      params.connection,
      "destination",
      params.document,
    ]),
  )
  .digest("hex");
const workdown = readFileSync(
  "test/fixtures/workdown-export/epic-empty-description.workdown",
  "utf8",
);
const succeededIngestion = {
  state: "succeeded",
  sequence: 3,
  lastSuccessfulSequence: 3,
  attempts: 1,
  lastFailure: null,
  nextAttemptAt: null,
};
const disabledNotification = {
  state: "disabled",
  sequence: null,
  lastSuccessfulSequence: null,
  attempts: 0,
  lastFailure: null,
  nextAttemptAt: null,
};
let connection: Record<string, unknown>;
let metadata: Record<string, unknown> | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", boundary.remote);
  connection = {
    connectionId: params.connection,
    direction: "incoming",
    state: "active",
    readiness: "confirmed",
    credentialGeneration: 1,
    peer: {
      cloudId: sourceCloudId,
      environmentId: "33333333-3333-4333-8333-333333333333",
      installationId: "66666666-6666-4666-8666-666666666666",
    },
  };
  metadata = {
    document: params.document,
    publishedSequence: 3,
    ingestion: succeededIngestion,
    notification: disabledNotification,
  };
  boundary.get.mockResolvedValue(undefined);
  boundary.entity.mockImplementation((name: string) => ({
    set: name === "log-event" ? boundary.publish : boundary.write,
    get: async (id: string) => {
      if (name === "peer-lifecycle")
        return id === params.connection
          ? { revision: "current", payload: { record: connection } }
          : undefined;
      if (name !== "exchange-document") throw Error("Unexpected state access");
      if (id === base)
        return (
          metadata && {
            version: "3",
            payload: metadata,
            ...(metadata["publishedSequence"] !== undefined ||
            metadata["notificationPending"] !== undefined
              ? {
                  publication: JSON.stringify([
                    metadata["publishedSequence"] ?? null,
                    metadata["notificationPending"] ?? null,
                  ]),
                }
              : {}),
          }
        );
      if (id.startsWith(`${base}:`))
        return {
          version: "3",
          payload: id.endsWith(":0")
            ? Buffer.from(workdown).toString("base64")
            : "",
        };
      throw Error("Unexpected document lookup");
    },
  }));
  boundary.read.mockImplementation(async (path: string) => {
    if (path === "/rest/api/3/myself")
      return Response.json({
        accountId: "destination-reader",
        active: true,
        accountType: "atlassian",
      });
    throw Error(`Unexpected Jira request: ${path}`);
  });
});
afterEach(() => {
  expect(boundary.write).not.toHaveBeenCalled();
  expect(boundary.remote).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([
  {},
  { ...context, principal: undefined },
  { ...context, principal: { accountId: "forged" } },
  { ...context, installContext: "ari:cloud:confluence::site/foreign" },
  {
    ...context,
    installation: { ari: { installationId: "foreign" }, contexts: [] },
  },
])("denies unverified trusted context: %j", async (trusted) => {
  await expect(
    checkPublicationStatus(params, trusted as typeof context),
  ).resolves.toEqual({ ok: false, code: -32001 });
  expect(
    boundary.entity.mock.calls.every(([name]) => name === "log-event"),
  ).toBe(true);
});

it("accepts matching page context but never uses it to authorize another tenant", async () => {
  await expect(
    checkPublicationStatus(
      { ...params, context: { cloudId, jira: { issueKey: "OTHER-1" } } },
      context,
    ),
  ).resolves.toMatchObject({ ok: true });
  await expect(
    checkPublicationStatus(
      { ...params, context: { cloudId: "foreign" } },
      context,
    ),
  ).resolves.toEqual({ ok: false, code: -32001 });
});

it("reads Publication status for a Destination-local reader without Source authority", async () => {
  await expect(checkPublicationStatus(params, context)).resolves.toEqual({
    ok: true,
    status: {
      connection: params.connection,
      loopback: false,
      document: params.document,
      retainedSequence: 3,
      publishedSequence: 3,
      ingestion: succeededIngestion,
      notification: disabledNotification,
    },
  });
  // No Source permission probe: only the caller's identity is verified.
  expect(boundary.read.mock.calls.map(([path]) => path)).toEqual([
    "/rest/api/3/myself",
  ]);
});

it("reads the latest retained Workdown for a Destination reader without Source access", async () => {
  metadata = { ...metadata, publishedSequence: 2 };
  await expect(readReceivedWorkdown(params, context)).resolves.toEqual({
    ok: true,
    connection: params.connection,
    loopback: false,
    document: params.document,
    updateSequenceNumber: 3,
    workdown,
  });
  expect(boundary.read.mock.calls.map(([path]) => path)).toEqual([
    "/rest/api/3/myself",
  ]);
});

it("does not return Workdown to a denied Destination reader", async () => {
  boundary.read.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(readReceivedWorkdown(params, context)).resolves.toEqual({
    ok: false,
    code: -32001,
  });
  expect(boundary.entity).not.toHaveBeenCalledWith("exchange-document");
});

it("does not read retained Workdown when the page is on the wrong site", async () => {
  await expect(
    readReceivedWorkdown(
      { ...params, context: { cloudId: sourceCloudId } },
      context,
    ),
  ).resolves.toEqual({ ok: false, code: -32001 });
  expect(boundary.read).not.toHaveBeenCalled();
  expect(boundary.entity).not.toHaveBeenCalledWith("exchange-document");
});

it("does not return Workdown on a non-incoming Connection", async () => {
  connection = { ...connection, direction: "outgoing" };
  await expect(readReceivedWorkdown(params, context)).resolves.toEqual({
    ok: false,
    code: -32010,
  });
  expect(boundary.entity).not.toHaveBeenCalledWith("exchange-document");
});

it.each([
  { connection: params.connection },
  { document: params.document },
  { ...params, document: "https://source.example/browse/DEMO-42" },
  { ...params, document: [params.document, params.document] },
])("requires an exact retained reference, not %j", async (input) => {
  await expect(readReceivedWorkdown(input, context)).resolves.toEqual({
    ok: false,
    code: -32602,
  });
  expect(boundary.entity).not.toHaveBeenCalledWith("exchange-document");
});

it("distinguishes unavailable retained state from safe storage failure", async () => {
  metadata = undefined;
  await expect(checkPublicationStatus(params, context)).resolves.toEqual({
    ok: false,
    code: -32013,
  });
  boundary.entity.mockImplementation((name: string) => {
    if (name === "log-event") return { set: boundary.publish };
    throw Error("private storage diagnostic");
  });
  await expect(checkPublicationStatus(params, context)).resolves.toEqual({
    ok: false,
    code: -32012,
  });
});

it("reports an inactive or missing incoming Connection as unavailable", async () => {
  connection = { ...connection, state: "pending" };
  await expect(checkPublicationStatus(params, context)).resolves.toEqual({
    ok: false,
    code: -32010,
  });
});

it("reports ingestion retry distinctly from the retained Publication", async () => {
  metadata = {
    document: params.document,
    publishedSequence: 2,
    ingestion: {
      state: "retrying",
      sequence: 3,
      lastSuccessfulSequence: 2,
      attempts: 1,
      lastFailure: "rate-limited",
      nextAttemptAt: "2026-12-15T09:00:05.000Z",
    },
    notification: disabledNotification,
  };
  await expect(checkPublicationStatus(params, context)).resolves.toEqual({
    ok: true,
    status: {
      connection: params.connection,
      loopback: false,
      document: params.document,
      retainedSequence: 3,
      publishedSequence: 2,
      ingestion: {
        state: "retrying",
        sequence: 3,
        lastSuccessfulSequence: 2,
        attempts: 1,
        lastFailure: "rate-limited",
        nextAttemptAt: "2026-12-15T09:00:05.000Z",
      },
      notification: disabledNotification,
    },
  });
});

it("reports exhausted ingestion with no Publication yet", async () => {
  metadata = {
    document: params.document,
    ingestion: {
      state: "exhausted",
      sequence: 3,
      lastSuccessfulSequence: null,
      attempts: 4,
      lastFailure: "timeout",
      nextAttemptAt: null,
    },
    notification: disabledNotification,
  };
  await expect(checkPublicationStatus(params, context)).resolves.toEqual({
    ok: true,
    status: {
      connection: params.connection,
      loopback: false,
      document: params.document,
      retainedSequence: 3,
      publishedSequence: null,
      ingestion: {
        state: "exhausted",
        sequence: 3,
        lastSuccessfulSequence: null,
        attempts: 4,
        lastFailure: "timeout",
        nextAttemptAt: null,
      },
      notification: disabledNotification,
    },
  });
});

it("reports recorded notification delivery separately from ingestion", async () => {
  metadata = {
    document: params.document,
    publishedSequence: 3,
    ingestion: succeededIngestion,
    notification: {
      state: "succeeded",
      sequence: 3,
      lastSuccessfulSequence: 3,
      attempts: 1,
      lastFailure: null,
      nextAttemptAt: null,
    },
  };
  await expect(checkPublicationStatus(params, context)).resolves.toMatchObject({
    ok: true,
    status: {
      publishedSequence: 3,
      notification: { state: "succeeded", sequence: 3 },
    },
  });
});

it("reports legacy records as unknown, not acknowledged", async () => {
  metadata = { document: params.document };
  await expect(checkPublicationStatus(params, context)).resolves.toMatchObject({
    ok: true,
    status: {
      retainedSequence: 3,
      publishedSequence: null,
      ingestion: { state: "unknown", lastSuccessfulSequence: null },
      notification: { state: "unknown", lastSuccessfulSequence: null },
    },
  });
});

it("requires an exact reference and never mutates or probes remotely", async () => {
  const invalid = await checkPublicationStatus({}, context);
  expect(invalid.ok).toBe(false);
  await expect(checkPublicationStatus(params, context)).resolves.toEqual({
    ok: true,
    status: expect.objectContaining({ document: params.document }),
  });
  expect(boundary.write).not.toHaveBeenCalled();
  expect(boundary.remote).not.toHaveBeenCalled();
  const events = boundary.publish.mock.calls.map(([, record]) => record.event);
  expect(events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: "com.forge-ahead.rpc.outcome",
        data: expect.objectContaining({
          method: "publication.status",
          accountId: "destination-reader",
          reason: "succeeded",
        }),
      }),
    ]),
  );
  expect(JSON.stringify(events)).not.toContain("Publish partner availability");
});
