import { err, ok } from "@forge-ahead/errors";
import { beforeEach, expect, it, vi } from "vitest";
import * as resolver from "../../src/exchange/bug-sharing-resolver";
import { audit } from "../../src/logging/audit";
import type { invokeCommand } from "../../src/rpc";

const read = vi.hoisted(() => vi.fn());
vi.mock("@forge/api", () => ({
  default: { asUser: () => ({ requestJira: read }) },
  assumeTrustedRoute: (path: string) => path,
  getAppContext: () => ({
    installationAri: { installationId: "installation" },
    environmentAri: { environmentId: "environment" },
  }),
}));

const cloudId = "00000000-0000-4000-8000-000000000001";
const accountId = "project-admin";
const installContext = `ari:cloud:jira::site/${cloudId}`;
const context = {
  cloudId,
  accountId,
  installContext,
  extension: { project: { id: "10001" } },
};
it("validates settings updates through the production Forge handler", async () => {
  await expect(
    resolver.handler(
      { call: { functionKey: "bugSharing.set", payload: {} }, context },
      { installContext, principal: { accountId } },
    ),
  ).resolves.toEqual({ ok: false, code: -32602 });
});

const invoke = vi.fn<typeof invokeCommand>();
const call = (functionKey: string, payload: unknown) =>
  resolver.createBugSharingResolver(invoke)(
    { call: { functionKey, payload }, context },
    { installContext, principal: { accountId } },
  );

beforeEach(() => {
  invoke.mockReset();
  read
    .mockReset()
    .mockImplementation(async () =>
      Response.json({ accountId, active: true, accountType: "atlassian" }),
    );
});

it("runs the Command with the Forge project ID and audits the verified account", async () => {
  const result = { projectId: "10001", connectionId: null, connections: [] };
  const publish = vi.spyOn(audit, "publish").mockResolvedValue(undefined);
  try {
    invoke.mockImplementation(async (method, _params, _context, session) => {
      await session?.emit("attempt", "started", method);
      await session?.emit("outcome", "succeeded", method);
      return ok(result);
    });
    await expect(
      call("bugSharing.get", { projectId: "99999" }),
    ).resolves.toEqual({
      ok: true,
      result,
    });
    expect(invoke).toHaveBeenCalledWith(
      "bugSharing.get",
      { projectId: "10001" },
      expect.objectContaining({
        installation: expect.objectContaining({ cloudId }),
        principal: expect.objectContaining({ accountId }),
      }),
      expect.any(Object),
      { reader: expect.any(Function), callPath: "resolver" },
    );
    const events = publish.mock.calls.map(([event]) => event);
    expect(events).toHaveLength(2);
    expect(events.map(({ data }) => data)).toMatchObject([
      {
        accountId,
        method: "bugSharing.get",
        correlationId: expect.any(String),
      },
      {
        accountId,
        method: "bugSharing.get",
        correlationId: events[0]?.data.correlationId,
      },
    ]);
  } finally {
    publish.mockRestore();
  }
});

it("returns only the Command error code for a failed settings update", async () => {
  invoke.mockResolvedValue(
    err({
      kind: "connection-unavailable",
      code: -32010,
      message: "not available",
    }),
  );
  await expect(
    call("bugSharing.set", { connectionId: "connection" }),
  ).resolves.toEqual({
    ok: false,
    code: -32010,
  });
});

it("does not run the Command if the Jira account differs from the Forge account", async () => {
  read.mockResolvedValue(
    Response.json({
      accountId: "other",
      active: true,
      accountType: "atlassian",
    }),
  );
  await expect(call("bugSharing.get", {})).resolves.toEqual({
    ok: false,
    code: -32001,
  });
  expect(invoke).not.toHaveBeenCalled();
});
