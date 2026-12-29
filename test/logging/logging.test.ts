import { err } from "@forge-ahead/errors";
import { getLogContext } from "@forge-ahead/logging";
import { afterEach, expect, it, vi } from "vitest";
import "./audit-runtime";
import { runAsync, runSync } from "../../src/index";
import * as events from "../../src/logging/log-events";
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

vi.mock("../../src/publication/automation-webhook", async (original) => {
  const module =
    await original<typeof import("../../src/publication/automation-webhook")>();
  return {
    ...module,
    webhookCommands: {
      ...module.webhookCommands,
      get: async () => err({ code: -32099, detail: "private error detail" }),
    },
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function observeLogs() {
  const stored = vi.spyOn(events, "persistEvent");
  const sinks = (["info", "warn", "error"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => {}),
  );
  return {
    operational: () =>
      stored.mock.calls.flatMap(([kind, event]) =>
        kind === "operational" ? [event] : [],
      ),
    consoleLines: () =>
      sinks.flatMap((sink) => sink.mock.calls.map(([line]) => String(line))),
  };
}

it("stores one bounded HTTP refusal per invocation without duplicating completion logs", async () => {
  const logs = observeLogs();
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
  const records = logs.operational();
  expect(records).toHaveLength(2);
  for (const record of records) {
    expect(record).toMatchObject({
      data: {
        event: "workdown.command",
        callPath: "web",
        gate: "input",
        level: "warn",
        statusCode: 400,
        outcome: "refused",
        durationMs: expect.any(Number),
        correlationId: expect.any(String),
      },
    });
    expect(record).not.toHaveProperty("data.method");
    expect(record).not.toHaveProperty("data.rpcErrorCode");
  }
  const ids = records.map((record) => {
    const data = events.readLogEvent("operational", record)?.data;
    return data && "correlationId" in data ? data.correlationId : undefined;
  });
  expect(new Set(ids).size).toBe(2);
  expect(JSON.stringify([...records, ...logs.consoleLines()])).not.toContain(
    secret,
  );
  expect(logs.consoleLines().join("\n")).not.toContain("workdown.rpc.");
});

it("stores an HTTP failure separately from an RPC error", async () => {
  const logs = observeLogs();
  const response = await harness(runSync, "invalid-site").request({
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "rpc.discover" }),
  });
  expect(response.statusCode).toBe(503);
  expect(logs.operational()).toEqual([
    expect.objectContaining({
      data: expect.objectContaining({
        event: "workdown.command",
        gate: "installation",
        level: "error",
        outcome: "failed",
        statusCode: 503,
      }),
    }),
  ]);
  expect(logs.operational()[0]).not.toHaveProperty("data.rpcErrorCode");
});

it("stores success and RPC outcomes over HTTP 200 without logging private content", async () => {
  const logs = observeLogs();
  const requestIds: unknown[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/myself")) {
      requestIds.push(getLogContext()["requestId"]);
      return Response.json({
        accountId: "private-account",
        active: true,
        accountType: "atlassian",
      });
    }
    return Response.json({
      permissions: { ADMINISTER: { havePermission: true } },
    });
  });
  for (const [method, params, expectedCode] of [
    ["rpc.discover", {}, undefined],
    ["private-unknown-method", {}, -32601],
    ["document.get", { connection: "not-active", document: "unknown" }, -32012],
    ["webhooks.get", { connection: "not-active" }, -32000],
  ] as const) {
    const call = harness().call(method, params, { id: "private-id" });
    if (expectedCode === undefined) await success(call);
    else
      expect(await failure(call)).toMatchObject({
        kind: "rpc",
        code: expectedCode,
      });
  }
  const records = logs.operational();
  expect(records).toMatchObject([
    { data: { method: "rpc.discover", outcome: "succeeded", level: "info" } },
    {
      data: {
        gate: "binding",
        outcome: "refused",
        level: "warn",
        rpcErrorCode: -32601,
      },
    },
    {
      data: {
        method: "document.get",
        outcome: "failed",
        level: "error",
        rpcErrorCode: -32012,
      },
    },
    {
      data: {
        method: "webhooks.get",
        outcome: "failed",
        level: "error",
        rpcErrorCode: -32000,
      },
    },
  ]);
  expect(records[0]).not.toHaveProperty("data.rpcErrorCode");
  expect(records[1]).not.toHaveProperty("data.method");
  for (const record of records) {
    expect(record).toMatchObject({
      data: {
        event: "workdown.command",
        callPath: "web",
        statusCode: 200,
        durationMs: expect.any(Number),
      },
    });
  }
  expect(requestIds).toEqual(records.map(() => expect.any(String)));
  expect(new Set(requestIds).size).toBe(records.length);
  const output = JSON.stringify([...records, ...logs.consoleLines()]);
  for (const value of [
    "private-account",
    "private-id",
    "private-unknown-method",
    "dGVzdDpmYWtl",
    "openrpc",
    "private storage detail",
    "private error detail",
    "-32099",
  ])
    expect(output).not.toContain(value);
});

it("stores a web failure without a status when response serialization throws", async () => {
  const logs = observeLogs();
  vi.stubGlobal("fetch", async () =>
    Response.json({
      accountId: "actor",
      active: true,
      accountType: "atlassian",
    }),
  );
  const stringify = JSON.stringify;
  const id = "serialization-fixture";
  const body = stringify({
    jsonrpc: "2.0",
    id,
    method: "rpc.discover",
    params: {},
  });
  vi.spyOn(JSON, "stringify").mockImplementation((value, ...args) => {
    if (value?.id === id && "result" in value)
      throw Error("fixture serialization");
    return stringify(value, ...args);
  });
  await expect(harness().request({ body })).rejects.toThrow(
    "fixture serialization",
  );
  expect(logs.operational()).toMatchObject([
    {
      data: {
        event: "workdown.command",
        callPath: "web",
        method: "rpc.discover",
        outcome: "failed",
        level: "error",
      },
    },
  ]);
  const [record] = logs.operational();
  for (const field of ["statusCode", "rpcErrorCode", "gate"]) {
    expect(record).not.toHaveProperty(`data.${field}`);
  }
});

it("returns the original response when the observation logger throws", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      accountId: "actor",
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
