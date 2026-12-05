import { readFileSync } from "node:fs";
import { err, ok } from "@forge-ahead/errors";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ingestWorkdown,
  onGraphConnectionChange,
} from "../../../src/adapters/twg/graph";

const forge = vi.hoisted(() => ({
  context: vi.fn(),
  get: vi.fn(),
  set: vi.fn(),
  delete: vi.fn(),
  setObjects: vi.fn(),
  entityGet: vi.fn(),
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
    entity: () => ({ get: forge.entityGet }),
  },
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
  vi.stubEnv("WORKDOWN_REAL_PEER_INSTALLATIONS", "");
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

  it.each([
    ["missing context", created, {}, development],
    ["inactive runtime", created, installContext, production],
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

  it("accepts a lifecycle event in production when peer delivery is enabled for the installation", async () => {
    forge.context.mockReturnValue(production);
    vi.stubEnv("WORKDOWN_REAL_PEER_INSTALLATIONS", installationId);
    expect(await onGraphConnectionChange(created, installContext)).toEqual({
      success: true,
    });
    expect(forge.set).toHaveBeenCalledWith(connectorKey, connector);
  });
});

describe("ingestWorkdown", () => {
  it.each([
    ["loopback outside development", production, binding],
    [
      "peer delivery disabled",
      development,
      { ...binding, connection: "synthetic-peer" },
    ],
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
    expect(await ingestWorkdown(record, binding)).toEqual(ok(undefined));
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
    vi.stubEnv("WORKDOWN_REAL_PEER_INSTALLATIONS", installationId);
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
