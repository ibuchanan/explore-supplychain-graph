import { expect, it, vi } from "vitest";

const read = vi.hoisted(() => vi.fn());
const publish = vi.hoisted(() => vi.fn());
const invite = vi.hoisted(() => vi.fn());
vi.mock("@forge/api", () => ({
  default: { asUser: () => ({ requestJira: read }) },
  assumeTrustedRoute: (path: string) => path,
  getAppContext: () => ({ environmentAri: { environmentId } }),
}));
vi.mock("../../src/logging/log-events", async (original) => ({
  ...(await original<object>()),
  runtimeIdentity: () => ({
    installationId: cloudId,
    environment: "development",
  }),
  persistEvent: publish,
}));
vi.mock("../../src/peer-connection/connection-commands", () => ({
  connectionCommands: { invite },
}));

import { handler } from "../../src/logging/log-resolver";

const cloudId = "00000000-0000-4000-8000-000000000001";
const environmentId = "00000000-0000-4000-8000-000000000002";
const context = {
  accountId: "site-admin",
  cloudId,
  installContext: `ari:cloud:jira::site/${cloudId}`,
};
const invoke = (functionKey: string, payload: unknown) =>
  handler(
    { call: { functionKey, payload }, context },
    {
      installContext: context.installContext,
      principal: { accountId: context.accountId },
    },
  );

it("does not run an invitation Command for a caller without current Site Admin permission", async () => {
  read.mockImplementation(async (path: string) =>
    Response.json(
      path.endsWith("myself")
        ? {
            accountId: context.accountId,
            active: true,
            accountType: "atlassian",
          }
        : { permissions: { ADMINISTER: { havePermission: false } } },
    ),
  );
  await expect(
    invoke("connections.invite", { destination: { cloudId, environmentId } }),
  ).resolves.toEqual({ ok: false, code: -32001 });
  expect(invite).not.toHaveBeenCalled();
});

it("fails closed if the critical invitation attempt cannot be persisted", async () => {
  read.mockImplementation(async (path: string) =>
    Response.json(
      path.endsWith("myself")
        ? {
            accountId: context.accountId,
            active: true,
            accountType: "atlassian",
          }
        : { permissions: { ADMINISTER: { havePermission: true } } },
    ),
  );
  publish.mockRejectedValue(new Error("unavailable"));
  const destination = {
    cloudId: "00000000-0000-4000-8000-000000000004",
    environmentId,
  };
  expect(await invoke("connections.invite", { destination })).toMatchObject({
    ok: false,
  });
  expect(invite).not.toHaveBeenCalled();
  expect(publish).toHaveBeenCalledWith(
    "audit",
    expect.objectContaining({
      type: "com.forge-ahead.rpc.attempt",
      data: expect.objectContaining({
        accountId: context.accountId,
        method: "connections.invite",
      }),
    }),
  );
  expect(JSON.stringify(publish.mock.calls)).not.toContain(destination.cloudId);
});

it("returns site details from Forge, not from caller-supplied values", async () => {
  read.mockImplementation(async (path: string) =>
    Response.json(
      path.endsWith("myself")
        ? {
            accountId: context.accountId,
            active: true,
            accountType: "atlassian",
          }
        : { permissions: { ADMINISTER: { havePermission: true } } },
    ),
  );
  await expect(
    invoke("connections.siteDetails", {
      cloudId: "untrusted",
      environmentId: "untrusted",
    }),
  ).resolves.toEqual({
    ok: true,
    result: { cloudId, environmentId },
  });
});
