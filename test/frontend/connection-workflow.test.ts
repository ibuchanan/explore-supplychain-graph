import { expect, it, vi } from "vitest";
import {
  type Connection,
  createConnectionWorkflow,
  type PeerCall,
  presentConnection,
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
  phase: "invited",
};
const success = <T>(result: T) => ({ ok: true as const, result });
const listResult = (method: string, page: { connections: unknown[] }) =>
  method === "connections.overview"
    ? success({ site: success(site), page: success(page) })
    : success(page);

it("asks the admin to check for a pending outgoing row when saving is unconfirmed", async () => {
  const call = vi.fn(async (method: string) =>
    method === "connections.invite"
      ? { ok: false, code: -32603 }
      : listResult(method, { connections: [] }),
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
      : listResult(method, { connections: [] }),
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
    return listResult(method, {
      connections: [
        revoked ? { ...row, state: "revoked", phase: "revoked" } : row,
      ],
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
  expect(workflow.getSnapshot()).toMatchObject({
    confirmId: undefined,
    rowError:
      "Could not confirm revocation. Check the list before trying again.",
    page: { connections: [{ state: "revoked" }] },
  });
});

it("retains existing rows and retries the same continuation after a failed page", async () => {
  let attempts = 0;
  const call = vi.fn(async (method: string, _params: { cursor?: string }) => {
    if (method === "connections.overview")
      return success({
        site: success(site),
        page: success({ connections: [row], nextCursor: "continuation" }),
      });
    if (++attempts === 1) return { ok: false, code: -32603 };
    return success({
      connections: [
        { ...row, connectionId: "second", state: "revoked", phase: "revoked" },
      ],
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
  expect(call.mock.calls).toEqual([
    ["connections.overview", {}],
    ["connections.list", { cursor: "continuation" }],
    ["connections.list", { cursor: "continuation" }],
  ]);
});

it("names which destination ID is invalid and blocks authorization", async () => {
  const call = vi.fn(async (method: string) =>
    listResult(method, { connections: [] }),
  );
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
    { direction: "outgoing", state: "pending", phase: "invited" },
    /Waiting for the Destination Site Admin to import and accept/,
  ],
  [
    { direction: "outgoing", state: "pending", phase: "invitation-expired" },
    /Revoke this row and create a new invitation/,
  ],
  [
    { direction: "incoming", state: "pending", phase: "invited" },
    /Review the Source, then select Accept/,
  ],
  [
    { direction: "incoming", state: "pending", phase: "invitation-expired" },
    /Ask the Source Site Admin for a new invitation/,
  ],
  [
    { direction: "outgoing", state: "active", phase: "readiness-pending" },
    /Refresh/,
  ],
  [{ direction: "incoming", state: "active", phase: "ready" }, /^$/],
  [{ direction: "incoming", state: "revoked", phase: "revoked" }, /^$/],
])("tells the admin what happens next for %j", (partial, expected) => {
  expect(
    presentConnection({ ...row, ...partial } as never, false).nextStep,
  ).toMatch(expected);
});

// One example summary per reported phase; the Record type makes a new phase
// fail to compile here until it is given an example.
const examples: Record<Connection["phase"], object> = {
  invited: { state: "pending" },
  "acceptance-pending": {
    state: "pending",
    acceptanceProgress: "unconfirmed",
  },
  "acceptance-exhausted": {
    state: "pending",
    acceptanceProgress: "unconfirmed",
    invitationExpired: true,
  },
  "readiness-exhausted": { state: "active", readiness: "unconfirmed" },
  refused: { state: "pending" },
  "invitation-expired": { state: "pending", invitationExpired: true },
  "readiness-pending": { state: "active", readiness: "unconfirmed" },
  ready: { state: "active", readiness: "confirmed" },
  revoked: { state: "revoked" },
};
const everyPhase = Object.entries(examples).flatMap(([phase, partial]) =>
  ["incoming", "outgoing"].map(
    (direction) =>
      [phase, direction, { ...row, ...partial, phase, direction }] as const,
  ),
);

it.each([
  ["invited", "incoming", "Pending", "Accept"],
  ["invited", "outgoing", "Pending", undefined],
  [
    "acceptance-pending",
    "incoming",
    "Acceptance unconfirmed",
    "Retry acceptance",
  ],
  ["invitation-expired", "incoming", "Invitation expired", undefined],
  ["invitation-expired", "outgoing", "Invitation expired", undefined],
  ["readiness-pending", "incoming", "Readiness unconfirmed", "Retry readiness"],
  ["readiness-pending", "outgoing", "Readiness unconfirmed", undefined],
  ["ready", "incoming", "Ready", undefined],
  ["ready", "outgoing", "Ready", undefined],
  ["revoked", "incoming", "Revoked", undefined],
  ["revoked", "outgoing", "Revoked", undefined],
])(
  "presents %s %s as %s with accept action %s",
  (phase, direction, label, accept) => {
    const connection = everyPhase.find(
      ([p, d]) => p === phase && d === direction,
    )?.[2];
    const { label: shown, accept: action } = presentConnection(
      connection as never,
      false,
    );
    expect({ shown, action }).toEqual({ shown: label, action: accept });
  },
);

it.each(everyPhase)(
  "agrees on status, next step, and accept for %s %s",
  (phase, _direction, connection) => {
    const presented = presentConnection(connection as never, false);
    if (presented.accept)
      expect(presented.nextStep).toMatch(
        new RegExp(`select ${presented.accept}\\b`, "i"),
      );
    else expect(presented.nextStep).not.toMatch(/select (Accept|Retry)/i);
    expect(!!presented.nextStep).toBe(phase !== "ready" && phase !== "revoked");
    expect(presented.appearance).toBe(
      phase === "ready"
        ? "success"
        : phase === "revoked"
          ? "neutral"
          : "warning",
    );
  },
);

it.each([
  ["invited", "Accepting"],
  ["acceptance-pending", "Accepting"],
  ["readiness-pending", "Checking readiness"],
  ["readiness-exhausted", "Checking readiness"],
])("shows %s in flight as %s without a next step", (phase, label) => {
  const connection = everyPhase.find(
    ([p, d]) => p === phase && d === "incoming",
  )?.[2];
  expect(presentConnection(connection as never, true)).toEqual({
    label,
    appearance: "warning",
    nextStep: "",
  });
});

it("holds one accepting mode that blocks every other action until it settles", async () => {
  let settle = () => {};
  const call = vi.fn(async (method: string) => {
    if (method === "connections.accept")
      await new Promise<void>((resolve) => {
        settle = resolve;
      });
    return listResult(method, { connections: [row] });
  });
  const workflow = createConnectionWorkflow({ call: call as PeerCall });
  await workflow.refresh();
  expect(workflow.getSnapshot().mode).toEqual({ kind: "idle" });

  const accepting = workflow.accept(row.connectionId);
  workflow.add();
  workflow.requestRevoke(row.connectionId);
  expect(workflow.accept(row.connectionId)).toBeUndefined();
  expect(workflow.getSnapshot()).toMatchObject({
    mode: { kind: "accepting", connectionId: row.connectionId },
    canAdd: false,
    canActOnRow: false,
    canConfirm: false,
  });

  settle();
  await accepting;
  expect(workflow.getSnapshot()).toMatchObject({
    mode: { kind: "idle" },
    canAdd: true,
    canActOnRow: true,
  });
});

it("returns to the open wizard step after a refresh and leaves it only by its own actions", async () => {
  let release = () => {};
  const call = vi.fn(async (method: string) => {
    if (method === "connections.overview")
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    return listResult(method, { connections: [row] });
  });
  const workflow = createConnectionWorkflow({ call: call as PeerCall });
  const first = workflow.refresh();
  release();
  await first;
  workflow.add();
  expect(workflow.getSnapshot().mode).toEqual({ kind: "choosing" });
  workflow.choose("receive");

  const refreshing = workflow.refresh();
  workflow.close();
  workflow.requestRevoke(row.connectionId);
  expect(workflow.getSnapshot()).toMatchObject({
    mode: { kind: "busy", resume: { kind: "receiving" } },
    step: "receive",
    canImport: false,
  });
  release();
  await refreshing;
  expect(workflow.getSnapshot().mode).toEqual({ kind: "receiving" });

  workflow.close();
  workflow.requestRevoke(row.connectionId);
  expect(workflow.getSnapshot().mode).toEqual({
    kind: "confirming",
    connectionId: row.connectionId,
  });
  workflow.add();
  workflow.cancelRevoke();
  expect(workflow.getSnapshot().mode).toEqual({ kind: "idle" });
});
