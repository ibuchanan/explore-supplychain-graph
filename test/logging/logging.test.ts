import { afterEach, expect, it, vi } from "vitest";
import "./audit-runtime";
import { runAsync, runSync } from "../../src/index";

vi.mock("../../src/peer-connection/connection-storage", async (original) => ({
  ...(await original<
    typeof import("../../src/peer-connection/connection-storage")
  >()),
  readLifecycle: async () => {
    throw new Error("private storage detail");
  },
}));

const context = {
  installContext: "ari:cloud:jira::site/00000000-0000-4000-8000-000000000001",
};
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("logs bounded failure metadata without request content and isolates invocation context", async () => {
  const output = vi.spyOn(console, "warn").mockImplementation(() => {});
  const secret = "private-request-content";
  const responses = await Promise.all(
    [runSync, runAsync].map((handler) =>
      handler(
        {
          method: "POST",
          headers: {
            "Content-Type": ["application/json"],
            Authorization: [`Basic ${secret}`],
          },
          body: secret,
          queryParameters: { private: [secret] },
        },
        context,
      ),
    ),
  );
  expect(responses.map((response) => response.statusCode)).toEqual([400, 400]);
  const records = output.mock.calls.map(([line]) => JSON.parse(String(line)));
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
  expect(JSON.stringify(records)).not.toContain(secret);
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
    const response = await runSync(
      {
        method: "POST",
        headers: {
          "Content-Type": ["application/json"],
          Authorization: ["Basic dGVzdDpmYWtl"],
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "private-id",
          method,
          params,
        }),
      },
      context,
    );
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body).error?.code).toBe(expectedCode);
  }
  const records = [info, warn, error].map((sink) => {
    expect(sink).toHaveBeenCalledTimes(1);
    return JSON.parse(String(sink.mock.calls[0]?.[0]));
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
    expect(JSON.stringify(records)).not.toContain(value);
});
