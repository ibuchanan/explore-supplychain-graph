import { readFileSync } from "node:fs";
import { err, ok } from "@forge-ahead/errors";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as graphAdapter from "../../../src/adapters/twg/graph";
import { withOperationalLogs } from "../../../src/logging/logging";
import {
  exchangeDocumentKey,
  graphExternalId,
  registrationDigest,
} from "../../support/exchange-keys";

const { ingestWorkdown, onGraphConnectionChange } = graphAdapter;

const forge = vi.hoisted(() => ({
  context: vi.fn(),
  get: vi.fn(),
  set: vi.fn(),
  delete: vi.fn(),
  setObjects: vi.fn(),
  entityGet: vi.fn(),
  executeTransaction: vi.fn(),
  setEntity: vi.fn(),
  receivedUrl: vi.fn(),
  push: vi.fn(),
  query: vi.fn(),
  notify: vi.fn(),
  persistEvent: vi.fn(),
}));
vi.mock("../../../src/logging/log-events", async (original) => ({
  ...(await original<typeof import("../../../src/logging/log-events")>()),
  runtimeIdentity: () => ({
    installationId: "test-installation",
    environment: "development",
  }),
  persistEvent: forge.persistEvent,
}));
vi.mock("@forge/api", async (original) => ({
  ...(await original<typeof import("@forge/api")>()),
  getAppContext: forge.context,
}));
vi.mock("@forge/kvs", async (original) => ({
  ...(await original<typeof import("@forge/kvs")>()),
  kvs: {
    get: forge.get,
    set: forge.set,
    delete: forge.delete,
    query: forge.query,
    entity: () => ({ get: forge.entityGet }),
    transact: () => ({
      check() {
        return this;
      },
      set(key: string, value: unknown) {
        forge.setEntity(key, value);
        return this;
      },
      execute: async () => forge.executeTransaction(),
    }),
  },
}));
vi.mock("@forge/events", async (original) => ({
  ...(await original<typeof import("@forge/events")>()),
  Queue: class {
    push = forge.push;
  },
}));
vi.mock("../../../src/publication/automation-webhook", () => ({
  notifyAutomation: forge.notify,
}));
vi.mock("../../../src/adapters/jira/received-workdown-url", () => ({
  receivedWorkdownUrl: forge.receivedUrl,
}));
vi.mock("@forge/teamwork-graph", () => ({
  graph: { setObjects: forge.setObjects },
}));

const cloudId = "00000000-0000-4000-8000-000000000001";
const otherCloud = "00000000-0000-4000-8000-000000000002";
const installationId = "00000000-0000-4000-8000-000000000003";
const installContext = { installContext: `ari:cloud:jira::site/${cloudId}` };
const development = {
  environmentType: "DEVELOPMENT",
  installationAri: { installationId },
  installation: { contexts: [{ cloudId }] },
};
const production = { ...development, environmentType: "PRODUCTION" };
const binding = { cloudId, connection: "development-loopback" };
const connector = "synthetic-graph-connector";
const connectorKey = `workdown-graph:${cloudId}:development-loopback`;
const record = {
  document: `ari:cloud:jira:${cloudId}:issue/10042`,
  updateSequenceNumber: 7,
  workdown: readFileSync(
    new URL(
      "../../fixtures/workdown-export/epic-empty-description.workdown",
      import.meta.url,
    ),
    "utf8",
  ),
};

beforeEach(() => {
  vi.resetAllMocks();
  forge.context.mockReturnValue(development);
});
afterEach(() => vi.unstubAllEnvs());

const created = { action: "CREATED", connectionId: connector };

describe("onGraphConnectionChange", () => {
  it("uses installation-scoped Forge storage to save and clear the connector", async () => {
    const stored = new Map<string, string>([
      [`workdown-graph:${otherCloud}:development-loopback`, "other-connector"],
    ]);
    forge.get.mockImplementation(async (key: string) => stored.get(key));
    forge.set.mockImplementation(async (key: string, value: string) => {
      stored.set(key, value);
    });
    forge.delete.mockImplementation(async (key: string) => {
      stored.delete(key);
    });

    expect(await onGraphConnectionChange(created, installContext)).toEqual({
      success: true,
    });
    expect(
      await onGraphConnectionChange(
        { ...created, action: "UPDATED" },
        installContext,
      ),
    ).toEqual({ success: true });
    expect(stored.get(connectorKey)).toBe(connector);
    expect(
      await onGraphConnectionChange(
        { ...created, action: "DELETED" },
        installContext,
      ),
    ).toEqual({ success: true });
    expect(stored).toEqual(
      new Map([
        [
          `workdown-graph:${otherCloud}:development-loopback`,
          "other-connector",
        ],
      ]),
    );
  });

  it("stores the binding even when replay enqueue is unconfirmed", async () => {
    const queueError = new Error("private queue failure");
    forge.push.mockRejectedValue(queueError);

    await expect(onGraphConnectionChange(created, installContext)).rejects.toBe(
      queueError,
    );
    expect(forge.set).toHaveBeenCalledWith(connectorKey, connector);
    expect(
      forge.persistEvent.mock.calls.map(([, event]) => event.data),
    ).toEqual([
      expect.objectContaining({ stage: "graph-connection", outcome: "bound" }),
      expect.objectContaining({
        stage: "graph-replay",
        outcome: "enqueue-unconfirmed",
      }),
    ]);
    expect(JSON.stringify(forge.persistEvent.mock.calls)).not.toContain(
      queueError.message,
    );
  });

  it.each([
    ["missing context", created, {}, development],
    [
      "unrecognized action",
      { ...created, action: "UNKNOWN" },
      installContext,
      development,
    ],
    [
      "empty connector",
      { ...created, connectionId: "" },
      installContext,
      development,
    ],
  ])(
    "rejects %s without accessing connector storage",
    async (_label, request, context, runtime) => {
      forge.context.mockReturnValue(runtime);
      expect(await onGraphConnectionChange(request, context)).toEqual({
        success: false,
      });
      expect(forge.get).not.toHaveBeenCalled();
      expect(forge.set).not.toHaveBeenCalled();
      expect(forge.delete).not.toHaveBeenCalled();
    },
  );

  it("replays peers without scanning development loopback in production", async () => {
    forge.context.mockReturnValue(production);
    expect(await onGraphConnectionChange(created, installContext)).toEqual({
      success: true,
    });
    expect(forge.set).toHaveBeenCalledWith(connectorKey, connector);
    forge.get.mockResolvedValue(connector);

    await graphAdapter.consumeGraphReplay(
      forge.push.mock.calls[0]?.[0].body,
      cloudId,
      0,
    );

    expect(forge.query).not.toHaveBeenCalled();
    expect(forge.push.mock.calls.slice(1).map(([job]) => job.body)).toEqual([
      { kind: "graph-replay", phase: "peers", cloudId, connector },
    ]);
  });
});

// A Destination document already published and acknowledged through
// `connector`, with its registration and retained chunks in storage.
function givenAcknowledgedPublication() {
  const stored = new Map<string, unknown>();
  forge.get.mockImplementation(async (key) => stored.get(key));
  forge.set.mockImplementation(async (key, value) => {
    stored.set(key, value);
  });
  forge.delete.mockImplementation(async (key) => {
    stored.delete(key);
  });
  const base = exchangeDocumentKey(
    cloudId,
    binding.connection,
    "destination",
    record.document,
  );
  const metadata = {
    version: "7",
    publication: "[7,false]",
    payload: {
      document: record.document,
      publishedSequence: 7,
      notificationPending: false,
    },
  };
  forge.entityGet.mockImplementation(async (key: string) => {
    if (key === base) return metadata;
    if (key.startsWith(`${base}:`))
      return {
        version: "7",
        payload: key.endsWith(":0")
          ? Buffer.from(record.workdown).toString("base64")
          : "",
      };
    return undefined;
  });
  const registrationHash = registrationDigest(
    binding.connection,
    record.document,
  );
  forge.query.mockReturnValue({
    where() {
      return this;
    },
    limit() {
      return this;
    },
    getMany: async () => ({
      results: [
        {
          key: `exchange-registration:${cloudId}:${registrationHash}`,
          value: {
            ...binding,
            document: record.document,
            accountId: "previous-admin",
          },
        },
      ],
    }),
  });
  forge.setObjects.mockResolvedValue({
    success: true,
    results: {
      accepted: [
        { entityType: "atlassian:document", entityId: { id: record.document } },
      ],
    },
  });
  stored.set(connectorKey, connector);
}

it("restores an acknowledged Workdown unchanged without notifying again", async () => {
  givenAcknowledgedPublication();
  expect(await ingestWorkdown(record, binding)).toEqual(ok({ connector }));
  await onGraphConnectionChange(
    { action: "DELETED", connectionId: connector },
    installContext,
  );
  await onGraphConnectionChange(
    { action: "CREATED", connectionId: "replacement" },
    installContext,
  );
  expect(forge.push).toHaveBeenCalledWith(
    expect.objectContaining({
      body: expect.objectContaining({
        kind: "graph-replay",
        connector: "replacement",
      }),
    }),
  );
  for (let i = 0; i < 10; i++) {
    const queued = forge.push.mock.calls[i]?.[0];
    if (!queued) break;
    await graphAdapter.consumeGraphReplay(queued.body, cloudId, 0);
  }
  expect(
    forge.setObjects.mock.calls.map(([request]) => request.connectionId),
  ).toEqual([connector, "replacement"]);
  expect(forge.setObjects.mock.calls[1]?.[0].objects).toEqual(
    forge.setObjects.mock.calls[0]?.[0].objects,
  );
  expect(forge.notify).not.toHaveBeenCalled();
});

it("skips replay ingestion if the connector changes before dispatch", async () => {
  givenAcknowledgedPublication();
  forge.get
    .mockResolvedValueOnce(connector)
    .mockResolvedValueOnce(connector)
    .mockResolvedValueOnce("replacement-connector");

  await withOperationalLogs(() =>
    graphAdapter.consumeGraphReplay(
      {
        cloudId,
        connector,
        phase: "document",
        connection: binding.connection,
        document: record.document,
      },
      cloudId,
      0,
    ),
  );

  expect(forge.setObjects).not.toHaveBeenCalled();
  expect(forge.persistEvent).toHaveBeenCalledWith(
    "operational",
    expect.objectContaining({
      data: expect.objectContaining({
        stage: "graph-ingestion",
        outcome: "skipped",
        reason: "unavailable",
      }),
    }),
  );
});

it("stores Graph rate limiting separately from the native replay retry decision", async () => {
  givenAcknowledgedPublication();
  const traceId = "ABCDEF0123456789ABCDEF0123456789";
  forge.setObjects.mockResolvedValue({
    success: false,
    originalError: {
      status: 429,
      traceId,
      headers: { "Retry-After": "15" },
      message: "private Graph diagnostic",
    },
  });

  const replay = await withOperationalLogs(() =>
    graphAdapter.consumeGraphReplay(
      {
        cloudId,
        connector,
        phase: "document",
        connection: binding.connection,
        document: record.document,
      },
      cloudId,
      0,
    ),
  );

  expect(replay).toMatchObject({ _retry: true });
  expect(forge.persistEvent.mock.calls).toEqual([
    [
      "operational",
      expect.objectContaining({
        data: expect.objectContaining({
          stage: "graph-binding",
          outcome: "bound",
        }),
      }),
    ],
    [
      "operational",
      expect.objectContaining({
        data: expect.objectContaining({
          stage: "graph-ingestion",
          outcome: "unconfirmed",
          reason: "rate-limited",
          dependencyStatus: 429,
        }),
      }),
    ],
    [
      "operational",
      expect.objectContaining({
        data: expect.objectContaining({
          stage: "graph-replay",
          outcome: "retry-requested",
          reason: "rate-limited",
        }),
      }),
    ],
  ]);
  const stored = JSON.stringify(forge.persistEvent.mock.calls);
  for (const hidden of [
    connector,
    record.document,
    traceId,
    "private Graph diagnostic",
    "Retry-After",
  ])
    expect(stored).not.toContain(hidden);
});

it("replays retained peer inventory, skipping stale entries and a repeated cursor", async () => {
  const connection = "00000000-0000-4000-8000-000000000004";
  const base = exchangeDocumentKey(
    cloudId,
    connection,
    "destination",
    record.document,
  );
  const rows = new Map<string, unknown>([
    [
      connection,
      {
        revision: "peer-revision",
        payload: {
          record: {
            connectionId: connection,
            direction: "incoming",
            state: "active",
            readiness: "confirmed",
            credentialGeneration: 1,
            invitationExpiresAt: "2026-12-24T00:00:00.000Z",
          },
        },
      },
    ],
    [`withdrawal-head:${connection}`, { payload: "stale-item" }],
    ["withdrawal-item:stale-item", { payload: { next: base } }],
    [`withdrawal-item:${base}`, { payload: { next: base } }],
    [
      base,
      {
        version: "7",
        publication: "[7,false]",
        payload: {
          document: record.document,
          publishedSequence: 7,
          notificationPending: false,
        },
      },
    ],
  ]);
  forge.get.mockResolvedValue(connector);
  forge.entityGet.mockImplementation(async (key: string) => rows.get(key));

  const target = { kind: "graph-replay", cloudId, connector, connection };
  await graphAdapter.consumeGraphReplay(
    { ...target, phase: "inventory" },
    cloudId,
    0,
  );
  expect(forge.push.mock.calls.map(([job]) => job.body)).toEqual([
    { ...target, phase: "inventory", cursor: base },
  ]);

  await graphAdapter.consumeGraphReplay(
    forge.push.mock.calls[0]?.[0].body,
    cloudId,
    0,
  );
  expect(forge.push.mock.calls.map(([job]) => job.body)).toEqual([
    { ...target, phase: "inventory", cursor: base },
    { ...target, phase: "document", document: record.document },
  ]);
  expect(forge.setObjects).not.toHaveBeenCalled();
});

it.each([
  ["another site", otherCloud, connector],
  ["a replaced connector", cloudId, "old-connector"],
])("does not scan for replay queued for %s", async (_label, site, queued) => {
  forge.get.mockResolvedValue(connector);
  await graphAdapter.consumeGraphReplay(
    {
      kind: "graph-replay",
      phase: "loopback",
      cloudId: site,
      connector: queued,
    },
    cloudId,
    0,
  );
  expect(forge.query).not.toHaveBeenCalled();
  expect(forge.setObjects).not.toHaveBeenCalled();
  expect(forge.push).not.toHaveBeenCalled();
});

it("does not load or reindex a newer retained sequence that was not published", async () => {
  forge.get.mockResolvedValue(connector);
  forge.entityGet.mockResolvedValueOnce({
    version: "8",
    publication: "[7,false]",
    payload: {
      document: record.document,
      publishedSequence: 7,
      notificationPending: false,
    },
  });
  await graphAdapter.consumeGraphReplay(
    {
      cloudId,
      connector,
      phase: "document",
      connection: binding.connection,
      document: record.document,
    },
    cloudId,
    0,
  );
  expect(forge.entityGet).toHaveBeenCalledTimes(1);
  expect(forge.setObjects).not.toHaveBeenCalled();
});

describe("ingestWorkdown", () => {
  it.each([
    ["loopback outside development", production, binding],
    [
      "installation context unavailable",
      { ...development, installation: undefined },
      binding,
    ],
    [
      "cloud mismatch",
      { ...development, installation: { contexts: [{ cloudId: otherCloud }] } },
      binding,
    ],
  ])(
    "does not look up a connector or write to Graph for %s",
    async (_label, runtime, target) => {
      forge.context.mockReturnValue(runtime);
      forge.get.mockResolvedValue(connector);
      expect(await ingestWorkdown(record, target)).toEqual(
        err({ kind: "unavailable" }),
      );
      expect(forge.get).not.toHaveBeenCalled();
      expect(forge.setObjects).not.toHaveBeenCalled();
    },
  );

  it("does not write to Graph when the installation has no connector", async () => {
    expect(await ingestWorkdown(record, binding)).toEqual(
      err({ kind: "unavailable" }),
    );
    expect(forge.get).toHaveBeenCalledExactlyOnceWith(connectorKey);
    expect(forge.setObjects).not.toHaveBeenCalled();
  });

  it("uses the installation connector for an acknowledged loopback write", async () => {
    forge.get.mockResolvedValue(connector);
    forge.setObjects.mockResolvedValue({
      success: true,
      results: {
        accepted: [
          {
            entityType: "atlassian:document",
            entityId: { id: record.document },
          },
        ],
      },
    });
    expect(await ingestWorkdown(record, binding)).toEqual(ok({ connector }));
    expect(forge.setObjects).toHaveBeenCalledExactlyOnceWith({
      connectionId: connector,
      objects: [
        expect.objectContaining({
          id: record.document,
          updateSequenceNumber: record.updateSequenceNumber,
        }),
      ],
    });
  });

  it("does not dispatch peer ingestion when the write journal cannot be recorded", async () => {
    forge.get.mockResolvedValue(connector);
    const connection = "synthetic-peer";
    expect(
      await ingestWorkdown(
        record,
        { ...binding, connection },
        { connection, revision: "synthetic-revision" },
      ),
    ).toEqual(err({ kind: "unknown" }));
    expect(forge.get).toHaveBeenCalledExactlyOnceWith(connectorKey);
    expect(forge.setObjects).not.toHaveBeenCalled();
  });

  it.each([
    ["journal unavailable", "skipped", 0, [], false],
    ["dispatch throws", "unconfirmed", 1, [1], false],
    ["not acknowledged", "unconfirmed", 1, [1], false],
    ["acknowledged", "acknowledged", 1, [1, 0], true],
    ["completion fails", "acknowledged", 1, [1, 0], true],
  ] as const)(
    "settles fenced peer ingestion when %s",
    async (scenario, logOutcome, sends, journalWrites, accepted) => {
      const peer = { ...binding, connection: "synthetic-peer" };
      const fence = { connection: peer.connection, revision: "peer-revision" };
      const key = `withdrawal-item:${exchangeDocumentKey(cloudId, peer.connection, "destination", record.document)}`;
      const inventory = { version: "initial", payload: { graph: {} } };
      let stored: unknown = inventory;
      forge.get.mockResolvedValue(connector);
      forge.entityGet.mockImplementation(async (id) =>
        id === key && scenario !== "journal unavailable" ? stored : undefined,
      );
      forge.executeTransaction.mockImplementation(async () => {
        if (scenario === "completion fails" && stored !== inventory)
          throw new Error("completion unavailable");
        stored = forge.setEntity.mock.lastCall?.[1];
      });
      if (scenario === "dispatch throws") {
        forge.setObjects.mockRejectedValue(new Error("Graph unavailable"));
      } else {
        forge.setObjects.mockResolvedValue({
          success: true,
          results: {
            accepted: [
              {
                entityType: "atlassian:document",
                entityId: {
                  id: accepted
                    ? graphExternalId(peer.connection, record.document)
                    : "other-document",
                },
              },
            ],
          },
        });
      }

      const outcome = await withOperationalLogs(() =>
        ingestWorkdown(record, peer, fence),
      );

      expect(outcome).toEqual(
        accepted ? ok({ connector }) : err({ kind: "unknown" }),
      );
      expect(forge.setObjects).toHaveBeenCalledTimes(sends);
      expect(forge.setEntity.mock.calls).toEqual(
        journalWrites.map((count) => [
          key,
          expect.objectContaining({
            payload: { graph: { [connector]: count } },
          }),
        ]),
      );
      if (journalWrites.length) {
        expect(stored).toMatchObject({
          payload: {
            graph: {
              [connector]:
                scenario === "completion fails" ? 1 : journalWrites.at(-1),
            },
          },
        });
      }
      expect(forge.persistEvent).toHaveBeenCalledWith(
        "operational",
        expect.objectContaining({
          data: expect.objectContaining({
            stage: "graph-ingestion",
            outcome: logOutcome,
          }),
        }),
      );
    },
  );

  it.each([
    ["delivery", undefined, false, true],
    ["legacy replay", connector, false, false],
    ["viewer replay", connector, true, true],
  ] as const)(
    "records the received Bug viewer only when used during %s",
    async (_scenario, replayConnector, previouslyUsedViewer, usesViewer) => {
      const peer = { ...binding, connection: "synthetic-peer" };
      const viewer = "https://destination.example.com/jira/apps/app/env";
      const bug = {
        ...record,
        workdown: record.workdown.replace(
          'work_type: "Epic"',
          'work_type: "Bug"',
        ),
        ...(previouslyUsedViewer && {
          graphProjection: {
            connector: "old-connector",
            sequence: 7,
            receivedBugViewer: true as const,
          },
        }),
      };
      forge.get.mockResolvedValue(connector);
      forge.entityGet.mockResolvedValue({ version: "7", payload: {} });
      forge.receivedUrl.mockResolvedValue(viewer);
      forge.setObjects.mockResolvedValue({
        success: true,
        results: {
          accepted: [
            {
              entityType: "atlassian:document",
              entityId: { id: graphExternalId(peer.connection, bug.document) },
            },
          ],
        },
      });

      expect(
        await ingestWorkdown(
          bug,
          peer,
          { connection: peer.connection, revision: "peer-revision" },
          replayConnector,
        ),
      ).toEqual(
        ok({ connector, ...(usesViewer && { receivedBugViewer: true }) }),
      );
      expect(forge.setObjects.mock.lastCall?.[0].objects[0].url).toEqual(
        usesViewer ? viewer : expect.stringContaining("/browse/"),
      );
      expect(forge.receivedUrl).toHaveBeenCalledTimes(usesViewer ? 1 : 0);
    },
  );

  it("returns a bounded retryable failure when Graph declines a write", async () => {
    forge.get.mockResolvedValue(connector);
    forge.setObjects.mockResolvedValue({
      success: false,
      originalError: {
        status: 429,
        headers: { "Retry-After": "15" },
        message: "synthetic private diagnostic",
      },
    });
    expect(await ingestWorkdown(record, binding)).toEqual(
      err({ kind: "rate-limited", retryAfter: "15" }),
    );
    expect(forge.setObjects).toHaveBeenCalledTimes(1);
  });
});
