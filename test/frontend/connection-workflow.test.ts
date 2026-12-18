import { expect, it, vi } from "vitest";
import {
  createConnectionWorkflow,
  nextStep,
  type PeerCall,
} from "../../src/frontend/connection-workflow";

const site = {
  cloudId: "00000000-0000-4000-8000-000000000001",
  environmentId: "00000000-0000-4000-8000-000000000002",
};
const row = {
  connectionId: "first",
  peer: site,
  direction: "incoming",
  state: "pending",
};
const success = <T>(result: T) => ({ ok: true as const, result });

it("asks the admin to check for a pending outgoing row when saving is unconfirmed", async () => {
  const call = vi.fn(async (method: string) =>
    method === "connections.invite"
      ? { ok: false, code: -32603 }
      : success({ connections: [] }),
  );
  const workflow = createConnectionWorkflow({ call: call as PeerCall });
  await workflow.refresh();
  workflow.add();
  workflow.choose("send");
  workflow.setCloudId(site.cloudId);
  workflow.setEnvironmentId(site.environmentId);
  await workflow.authorize();

  expect(workflow.getSnapshot().actionError).toMatch(
    /could not confirm whether the invitation was saved.*pending outgoing row before retrying/,
  );
});

it("serializes invitation authorization and keeps the bundle only until dismissal", async () => {
  const bundle = { bootstrapSecret: "synthetic-one-time-material" };
  const call = vi.fn(async (method: string, _params: unknown) =>
    method === "connections.invite"
      ? success(bundle)
      : success({ connections: [] }),
  );
  const workflow = createConnectionWorkflow({ call: call as PeerCall });
  await workflow.refresh();
  workflow.add();
  workflow.choose("send");
  expect(workflow.authorize()).toBeUndefined();
  workflow.setCloudId(` ${site.cloudId} `);
  workflow.setEnvironmentId(` ${site.environmentId} `);
  const authorizing = workflow.authorize();
  expect(workflow.authorize()).toBeUndefined();
  workflow.close();
  await authorizing;
  expect(
    call.mock.calls.filter(([method]) => method === "connections.invite"),
  ).toEqual([["connections.invite", { destination: site }]]);
  expect(workflow.getSnapshot().step).toBe("share");
  // Forge UI Kit cannot write to the clipboard, so the admin copies the
  // invitation by hand from a read-only field while the wizard is open.
  expect(workflow.getSnapshot().invitationText).toBe(JSON.stringify(bundle));
  workflow.close();
  expect(workflow.getSnapshot().invitationText).toBe("");
  expect(JSON.stringify(workflow.getSnapshot())).not.toContain(
    bundle.bootstrapSecret,
  );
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

it("names which destination ID is invalid and blocks authorization", async () => {
  const call = vi.fn(async () => success({ connections: [] }));
  const workflow = createConnectionWorkflow({
    call: call as PeerCall,
  });
  await workflow.refresh();
  workflow.add();
  workflow.choose("send");
  workflow.setCloudId("https://www.loom.com/share/abc");
  workflow.setEnvironmentId(site.environmentId);
  const snapshot = workflow.getSnapshot();
  expect(snapshot.cloudIdError).toMatch(/Jira cloud ID must be a UUID.*URL/);
  expect(snapshot.environmentIdError).toBe("");
  expect(snapshot.canAuthorize).toBe(false);
  workflow.setCloudId(site.cloudId);
  expect(workflow.getSnapshot().cloudIdError).toBe("");
  expect(workflow.getSnapshot().canAuthorize).toBe(true);
});

it.each([
  [
    { direction: "outgoing", state: "pending" },
    /Waiting for the Destination Site Admin to import and accept/,
  ],
  [
    { direction: "outgoing", state: "pending", invitationExpired: true },
    /Revoke this row and create a new invitation/,
  ],
  [
    { direction: "incoming", state: "pending" },
    /Review the Source, then select Accept/,
  ],
  [
    { direction: "incoming", state: "pending", invitationExpired: true },
    /Ask the Source Site Admin for a new invitation/,
  ],
  [
    { direction: "outgoing", state: "active", readiness: "unconfirmed" },
    /Refresh/,
  ],
  [{ direction: "incoming", state: "active", readiness: "confirmed" }, /^$/],
  [{ direction: "incoming", state: "revoked" }, /^$/],
])("tells the admin what happens next for %j", (partial, expected) => {
  expect(nextStep({ ...row, ...partial } as never)).toMatch(expected);
});
