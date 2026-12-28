import { err, ok } from "@forge-ahead/errors";
import { afterEach, describe, expect, it, vi } from "vitest";
import { digest, sign } from "../../src/peer-connection/peer-wire";
import {
  destination,
  destinationEndpoint,
  peerState,
  scriptPeerReply,
  sourceCloud,
  transferDocument,
  transferWorkdown,
  transportPeer,
} from "./peer-harness";
import {
  acceptAndConfirm,
  invitePendingPeer,
  revoke,
} from "./peer-lifecycle-steps";

afterEach(() => vi.restoreAllMocks());

// Characterizes how the Source settles one Workdown delivery to an active
// Destination: accepted, refused, unconfirmed, expired, or unavailable.
// The harness registers its Forge mocks when it loads, so load the code under
// test after it rather than at import time.
const loadSource = async () => ({
  ...(await import("../../src/exchange/peer-delivery")),
  ...(await import("../../src/peer-connection/connection-storage")),
  ...(await import("../../src/peer-connection/peer-channel")),
  ...(await import("../../src/peer-connection/peer-endpoint")),
});

function required<T>(value: T | undefined | null, what: string): T {
  if (value === undefined || value === null) throw new Error(`Missing ${what}`);
  return value;
}

const operationId = "88888888-8888-4888-8888-888888888888";

async function activeSource(...args: Parameters<typeof invitePendingPeer>) {
  const peer = await invitePendingPeer(...args);
  await acceptAndConfirm(peer);
  peerState.localCloud = sourceCloud;
  return { peer, connection: peer.invitation.connectionId as string };
}

it("does not send Workdown with an outgoing acceptance attempt still recorded", async () => {
  const { peer, connection } = await activeSource();
  const { readLifecycle } = await loadSource();
  const lifecycle = required(await readLifecycle(connection), "lifecycle");
  peer.localStore().set(`lifecycle:${connection}`, {
    ...lifecycle,
    payload: {
      ...lifecycle.payload,
      accept: { operationId, startedAt: Date.now(), sends: 1, digest: "d" },
    },
  });
  const before = destinationRequests().length;
  expect(await send(connection)).toEqual(err("connection-unavailable"));
  expect(destinationRequests()).toHaveLength(before);
});

const destinationRequests = () =>
  transportPeer.requests.filter(({ url }) => url === destinationEndpoint);

const candidate = (patch: Record<string, unknown> = {}) => ({
  document: transferDocument,
  workdown: transferWorkdown(),
  updateSequenceNumber: 1,
  peerDelivery: { operationId, startedAt: Date.now() },
  ...patch,
});

const send = async (connection: string, patch?: Record<string, unknown>) =>
  (await loadSource()).sendPeerDelivery(candidate(patch), {
    cloudId: sourceCloud,
    connection,
  });

// A Destination that answers with a correctly signed reply of our choosing.
async function replyingAs(
  peer: Awaited<ReturnType<typeof activeSource>>["peer"],
  connection: string,
  status: number,
  body: string,
) {
  const {
    localDescriptor,
    peerBinding,
    readLifecycle,
    peerParties,
    deliveryChannel,
  } = await loadSource();
  const local = await localDescriptor(
    required(
      peerBinding({ installContext: `ari:cloud:jira::site/${sourceCloud}` }),
      "binding",
    ),
  );
  const record = required(
    (await readLifecycle(connection))?.payload.record,
    "record",
  );
  const parties = required(peerParties(local, record, false), "parties");
  const secret = peer
    .localStore()
    .get(`secret:peer-connection:v1:${connection}:operational`) as string;
  const channel = deliveryChannel(secret, parties, connection, "1");
  scriptPeerReply(destinationEndpoint, (request) => {
    const field = (name: string) =>
      required(request.headers?.[`workdown-${name}`]?.[0], name);
    const signed = channel.fields(
      {
        connectionId: field("connection-id"),
        generation: field("generation"),
        operationId: field("operation-id"),
        nonce: field("nonce"),
        timestamp: field("timestamp"),
      },
      required(request.body, "request body"),
    );
    return {
      body,
      status,
      headers: {
        "content-type": "application/json",
        "workdown-signature": sign(channel.key.response, [
          ...signed,
          String(status),
          digest(body),
        ]),
      },
    };
  });
}

const accepted = (patch: Record<string, unknown> = {}) =>
  JSON.stringify({
    outcome: "accepted",
    document: transferDocument,
    updateSequenceNumber: 1,
    ...patch,
  });

describe("Source delivery", () => {
  it("returns the sequence the Destination retained", async () => {
    const { connection } = await activeSource();
    expect(await send(connection)).toEqual(ok(1));
  });

  it("expires a delivery attempt after a day or without an attempt", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-15T00:00:00.000Z"));
    const { connection } = await activeSource();
    expect(await send(connection, { peerDelivery: undefined })).toEqual(
      err("delivery-expired"),
    );
    expect(
      await send(connection, {
        peerDelivery: { operationId, startedAt: Date.now() - 86_400_000 },
      }),
    ).toEqual(err("delivery-expired"));
    expect(destinationRequests()).toHaveLength(0);
  });

  it("is unavailable for an unknown or revoked Connection", async () => {
    const { peer, connection } = await activeSource();
    expect(await send("99999999-0000-4000-8000-000000000000")).toEqual(
      err("connection-unavailable"),
    );
    await revoke(peer, sourceCloud);
    peerState.localCloud = sourceCloud;
    expect(await send(connection)).toEqual(err("connection-unavailable"));
  });

  it("is unavailable when the runtime is not bound to the requested site", async () => {
    const { connection } = await activeSource();
    expect(
      await (await loadSource()).sendPeerDelivery(candidate(), {
        cloudId: destination.cloudId,
        connection,
      }),
    ).toEqual(err("connection-unavailable"));
    expect(destinationRequests()).toHaveLength(0);
  });

  it("is unavailable without an operational credential", async () => {
    const { peer, connection } = await activeSource();
    peer
      .localStore()
      .delete(`secret:peer-connection:v1:${connection}:operational`);
    expect(await send(connection)).toEqual(err("connection-unavailable"));
    expect(destinationRequests()).toHaveLength(0);
  });

  it.each(["beforeSend", "afterReceive"] as const)(
    "is unavailable if the Source Connection changes at %s",
    async (hook) => {
      let replaceConnection: () => void;
      const { peer, connection } = await activeSource({
        [hook](operation: string) {
          if (operation === "deliver") replaceConnection();
        },
      });
      const store = peer.localStore();
      const key = `lifecycle:${connection}`;
      const lifecycle = store.get(key) as Record<string, unknown>;
      replaceConnection = () => {
        store.set(key, { ...lifecycle, revision: "replaced" });
      };
      expect(await send(connection)).toEqual(err("connection-unavailable"));
      expect(destinationRequests()).toHaveLength(1);
    },
  );

  it("is unavailable when the Destination signs a refusal", async () => {
    const { connection } = await activeSource();
    expect(
      await send(connection, {
        document: `ari:cloud:jira:${destination.cloudId}:issue/10042`,
      }),
    ).toEqual(err("connection-unavailable"));
  });

  it("propagates a timeout when the signal aborts a pending delivery", async () => {
    const { connection } = await activeSource();
    const timeout = new AbortController();
    const timeoutSignal = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(timeout.signal);
    const fetch = vi
      .spyOn(transportPeer, "fetch")
      .mockImplementationOnce(async (_url, init) => {
        const signal = required(init?.signal, "delivery signal");
        expect(signal).toBe(timeout.signal);
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
          timeout.abort(new DOMException("Synthetic timeout", "TimeoutError"));
        });
      });
    await expect(send(connection)).rejects.toMatchObject({
      name: "TimeoutError",
    });
    expect(timeoutSignal).toHaveBeenCalledWith(4000);
    expect(fetch).toHaveBeenCalledWith(destinationEndpoint, expect.anything());
  });

  it("is unconfirmed after an unsigned reply", async () => {
    const { connection } = await activeSource();
    transportPeer.raw(destinationEndpoint, {
      status: 503,
      body: "Unavailable",
    });
    expect(await send(connection)).toEqual(err("delivery-unconfirmed"));
    expect(destinationRequests()).toHaveLength(1);
  });

  it.each([
    ["a signed unavailable reply", 503, '{"outcome":"unconfirmed"}'],
    ["an oversized reply", 200, accepted({ padding: "x".repeat(4096) })],
    ["a refused outcome", 200, accepted({ outcome: "rejected" })],
    ["a different document", 200, accepted({ document: "other" })],
    ["a lower sequence", 200, accepted({ updateSequenceNumber: 0 })],
    ["a fractional sequence", 200, accepted({ updateSequenceNumber: 1.5 })],
    ["a string sequence", 200, accepted({ updateSequenceNumber: "1" })],
    ["a missing member", 200, '{"outcome":"accepted","document":"x"}'],
    [
      "a duplicate member",
      200,
      `${accepted().slice(0, -1)},"outcome":"accepted"}`,
    ],
    ["malformed JSON", 200, "{"],
  ])("is unconfirmed after %s", async (_label, status, body) => {
    const { peer, connection } = await activeSource();
    await replyingAs(peer, connection, status, body);
    expect(await send(connection)).toEqual(err("delivery-unconfirmed"));
  });

  it("accepts a higher retained sequence from the Destination", async () => {
    const { peer, connection } = await activeSource();
    await replyingAs(
      peer,
      connection,
      200,
      accepted({ updateSequenceNumber: 7 }),
    );
    expect(await send(connection)).toEqual(ok(7));
  });

  it("lets a transport failure reach the caller", async () => {
    const { connection } = await activeSource();
    transportPeer.disconnect(destinationEndpoint);
    await expect(send(connection)).rejects.toThrow("RPC peer disconnected");
  });
});
