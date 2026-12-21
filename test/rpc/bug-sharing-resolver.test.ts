import { expect, it, vi } from "vitest";
import { handler } from "../../src/exchange/bug-sharing-resolver";

const read = vi.hoisted(() => vi.fn());
vi.mock("@forge/api", () => ({
  default: { asUser: () => ({ requestJira: read }) },
  assumeTrustedRoute: (path: string) => path,
}));
vi.mock("../../src/logging/audit", async (original) => ({
  ...(await original<object>()),
  bridgeAudit: () => ({ emit: async () => {} }),
}));
vi.mock("@forge/kvs", async (original) => ({
  ...(await original<typeof import("@forge/kvs")>()),
  kvs: { get: async () => undefined, query: () => query },
}));
const query = {
  where: () => query,
  limit: () => query,
  getMany: async () => ({ results: [] }),
};
const cloudId = "00000000-0000-4000-8000-000000000001";
const accountId = "project-admin";
const installContext = `ari:cloud:jira::site/${cloudId}`;
const context = {
  cloudId,
  accountId,
  installContext,
  extension: { project: { id: "10001" } },
};
const readSettings = () =>
  handler(
    {
      call: { functionKey: "bugSharing.get", payload: { projectId: "99999" } },
      context,
    },
    { installContext, principal: { accountId } },
  );

it("uses the Forge project ID instead of a browser-supplied project ID", async () => {
  read.mockReset().mockImplementation(async (path: string) => {
    if (path === "/rest/api/3/myself")
      return Response.json({
        accountId,
        active: true,
        accountType: "atlassian",
      });
    if (
      path ===
      "/rest/api/3/mypermissions?permissions=ADMINISTER_PROJECTS&projectId=10001"
    )
      return Response.json({
        permissions: { ADMINISTER_PROJECTS: { havePermission: true } },
      });
    throw new Error(`Unexpected Jira path: ${path}`);
  });
  await expect(readSettings()).resolves.toEqual({
    ok: true,
    result: { projectId: "10001", connectionId: null, connections: [] },
  });
});
