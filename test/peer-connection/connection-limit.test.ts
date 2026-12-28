import { afterEach, expect, it, vi } from "vitest";
import type { Lifecycle } from "../../src/peer-connection/connection-storage";
import {
  destination,
  failure,
  forge,
  invitePeer,
  peerState,
  rpc,
  rpcResult,
  sourceCloud,
} from "./peer-harness";

afterEach(() => {
  vi.useRealTimers();
  peerState.localCloud = sourceCloud;
});

const invite = (site: object = destination) =>
  rpc("connections.invite", { destination: site });
const inviteResult = (site: object = destination) =>
  rpcResult("connections.invite", { destination: site });
const listed = async () =>
  (await rpc("connections.list", {})).connections as Array<{
    connectionId: string;
    direction: string;
    state: string;
  }>;
const setupEvents = () =>
  forge.operational.mock.calls
    .map(([, value]) => value.event.data)
    .filter((data) => data.event === "workdown.connection.setup");

it("refuses an outgoing invitation once ten outgoing Peer Connections can be active", async () => {
  const { invitation, accept } = await invitePeer();
  expect(await accept()).toMatchObject({ state: "active" });
  peerState.localCloud = sourceCloud;
  expect(await listed()).toEqual([
    expect.objectContaining({
      connectionId: invitation.connectionId,
      direction: "outgoing",
      state: "active",
    }),
  ]);
  for (let pending = 0; pending < 9; pending++)
    expect(await invite()).toBeDefined();

  forge.setSecret.mockClear();
  expect(await failure(inviteResult())).toMatchObject({
    kind: "rpc",
    code: -32602,
  });
  expect(forge.setSecret).not.toHaveBeenCalled();
  expect(await listed()).toHaveLength(10);
  expect(setupEvents()).toContainEqual(
    expect.objectContaining({
      stage: "invite",
      outcome: "refused",
      reason: "connection-limit",
    }),
  );
});

it.each([false, true])(
  "counts active outgoing Connections with unconfirmed readiness (unexpected acceptance attempt: %s)",
  async (inconsistent) => {
    const { invitation, accept, localStore } = await invitePeer();
    await accept();
    peerState.localCloud = sourceCloud;
    const key = `lifecycle:${invitation.connectionId}`;
    const lifecycle = localStore().get(key) as Lifecycle;
    localStore().set(key, {
      ...lifecycle,
      payload: {
        ...lifecycle.payload,
        record: { ...lifecycle.payload.record, readiness: "unconfirmed" },
        ...(inconsistent && {
          accept: {
            operationId: invitation.connectionId,
            startedAt: Date.now(),
            sends: 1,
            digest: "d",
          },
        }),
      },
    });
    for (let pending = 0; pending < 9; pending++) await invite();
    expect(await failure(inviteResult())).toMatchObject({
      kind: "rpc",
      code: -32602,
    });
  },
);

it("counts neither incoming, revoked, nor expired Connections toward the limit", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-15T00:00:00.000Z"));
  await invitePeer();
  // The Destination now holds one incoming Connection and invites back.
  const source = (await listed())[0];
  expect(source).toMatchObject({ direction: "incoming" });
  const back = {
    cloudId: sourceCloud,
    environmentId: "33333333-3333-4333-8333-333333333333",
  };
  const invited: string[] = [];
  for (let outgoing = 0; outgoing < 10; outgoing++)
    invited.push((await invite(back)).connectionId);
  expect(await failure(inviteResult(back))).toMatchObject({
    kind: "rpc",
    code: -32602,
  });

  expect(
    await rpc("connections.revoke", { connectionId: invited[0] }),
  ).toMatchObject({ state: "revoked" });
  expect(await invite(back)).toBeDefined();
  expect(await failure(inviteResult(back))).toMatchObject({
    kind: "rpc",
    code: -32602,
  });

  vi.setSystemTime(new Date("2026-12-16T00:00:00.001Z"));
  expect(await invite(back)).toBeDefined();
});
