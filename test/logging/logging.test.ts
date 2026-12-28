import { afterEach, expect, it, vi } from "vitest";
import "./audit-runtime";
import { runAsync, runSync } from "../../src/index";
import { logger } from "../../src/logging/logging";
import { failure, harness, success } from "../support/installation";

vi.mock("../../src/peer-connection/connection-storage", async (original) => ({
  ...(await original<
    typeof import("../../src/peer-connection/connection-storage")
  >()),
  readLifecycle: async () => {
    throw new Error("private storage detail");
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("logs bounded failure metadata without request content and isolates invocation context", async () => {
  const output = vi.spyOn(console, "warn").mockImplementation(() => {});
  const secret = "private-request-content";
  const responses = await Promise.all(
    [runSync, runAsync].map((handler) =>
      harness(handler).request({
        headers: {
          "Content-Type": ["application/json"],
          Authorization: [`Basic ${secret}`],
        },
        body: secret,
        queryParameters: { private: [secret] },
      }),
    ),
  );
  expect(responses.map((response) => response.statusCode)).toEqual([400, 400]);
  const records = output.mock.calls
    .map(([line]) => JSON.parse(String(line)))
    .filter(({ msg }) => msg === "workdown.rpc.refused");
  expect(records).toHaveLength(2);
  for (const record of records) {
    expect(record).toMatchObject({
      name: "workdown",
      operation: "webtrigger",
      eventType: "webtrigger",
      msg: "workdown.rpc.refused",
      statusCode: 400,
      outcome: "refused",
      level: "warn",
      durationMs: expect.any(Number),
      requestId: expect.any(String),
    });
    expect(Object.keys(record).sort()).toEqual(
      [
        "durationMs",
        "eventType",
        "level",
        "msg",
        "name",
        "operation",
        "outcome",
        "requestId",
        "statusCode",
        "time",
      ].sort(),
    );
  }
  expect(records[0].requestId).not.toBe(records[1].requestId);
  const commands = output.mock.calls
    .map(([line]) => JSON.parse(String(line)))
    .filter(({ msg }) => msg === "workdown.command");
  expect(commands).toHaveLength(2);
  for (const command of commands) {
    expect(command).toMatchObject({
      gate: "input",
      statusCode: 400,
      outcome: "refused",
    });
    expect(command).not.toHaveProperty("method");
  }
  expect(commands[0].requestId).not.toBe(commands[1].requestId);
  expect(JSON.stringify([...records, ...commands])).not.toContain(secret);
});

it("distinguishes successful JSON-RPC responses from errors over HTTP 200", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", async (url: string) =>
    url.endsWith("/myself")
      ? Response.json({
          accountId: "private-account",
          active: true,
          accountType: "atlassian",
        })
      : Response.json({
          permissions: { ADMINISTER: { havePermission: true } },
        }),
  );
  for (const [method, params, expectedCode] of [
    ["rpc.discover", {}, undefined],
    ["private-unknown-method", {}, -32601],
    ["document.get", { connection: "not-active", document: "unknown" }, -32012],
  ] as const) {
    const call = harness().call(method, params, { id: "private-id" });
    if (expectedCode === undefined) await success(call);
    else
      expect(await failure(call)).toMatchObject({
        kind: "rpc",
        code: expectedCode,
      });
  }
  const commandRecords = [info, warn, error].flatMap((sink) =>
    sink.mock.calls
      .map(([line]) => JSON.parse(String(line)))
      .filter(({ msg }) => msg === "workdown.command"),
  );
  expect(commandRecords).toEqual([
    expect.objectContaining({
      method: "rpc.discover",
      outcome: "succeeded",
      statusCode: 200,
    }),
    expect.objectContaining({
      gate: "binding",
      outcome: "refused",
      statusCode: 200,
      rpcErrorCode: -32601,
    }),
    expect.objectContaining({
      method: "document.get",
      outcome: "failed",
      statusCode: 200,
      rpcErrorCode: -32012,
    }),
  ]);
  expect(commandRecords[1]).not.toHaveProperty("method");
  for (const record of commandRecords) {
    expect(record.callPath).toBe("web");
    expect(record.durationMs).toBeGreaterThanOrEqual(0);
  }
  const records = [info, warn, error].map((sink) => {
    const legacy = sink.mock.calls
      .map(([line]) => JSON.parse(String(line)))
      .filter(({ msg }) => msg.startsWith("workdown.rpc."));
    expect(legacy).toHaveLength(1);
    return legacy[0];
  });
  expect(records[0]).toMatchObject({
    msg: "workdown.rpc.completed",
    outcome: "success",
    statusCode: 200,
    level: "info",
  });
  expect(records[1]).toMatchObject({
    msg: "workdown.rpc.refused",
    outcome: "refused",
    statusCode: 200,
    rpcErrorCode: -32601,
    level: "warn",
  });
  expect(records[2]).toMatchObject({
    msg: "workdown.rpc.failed",
    outcome: "failure",
    statusCode: 200,
    rpcErrorCode: -32012,
    level: "error",
  });
  for (const value of [
    "private-account",
    "private-id",
    "private-unknown-method",
    "dGVzdDpmYWtl",
    "openrpc",
    "private storage detail",
  ])
    expect(JSON.stringify([...records, ...commandRecords])).not.toContain(
      value,
    );
});

it("returns the original response when the observation logger throws", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      accountId: "user",
      active: true,
      accountType: "atlassian",
    }),
  );
  const log = logger.info.bind(logger);
  const throwing = vi
    .spyOn(logger, "info")
    .mockImplementation((fields, message) => {
      if (message === "workdown.command") throw Error("observer failed");
      log(fields, message);
    });
  const response = await harness().request({
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "rpc.discover",
      params: {},
    }),
  });
  expect(response.statusCode).toBe(200);
  expect(JSON.parse(response.body)).toMatchObject({
    id: 1,
    result: expect.any(Object),
  });
  expect(throwing).toHaveBeenCalledWith(expect.any(Object), "workdown.command");
});
