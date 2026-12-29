import { err, ok } from "@forge-ahead/errors";
import { getLogContext } from "@forge-ahead/logging";
import { beforeEach, expect, it, vi } from "vitest";
import { audit } from "../../src/logging/audit";
import type { invokeCommand } from "../../src/rpc";
import * as scout from "../../src/scout/command-action";

const boundary = vi.hoisted(() => ({
  read: vi.fn(),
  invoke: vi.fn<typeof invokeCommand>(),
  warn: vi.fn(),
}));
vi.mock("@forge/api", () => ({
  default: { asUser: () => ({ requestJira: boundary.read }) },
  assumeTrustedRoute: (path: string) => path,
  getAppContext: () => ({
    installationAri: { installationId: "installed" },
    environmentAri: { environmentId: "environment" },
  }),
}));
vi.mock("../../src/rpc", () => ({
  invokeCommand: boundary.invoke,
  options: {},
}));
vi.mock("../../src/logging/logging", () => ({
  logger: { warn: boundary.warn },
}));

const runReadAction: typeof scout.runReadAction = (...args) =>
  scout.createReadAction(boundary.invoke)(...args);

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
  vi.resetAllMocks();
  boundary.read.mockResolvedValue(
    Response.json({
      accountId: "admin",
      active: true,
      accountType: "atlassian",
    }),
  );
  boundary.invoke.mockResolvedValue(ok({ connections: [] }));
});

it("invokes with the verified caller when the context cloudId matches despite a different ARI string", async () => {
  const publish = vi.spyOn(audit, "publish").mockResolvedValue(undefined);
  try {
    boundary.invoke.mockImplementationOnce(async (method, _, __, session) => {
      await session?.emit("authorization", "allowed", method);
      await session?.emit("outcome", "succeeded", method);
      return ok({ connections: [] });
    });
    await expect(
      runReadAction(
        "connections.list",
        {},
        trusted([entry(cloudId, "a-different-format")]),
      ),
    ).resolves.toEqual({ ok: true, status: { connections: [] } });
    expect(boundary.invoke).toHaveBeenCalledWith(
      "connections.list",
      {},
      expect.objectContaining({
        installation: expect.objectContaining({ cloudId }),
        principal: expect.objectContaining({ accountId: "admin" }),
      }),
      { emit: expect.any(Function) },
      { reader: expect.any(Function), callPath: "action" },
    );
    const events = publish.mock.calls.map(([event]) => event.data);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      accountId: "admin",
      method: "connections.list",
      correlationId: expect.any(String),
    });
    expect(events[1]?.correlationId).toBe(events[0]?.correlationId);
    expect(boundary.warn).not.toHaveBeenCalled();
  } finally {
    publish.mockRestore();
  }
});

it("accepts an installation matched by its ARI and strips matching page context", async () => {
  await expect(
    runReadAction(
      "connections.list",
      { context: { cloudId, jira: { issueKey: "OTHER-1" } } },
      trusted([entry(undefined, installContext)]),
    ),
  ).resolves.toMatchObject({ ok: true });
  expect(boundary.invoke.mock.calls[0]?.slice(0, 2)).toEqual([
    "connections.list",
    {},
  ]);
});

it.each([
  ["missing site", { principal: { accountId: "admin" } }],
  [
    "non-Jira site",
    {
      installContext: "ari:cloud:confluence::site/foreign",
      principal: { accountId: "admin" },
    },
  ],
  ["missing principal", { installContext }],
  ["blank principal", { installContext, principal: { accountId: " " } }],
])(
  "denies %s without reading Jira or dispatching a Command",
  async (_, context) => {
    await expect(
      runReadAction("connections.list", {}, context),
    ).resolves.toEqual({
      ok: false,
      code: -32001,
    });
    expect(boundary.warn).toHaveBeenCalledWith(
      { gate: 1, method: "connections.list" },
      "workdown.scout.denied",
    );
    expect(boundary.read).not.toHaveBeenCalled();
    expect(boundary.invoke).not.toHaveBeenCalled();
  },
);

it("rejects a page from another site before reading Jira or dispatching a Command", async () => {
  await expect(
    runReadAction(
      "connections.list",
      { context: { cloudId: "11111111-1111-4111-8111-111111111111" } },
      trusted([entry(cloudId, installContext)]),
    ),
  ).resolves.toEqual({ ok: false, code: -32001 });
  expect(boundary.warn).toHaveBeenCalledWith(
    { gate: 3, method: "connections.list" },
    "workdown.scout.denied",
  );
  expect(boundary.read).not.toHaveBeenCalled();
  expect(boundary.invoke).not.toHaveBeenCalled();
});

it.each([
  [
    "a different Jira account",
    () =>
      Response.json({
        accountId: "other",
        active: true,
        accountType: "atlassian",
      }),
  ],
  ["a denied Jira identity read", () => new Response(null, { status: 403 })],
])("denies %s without dispatching a Command", async (_, response) => {
  boundary.read.mockResolvedValueOnce(response());
  await expect(
    runReadAction(
      "connections.list",
      {},
      trusted([entry(cloudId, installContext)]),
    ),
  ).resolves.toEqual({ ok: false, code: -32001 });
  expect(boundary.warn).toHaveBeenCalledWith(
    { gate: 4, method: "connections.list" },
    "workdown.scout.denied",
  );
  expect(boundary.read.mock.calls.map(([path]) => path)).toEqual([
    "/rest/api/3/myself",
  ]);
  expect(boundary.invoke).not.toHaveBeenCalled();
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
  expect(boundary.read).not.toHaveBeenCalled();
  expect(boundary.invoke).not.toHaveBeenCalled();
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
  expect(boundary.read).not.toHaveBeenCalled();
  expect(boundary.invoke).not.toHaveBeenCalled();
});

it("logs a returned command failure with the Scout request ID, not private error details", async () => {
  let commandLogContext: ReturnType<typeof getLogContext> | undefined;
  boundary.invoke.mockImplementationOnce(async () => {
    commandLogContext = getLogContext();
    return err({
      kind: "logs-unavailable",
      code: -32014,
      message: "private error",
    });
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
  expect(logContext?.["requestId"]).toBe(commandLogContext?.["requestId"]);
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
  boundary.invoke.mockResolvedValue(
    err({ kind: "forbidden", code: -32001, message: "Forbidden" }),
  );
  await expect(
    runReadAction("connections.list", {}, trusted([entry(cloudId, "x")])),
  ).resolves.toEqual({ ok: false, code: -32001 });
  expect(boundary.warn).toHaveBeenCalledWith(
    { gate: 5, method: "connections.list" },
    "workdown.scout.denied",
  );
});
