import { readFileSync } from "node:fs";
import {
  createReviewedDispatcher,
  publishedDocument,
  type UserReader,
} from "@forge-ahead/rpc";
import { describe, expect, it, vi } from "vitest";
import { authorityReader } from "../../src/adapters/jira/jira";
import { logger } from "../../src/logging/logging";
import {
  dispatch as dispatchCommand,
  loggedReader,
  options,
} from "../../src/rpc";

import contract from "../../src/rpc/openrpc.json";
import { admittedInstallation, authorization } from "../support/installation";
import { validateOpenRpc } from "./openrpc";

const { invoke: invokeCommand } = createReviewedDispatcher(options);
const document = publishedDocument(contract);

const dispatch = (request: unknown) =>
  dispatchCommand(request, {
    installation: admittedInstallation,
    principal: { accountId: "reader", authorization },
    callPath: "web",
  });

describe("docs.read", () => {
  const read = (params: unknown) =>
    dispatch({ jsonrpc: "2.0", id: 1, method: "docs.read", params });

  it("returns the entire bundled file as a JSON-RPC string result", async () => {
    const path = "docs/how-to/evaluate-a-shared-workdown-artifact.md";
    await expect(read({ path })).resolves.toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: readFileSync(path, "utf8"),
    });
  });

  it.each(["docs/missing.md", "README.md", "docs/../README.md", "constructor"])(
    "does not read paths outside the snapshot: %s",
    async (path) => {
      await expect(read({ path })).resolves.toMatchObject({
        error: { code: -32020 },
      });
    },
  );

  it("rejects missing or extra arguments", async () => {
    for (const params of [
      {},
      { path: "docs/reference/reference.md", url: "x" },
    ])
      await expect(read(params)).resolves.toMatchObject({
        error: { code: -32602 },
      });
  });
});

describe("discovery dispatcher", () => {
  it("serves a document valid against the standard OpenRPC meta-schema", async () => {
    const response = await dispatch({
      jsonrpc: "2.0",
      id: 1,
      method: "rpc.discover",
      params: {},
    });
    expect("result" in response).toBe(true);
    if (!("result" in response)) throw new Error("Discovery failed");
    expect(
      validateOpenRpc(response.result),
      JSON.stringify(validateOpenRpc.errors),
    ).toBe(true);
    expect(response.result).toEqual(document);
  });

  it("rejects unexpected discovery parameters", async () => {
    await expect(
      dispatch({
        jsonrpc: "2.0",
        id: 4,
        method: "rpc.discover",
        params: { accountId: "untrusted" },
      }),
    ).resolves.toEqual({
      jsonrpc: "2.0",
      id: 4,
      error: { code: -32602, message: "Invalid params" },
    });
  });

  it("returns parse-error for invalid JSON", async () => {
    await expect(dispatch("{")).resolves.toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    });
  });

  it("returns method-not-found for an unknown method", async () => {
    await expect(
      dispatch({
        jsonrpc: "2.0",
        id: 2,
        method: "nonexistent.method",
        params: {},
      }),
    ).resolves.toEqual({
      jsonrpc: "2.0",
      id: 2,
      error: { code: -32601, message: "Method not found" },
    });
  });

  it("returns invalid-request for a malformed request", async () => {
    await expect(
      dispatch({ jsonrpc: "1.0", id: 3, method: "rpc.discover", params: {} }),
    ).resolves.toEqual({
      jsonrpc: "2.0",
      id: 3,
      error: { code: -32600, message: "Invalid request" },
    });
  });
  it("exposes every reviewed web Command in its reviewed execution mode", async () => {
    const reviewed = contract.methods.filter((method) =>
      method["x-forge-ahead"]?.callPath.includes("web"),
    );
    expect(reviewed).toHaveLength(contract.methods.length);

    const notFound = [];
    for (const { name } of reviewed) {
      // Unselected Commands, or a mode that differs from the review, are not found.
      const response = await dispatch({
        jsonrpc: "2.0",
        id: name,
        method: name,
        params: { unexpected: true },
      });
      if ((response as { error?: { code: number } }).error?.code === -32601)
        notFound.push(name);
    }
    expect(notFound).toEqual([]);
  });

  it("declares which Forge routes reach each Command", () => {
    expect(
      Object.fromEntries(
        contract.methods.map(({ name, "x-forge-ahead": reviewed }) => [
          name,
          reviewed?.callPath,
        ]),
      ),
    ).toEqual({
      "workdown.export": ["web", "action"],
      "docs.read": ["web", "action"],
      "exchange.start": ["web"],
      "document.get": ["web", "resolver", "action"],
      "exchange.status": ["web", "action"],
      "publication.status": ["web", "action"],
      "logs.list": ["web", "resolver", "action"],
      "connections.invite": ["web", "resolver"],
      "connections.import": ["web", "resolver"],
      "connections.list": ["web", "resolver", "action"],
      "connections.accept": ["web", "resolver"],
      "connections.revoke": ["web", "resolver"],
      "webhooks.set": ["web", "resolver"],
      "webhooks.get": ["web", "resolver"],
      "bugSharing.set": ["web", "resolver"],
      "bugSharing.get": ["web", "resolver"],
    });
  });

  it("reaches each Command only through the routes its contract declares", async () => {
    const mismatched = [];
    for (const { name, "x-forge-ahead": reviewed } of contract.methods)
      for (const callPath of ["resolver", "action"] as const) {
        const declared = reviewed?.callPath.includes(callPath) ?? false;
        const result = await invokeCommand(
          name as Parameters<typeof invokeCommand>[0],
          { unexpected: true },
          {
            installation: admittedInstallation,
            principal: { accountId: "reader", authorization },
            callPath,
          },
          undefined,
          { callPath },
        );
        // Undeclared routes are refused as not found before any other gate.
        const notFound = result.isErr() && result.error.code === -32601;
        if (notFound === declared) mismatched.push(`${callPath}:${name}`);
      }
    expect(mismatched).toEqual([]);
  });

  it("serves the application contract, which does not list discovery itself", async () => {
    const response = await dispatch({
      jsonrpc: "2.0",
      id: "discovery",
      method: "rpc.discover",
      params: {},
    });

    expect(response).toEqual({
      jsonrpc: "2.0",
      id: "discovery",
      result: document,
    });
    expect(document.methods.map((method) => method.name)).toEqual([
      "workdown.export",
      "docs.read",
      "exchange.start",
      "document.get",
      "exchange.status",
      "publication.status",
      "logs.list",
      "connections.invite",
      "connections.import",
      "connections.list",
      "connections.accept",
      "connections.revoke",
      "webhooks.set",
      "webhooks.get",
      "bugSharing.set",
      "bugSharing.get",
    ]);
  });
});

describe("critical Commands on direct dispatch", () => {
  const asSiteAdmin = (method: string) =>
    dispatchCommand(
      { jsonrpc: "2.0", id: 1, method, params: { unexpected: true } },
      {
        installation: admittedInstallation,
        principal: {
          accountId: "site-admin",
          authorization,
        },
        callPath: "web",
      },
      undefined,
      // The jira:administer Authority reads the caller's global permission.
      {
        reader: async () => ({
          status: 200,
          body: { permissions: { ADMINISTER: { havePermission: true } } },
        }),
      },
    );

  // Invalid params reach validation only after the critical attempt gate, so
  // internal-error rather than invalid-params shows the gate refused to run.
  it.each([
    "connections.invite",
    "connections.import",
    "connections.accept",
    "connections.revoke",
    "webhooks.set",
  ])(
    "does not run %s without an acknowledged audit attempt",
    async (method) => {
      await expect(asSiteAdmin(method)).resolves.toMatchObject({
        error: { code: -32603 },
      });
    },
  );

  it("still validates a standard Command for the same caller", async () => {
    await expect(asSiteAdmin("connections.list")).resolves.toMatchObject({
      error: { code: -32602 },
    });
  });
});

describe("Site Admin Authority on in-process invocation", () => {
  const context = {
    installation: admittedInstallation,
    principal: { accountId: "caller", authorization },
    callPath: "web" as const,
  };
  const list = (options?: { reader: UserReader }) =>
    invokeCommand("connections.list", {}, context, undefined, {
      callPath: "resolver",
      ...(options?.reader ? { reader: loggedReader(options.reader) } : {}),
    });
  const permission = (havePermission: unknown) => async () => ({
    status: 200,
    body: { permissions: { ADMINISTER: { havePermission } } },
  });

  it("fails closed when no caller reader is bound", async () => {
    const result = await list();
    expect(result.isErr() && result.error.code).toBe(-32001);
  });

  it("denies a caller without Jira global ADMINISTER", async () => {
    const result = await list({ reader: permission(false) });
    expect(result.isErr() && result.error.code).toBe(-32001);
  });

  it("denies and logs when the permission read is unavailable", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const result = await list({
        reader: async () => ({ status: 503, body: undefined }),
      });
      expect(result.isErr() && result.error.code).toBe(-32001);
      expect(warn).toHaveBeenCalledWith(
        { stage: "authorization", reason: "unavailable" },
        "workdown.site-admin",
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe("authorityReader", () => {
  it("reads only Jira platform paths", async () => {
    const read = vi.fn();
    const reader = authorityReader(admittedInstallation, read);
    await expect(reader("/wiki/rest/api/user/current")).rejects.toThrow(
      "Unsupported product path",
    );
    expect(read).not.toHaveBeenCalled();
  });

  it("rejects noncanonical Jira paths before reading", async () => {
    const read = vi.fn(async () => Response.json({}));
    const reader = authorityReader(admittedInstallation, read);
    for (const path of [
      "/rest/api/3//myself",
      "/rest/api/3/issue\\detail",
      "/rest/api/3/issue/../myself",
      "/rest/api/3/issue/%2e%2E/myself",
    ]) {
      await expect(reader(path)).rejects.toThrow("Unsupported product path");
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("returns the body only for a successful read", async () => {
    const body = { permissions: { ADMINISTER: { havePermission: true } } };
    const read = vi.fn(async (path: string) =>
      path === "mypermissions?permissions=ADMINISTER"
        ? Response.json(body)
        : Response.json({ secret: true }, { status: 403 }),
    );
    const reader = authorityReader(admittedInstallation, read);
    await expect(
      reader("/rest/api/3/mypermissions?permissions=ADMINISTER"),
    ).resolves.toEqual({ status: 200, body });
    await expect(reader("/rest/api/3/myself")).resolves.toEqual({
      status: 403,
      body: undefined,
    });
  });
});
