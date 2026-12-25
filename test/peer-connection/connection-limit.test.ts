import { afterEach, expect, it, vi } from "vitest";
import {
  destination,
  forge,
  invitePeer,
  peerState,
  rpc,
  sourceCloud,
} from "./peer-harness";

afterEach(() => {
  vi.useRealTimers();
  peerState.localCloud = sourceCloud;
});

const call = async (method: string, params: unknown) =>
  JSON.parse((await rpc(method, params)).body);
const invite = (site: object = destination) =>
  call("connections.invite", { destination: site });
const listed = async () =>
  (await call("connections.list", {})).result.connections as Array<{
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
  expect((await accept()).result).toMatchObject({ state: "active" });
  peerState.localCloud = sourceCloud;
  expect(await listed()).toEqual([
    expect.objectContaining({
      connectionId: invitation.connectionId,
      direction: "outgoing",
      state: "active",
    }),
  ]);
  for (let pending = 0; pending < 9; pending++)
    expect((await invite()).result).toBeDefined();

  forge.setSecret.mockClear();
  expect(await invite()).toMatchObject({ error: { code: -32602 } });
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
    invited.push((await invite(back)).result.connectionId);
  expect(await invite(back)).toMatchObject({ error: { code: -32602 } });

  expect(
    (await call("connections.revoke", { connectionId: invited[0] })).result,
  ).toMatchObject({ state: "revoked" });
  expect((await invite(back)).result).toBeDefined();
  expect(await invite(back)).toMatchObject({ error: { code: -32602 } });

  vi.setSystemTime(new Date("2026-12-16T00:00:00.001Z"));
  expect((await invite(back)).result).toBeDefined();
});
