import "../logging/audit-runtime";
import * as forge from "@forge/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import document from "../../src/rpc/openrpc.json";

afterEach(() => vi.unstubAllGlobals());

// Peer Connection storage is outside these webtrigger tests: no Connection exists.
vi.mock("../../src/peer-connection/connection-storage", async (original) => ({
  ...(await original<
    typeof import("../../src/peer-connection/connection-storage")
  >()),
  readLifecycle: async () => undefined,
}));

import { runAsync, runSync } from "../../src/index";

const context = {
  installContext: "ari:cloud:jira::site/00000000-0000-4000-8000-000000000001",
};

describe.each([runSync, runAsync])("authenticated webtrigger", (handler) => {
  it.each(["STAGING", "PRODUCTION", undefined] as const)(
    "rejects Basic auth without contacting Jira in %s",
    async (environmentType) => {
      const runtime = forge.getAppContext();
      const lookup = vi.spyOn(forge, "getAppContext").mockImplementation(() => {
        if (environmentType === undefined)
          throw new Error("Context unavailable");
        return { ...runtime, environmentType };
      });
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      try {
        const response = await handler(
          {
            method: "POST",
            headers: {
              "Content-Type": ["application/json"],
              Authorization: ["Basic dGVzdDpmYWtl"],
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "rpc.discover",
            }),
          },
          context,
        );
        expect(response.statusCode).toBe(403);
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        lookup.mockRestore();
      }
    },
  );

  it.each(["document.get", "publication.status"])(
    "admits an authenticated destination reader for %s without Jira admin permission",
    async (method) => {
      vi.stubGlobal("fetch", async (url: string) => {
        if (url.endsWith("/myself"))
          return Response.json({
            accountId: "reader",
            active: true,
            accountType: "atlassian",
          });
        throw new Error(
          "A destination read must not request source or admin permissions",
        );
      });
      const response = await handler(
        {
          method: "POST",
          headers: {
            "Content-Type": ["application/json"],
            Authorization: ["Basic dGVzdDpmYWtl"],
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method,
            params: { connection: "not-active", document: "unknown" },
          }),
        },
        context,
      );
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body).error).toEqual({
        code: -32010,
        message: "Connection unavailable",
      });
    },
  );
  it.each(["DEMO-42", "10042"])(
    "rechecks Project Admin authority for start using %s",
    async (issue) => {
      let checked = false;
      vi.stubGlobal("fetch", async (url: string) => {
        if (url.endsWith("/myself"))
          return Response.json({
            accountId: "reader",
            active: true,
            accountType: "atlassian",
          });
        if (url.includes("/mypermissions?")) {
          const query = new URL(url).searchParams;
          expect(query.get("permissions")).toBe("ADMINISTER_PROJECTS");
          expect(query.get(issue === "10042" ? "issueId" : "issueKey")).toBe(
            issue,
          );
          checked = true;
          return Response.json({
            permissions: { ADMINISTER_PROJECTS: { havePermission: false } },
          });
        }
        throw new Error("Unauthorized start must not export or persist");
      });
      const response = await handler(
        {
          method: "POST",
          headers: {
            "Content-Type": ["application/json"],
            Authorization: ["Basic dGVzdDpmYWtl"],
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "exchange.start",
            params: {
              connection: "development-loopback",
              profile: "jira-epic",
              issue,
            },
          }),
        },
        context,
      );
      expect(checked).toBe(true);
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body).error).toEqual({
        code: -32001,
        message: "Forbidden",
      });
    },
  );
  it("rejects non-POST transport requests", async () => {
    const response = await handler({ method: "GET" }, context);
    expect(response.statusCode).toBe(405);
  });

  it.each([true, false])(
    "admits discovery only for Jira administrators (%s)",
    async (admin) => {
      vi.stubGlobal("fetch", async (url: string) => {
        if (url.endsWith("/myself"))
          return Response.json({
            accountId: "test-user",
            active: true,
            accountType: "atlassian",
          });
        if (url.includes("/mypermissions?"))
          return Response.json({
            permissions: { ADMINISTER: { havePermission: admin } },
          });
        throw new Error("Unexpected Jira request");
      });
      const response = await handler(
        {
          method: "POST",
          headers: {
            "Content-Type": ["application/json"],
            Authorization: ["Basic dGVzdDpmYWtl"],
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "rpc.discover",
            params: {},
          }),
        },
        context,
      );
      expect(response.statusCode).toBe(admin ? 200 : 403);
      if (admin)
        expect(JSON.parse(response.body).result).toEqual({
          ...document,
          methods: document.methods.map(
            ({ "x-forge-ahead": _policy, examples: _examples, ...method }) =>
              method,
          ),
        });
    },
  );

  it.each([401, 403, 429, 500])(
    "fails closed when Jira identity returns %s",
    async (status) => {
      vi.stubGlobal("fetch", async () => Response.json({}, { status }));
      const response = await handler(
        {
          method: "POST",
          headers: {
            "Content-Type": ["application/json"],
            Authorization: ["Basic dGVzdDpmYWtl"],
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "rpc.discover",
            params: {},
          }),
        },
        context,
      );
      expect(response.statusCode).toBe(
        status === 401 ? 401 : status === 403 ? 403 : 503,
      );
      expect(response.body).not.toContain("workdown.export");
    },
  );
  it("does not accept installation identity from the HTTP request", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const response = await handler(
      {
        method: "POST",
        headers: {
          "Content-Type": ["application/json"],
          Authorization: ["Basic dGVzdDpmYWtl"],
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "rpc.discover",
          params: {},
        }),
      },
      {},
    );
    expect(response.statusCode).toBe(503);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("rejects discovery without credentials", async () => {
    const response = await handler(
      {
        method: "POST",
        headers: { "Content-Type": ["application/json"] },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "rpc.discover",
          params: {},
        }),
      },
      context,
    );
    expect(response.statusCode).toBe(401);
    expect(response.body).not.toContain("workdown.export");
  });
});
