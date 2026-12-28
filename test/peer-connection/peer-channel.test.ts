import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  deliveryChannel,
  handshakeChannel,
  handshakeChannelWithKeys,
  type PeerParties,
  revocationChannel,
} from "../../src/peer-connection/peer-channel";
import {
  type Descriptor,
  keys,
  requestFields,
} from "../../src/peer-connection/peer-wire";

// These pin which signing key and signed recipient each purpose uses. The
// wire primitives are independent, so a swapped role would silently stop
// interoperating with peers that are already deployed.
const descriptor = (n: number): Descriptor => ({
  appId: "00000000-0000-4000-8000-00000000000a",
  environmentId: `00000000-0000-4000-8000-0000000000${n}1`,
  cloudId: `00000000-0000-4000-8000-0000000000${n}2`,
  installationId: `00000000-0000-4000-8000-0000000000${n}3`,
  peerEndpoint: `https://00000000-0000-4000-8000-0000000000${n}3.webtrigger.atlassian.app/public/token${n}`,
});
const source = descriptor(1);
const destination = descriptor(2);
const secret = randomBytes(32).toString("base64url");
const id = "00000000-0000-4000-8000-000000000099";
const metadata = {
  connectionId: id,
  operationId: "00000000-0000-4000-8000-0000000000aa",
  nonce: "00000000-0000-4000-8000-0000000000bb",
  timestamp: "2026-01-01T00:00:00.000Z",
  generation: "1",
};
const body = '{"operation":"ready"}';
const parties = (recipient: "source" | "destination"): PeerParties =>
  recipient === "destination"
    ? { source, destination, recipient: destination, sender: "source" }
    : { source, destination, recipient: source, sender: "destination" };

describe("peer channel", () => {
  it.each(["0", "1"])(
    "signs a generation %s handshake to the Source",
    (generation) => {
      const channel = handshakeChannel(
        secret,
        { source, destination },
        id,
        generation,
      );
      expect(channel.key).toEqual(
        keys(secret, source, destination, id, generation),
      );
      expect(channel.recipient).toBe(source);
      expect(channel.fields(metadata, body)).toEqual(
        requestFields(source, destination, metadata, body, source),
      );
    },
  );

  it("replays a handshake with retained keys", () => {
    const retained = keys(secret, source, destination, id, "0");
    const channel = handshakeChannelWithKeys(
      retained,
      { source, destination },
      id,
      "0",
    );
    expect(channel.key).toBe(retained);
    expect(channel.fields(metadata, body)).toEqual(
      requestFields(source, destination, metadata, body, source),
    );
  });

  it.each([
    ["destination", "source"],
    ["source", "destination"],
  ] as const)("signs a revocation sent to the %s as the %s", (to, sender) => {
    const channel = revocationChannel(secret, parties(to), id, "1");
    const recipient = to === "source" ? source : destination;
    expect(channel.key).toEqual(
      keys(secret, source, destination, id, "1", sender),
    );
    expect(channel.recipient).toBe(recipient);
    expect(channel.fields(metadata, body)).toEqual(
      requestFields(source, destination, metadata, body, recipient),
    );
  });

  it("signs a delivery from the Source to the Destination", () => {
    const channel = deliveryChannel(secret, parties("destination"), id, "1");
    expect(channel.key).toEqual(
      keys(secret, source, destination, id, "1", "delivery"),
    );
    expect(channel.recipient).toBe(destination);
    expect(channel.fields(metadata, body)).toEqual(
      requestFields(source, destination, metadata, body, destination),
    );
  });

  it("builds request metadata for its Connection and generation", () => {
    const channel = deliveryChannel(secret, parties("destination"), id, "1");
    const operationId = "00000000-0000-4000-8000-0000000000cc";
    expect(channel.metadata(operationId, Date.UTC(2026, 0, 1))).toEqual({
      connectionId: id,
      operationId,
      nonce: expect.stringMatching(/^[0-9a-f-]{36}$/),
      timestamp: "2026-01-01T00:00:00.000Z",
      generation: "1",
    });
  });
});
