import { getLogContext } from "@forge-ahead/logging";
import { beforeEach, expect, it, vi } from "vitest";

const boundary = vi.hoisted(() => ({
  read: vi.fn(),
  dispatch: vi.fn(),
  warn: vi.fn(),
}));
vi.mock("@forge/api", () => ({
  default: { asUser: () => ({ requestJira: boundary.read }) },
  assumeTrustedRoute: (path: string) => path,
  getAppContext: () => ({ installationAri: { installationId: "installed" } }),
}));
vi.mock("@forge-ahead/rpc", () => ({
  createWebDispatcher: () => ({ dispatch: boundary.dispatch }),
}));
vi.mock("../../src/rpc", () => ({ options: {} }));
vi.mock("../../src/logging/audit", () => ({ bridgeAudit: () => undefined }));
vi.mock("../../src/logging/logging", () => ({
  logger: { warn: boundary.warn },
}));

import { runReadAction } from "../../src/scout/command-action";

const cloudId = "00000000-0000-4000-8000-000000000001";
const installContext = `ari:cloud:jira::site/${cloudId}`;
const entry = (id: string | undefined, text: string) => ({
  ...(id ? { cloudId: id } : {}),
  toString: () => text,
});
const trusted = (contexts: ReturnType<typeof entry>[]) => ({
  installContext,
  principal: { accountId: "admin" },
  installation: { ari: { installationId: "installed" }, contexts },
});

beforeEach(() => {
  vi.clearAllMocks();
  boundary.read.mockResolvedValue(
    Response.json({
      accountId: "admin",
      active: true,
      accountType: "atlassian",
    }),
  );
  boundary.dispatch.mockResolvedValue({ result: { connections: [] } });
});

it("accepts a context whose string differs from installContext but whose cloudId matches", async () => {
  await expect(
    runReadAction(
      "connections.list",
      {},
      trusted([entry(cloudId, "a-different-format")]),
    ),
  ).resolves.toEqual({ ok: true, status: { connections: [] } });
  expect(boundary.warn).not.toHaveBeenCalled();
});

it("still accepts a context matched only by its ARI string", async () => {
  await expect(
    runReadAction(
      "connections.list",
      {},
      trusted([entry(undefined, installContext)]),
    ),
  ).resolves.toMatchObject({ ok: true });
});

it("refuses when no context names this site, and logs only gate 6", async () => {
  await expect(
    runReadAction(
      "connections.list",
      {},
      trusted([entry("11111111-1111-4111-8111-111111111111", "foreign")]),
    ),
  ).resolves.toEqual({ ok: false, code: -32001 });
  expect(boundary.warn).toHaveBeenCalledWith(
    { gate: 6, method: "connections.list" },
    "workdown.scout.denied",
  );
  expect(boundary.dispatch).not.toHaveBeenCalled();
});

it("refuses a foreign installation and logs gate 2", async () => {
  await expect(
    runReadAction(
      "connections.list",
      {},
      {
        ...trusted([entry(cloudId, installContext)]),
        installation: { ari: { installationId: "foreign" }, contexts: [] },
      },
    ),
  ).resolves.toEqual({ ok: false, code: -32001 });
  expect(boundary.warn).toHaveBeenCalledWith(
    { gate: 2, method: "connections.list" },
    "workdown.scout.denied",
  );
});

it("logs a returned command failure with the dispatch request ID, not private error details", async () => {
  boundary.dispatch.mockResolvedValue({
    error: { code: -32014, message: "private error" },
  });
  let logContext: ReturnType<typeof getLogContext> | undefined;
  boundary.warn.mockImplementationOnce(() => {
    logContext = getLogContext();
  });
  await expect(
    runReadAction(
      "logs.list",
      { correlationId: "private input" },
      trusted([entry(cloudId, "x")]),
    ),
  ).resolves.toEqual({ ok: false, code: -32014 });
  expect(logContext).toMatchObject({
    operation: "scout",
    requestId: expect.any(String),
  });
  expect(logContext?.["requestId"]).toBe(
    boundary.dispatch.mock.calls[0]?.[0].id,
  );
  expect(boundary.warn.mock.calls).toEqual([
    [
      { method: "logs.list", code: -32014, stage: "command" },
      "workdown.scout.failed",
    ],
  ]);
});

it("logs a thrown authentication failure without changing the action result", async () => {
  boundary.read.mockRejectedValueOnce(new Error("private error"));
  await expect(
    runReadAction("connections.list", {}, trusted([entry(cloudId, "x")])),
  ).resolves.toEqual({ ok: false, code: -32603 });
  expect(boundary.warn.mock.calls).toEqual([
    [
      { method: "connections.list", code: -32603, stage: "authentication" },
      "workdown.scout.failed",
    ],
  ]);
});

it("logs gate 5 when the command itself reports forbidden", async () => {
  boundary.dispatch.mockResolvedValue({ error: { code: -32001 } });
  await expect(
    runReadAction("connections.list", {}, trusted([entry(cloudId, "x")])),
  ).resolves.toEqual({ ok: false, code: -32001 });
  expect(boundary.warn).toHaveBeenCalledWith(
    { gate: 5, method: "connections.list" },
    "workdown.scout.denied",
  );
});
