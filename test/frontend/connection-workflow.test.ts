import { expect, it, vi } from "vitest";
import {
  createConnectionWorkflow,
  type PeerCall,
} from "../../src/frontend/connection-workflow";

const site = { cloudId: "cloud", environmentId: "environment" };
const row = {
  connectionId: "first",
  peer: site,
  direction: "incoming",
  state: "pending",
};
const success = <T>(result: T) => ({ ok: true as const, result });

it("serializes invitation authorization and keeps the bundle only until dismissal", async () => {
  const bundle = { bootstrapSecret: "synthetic-one-time-material" };
  const call = vi.fn(async (method: string, _params: unknown) =>
    method === "connections.invite"
      ? success(bundle)
      : success({ connections: [] }),
  );
  const writeClipboard = vi.fn(async (_value: string) => {});
  const workflow = createConnectionWorkflow({
    call: call as PeerCall,
    writeClipboard,
  });
  await workflow.refresh();
  workflow.add();
  workflow.choose("send");
  workflow.next();
  expect(workflow.authorize()).toBeUndefined();
  workflow.setCloudId(" cloud ");
  workflow.setEnvironmentId(" environment ");
  const authorizing = workflow.authorize();
  expect(workflow.authorize()).toBeUndefined();
  workflow.close();
  await authorizing;
  expect(
    call.mock.calls.filter(([method]) => method === "connections.invite"),
  ).toEqual([["connections.invite", { destination: site }]]);
  expect(workflow.getSnapshot().step).toBe("copy");
  expect(JSON.stringify(workflow.getSnapshot())).not.toContain(
    bundle.bootstrapSecret,
  );
  await workflow.copyInvitation();
  expect(writeClipboard).toHaveBeenCalledWith(JSON.stringify(bundle));
  workflow.close();
  expect(workflow.copyInvitation()).toBeUndefined();
  expect(writeClipboard).toHaveBeenCalledTimes(1);
});

it("requires confirmation and reconciles the list after an uncertain revocation", async () => {
  let revoked = false;
  const call = vi.fn(async (method: string, _params: unknown) => {
    if (method === "connections.revoke") {
      revoked = true;
      return { ok: false, code: -32603 };
    }
    return success({
      connections: [{ ...row, state: revoked ? "revoked" : "pending" }],
    });
  });
  const workflow = createConnectionWorkflow({
    call: call as PeerCall,
    writeClipboard: vi.fn(),
  });
  await workflow.refresh();
  expect(workflow.confirmRevoke()).toBeUndefined();
  workflow.requestRevoke(row.connectionId);
  workflow.cancelRevoke();
  expect(workflow.confirmRevoke()).toBeUndefined();
  workflow.requestRevoke(row.connectionId);
  expect(workflow.accept(row.connectionId)).toBeUndefined();
  await workflow.confirmRevoke();
  expect(call.mock.calls.slice(2)).toEqual([
    ["connections.revoke", { connectionId: row.connectionId }],
    ["connections.list", {}],
  ]);
  expect(workflow.getSnapshot()).toMatchObject({
    confirmId: undefined,
    rowError:
      "Could not confirm revocation. Check the list before trying again.",
    page: { connections: [{ state: "revoked" }] },
  });
});

it("retains existing rows and retries the same continuation after a failed page", async () => {
  let attempts = 0;
  const call = vi.fn(async (method: string, params: { cursor?: string }) => {
    if (method === "connections.siteDetails") return success(site);
    if (!params.cursor)
      return success({ connections: [row], nextCursor: "continuation" });
    if (++attempts === 1) return { ok: false, code: -32603 };
    return success({
      connections: [{ ...row, connectionId: "second", state: "revoked" }],
    });
  });
  const workflow = createConnectionWorkflow({
    call: call as PeerCall,
    writeClipboard: vi.fn(),
  });
  await workflow.refresh();
  await workflow.loadMore();
  expect(workflow.getSnapshot()).toMatchObject({
    listError: "Could not load Peer Connections. Try refreshing.",
    page: { connections: [row], nextCursor: "continuation" },
  });
  expect(workflow.accept(row.connectionId)).toBeUndefined();
  await workflow.loadMore();
  expect(
    workflow
      .getSnapshot()
      .page?.connections.map(({ connectionId }) => connectionId),
  ).toEqual(["first", "second"]);
  expect(call.mock.calls.filter(([, params]) => params.cursor)).toEqual([
    ["connections.list", { cursor: "continuation" }],
    ["connections.list", { cursor: "continuation" }],
  ]);
});
