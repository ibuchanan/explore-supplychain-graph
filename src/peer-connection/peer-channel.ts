import { randomUUID } from "node:crypto";
import { fetch, type WebTriggerResponse } from "@forge/api";
import { claimPeerNonce, type Lifecycle } from "./connection-storage";
import { peerDescriptor } from "./peer-endpoint";
import {
  type Descriptor,
  type decodeHeaders,
  digest,
  encodeHeaders,
  keys,
  matches,
  requestFields,
  sign,
} from "./peer-wire";

export type SigningKeys = ReturnType<typeof keys>;
type DecodedPeer = NonNullable<ReturnType<typeof decodeHeaders>>;
type Metadata = DecodedPeer["metadata"];

/** The two sites of a Connection, and who is on the receiving end. */
export function peerParties(
  local: Descriptor,
  record: Lifecycle["payload"]["record"],
  inbound: boolean,
) {
  const peer = peerDescriptor(local, record);
  if (
    !peer ||
    peer.installationId === local.installationId ||
    peer.cloudId === local.cloudId
  )
    return;
  const [source, destination] =
    record.direction === "outgoing" ? [local, peer] : [peer, local];
  const recipient = inbound ? local : peer;
  const sender = recipient === source ? "destination" : "source";
  return { source, destination, recipient, sender } as const;
}
export type PeerParties = NonNullable<ReturnType<typeof peerParties>>;

const replyFields = (fields: string[], status: number, body: string) => [
  ...fields,
  String(status),
  digest(body),
];

/**
 * One signed, authenticated conversation with the peer. The signing keys, the
 * signed request fields, and the recipient always travel together, so the
 * sending and receiving side of a purpose cannot disagree about them.
 */
function peerChannel({
  key,
  source,
  destination,
  recipient,
  connectionId,
  generation,
}: {
  key: SigningKeys;
  source: Descriptor;
  destination: Descriptor;
  recipient: Descriptor;
  connectionId: string;
  generation: string;
}) {
  const fields = (metadata: Metadata, body: string) =>
    requestFields(source, destination, metadata, body, recipient);
  return {
    key,
    fields,
    recipient,

    metadata(operationId: string, now = Date.now()): Metadata {
      return {
        connectionId,
        operationId,
        nonce: randomUUID(),
        timestamp: new Date(now).toISOString(),
        generation,
      };
    },

    /** Sign and send; the reply is `authentic` only if the peer signed it. */
    async post(metadata: Metadata, body: string) {
      const signed = fields(metadata, body);
      const response = await fetch(recipient.peerEndpoint, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(4000),
        headers: encodeHeaders(metadata, sign(key.request, signed)),
        body,
      });
      const content = await response.text();
      const authentic =
        response.headers.get("content-type") === "application/json" &&
        !response.headers.has("content-encoding") &&
        matches(
          response.headers.get("workdown-signature"),
          key.response,
          replyFields(signed, response.status, content),
        );
      return { response, content, authentic };
    },

    /** Verify a request and claim its nonce; `reply` signs the response. */
    async admit({ metadata, signature }: DecodedPeer, body: string) {
      const signed = fields(metadata, body);
      if (!matches(signature, key.request, signed))
        return { error: "signature" } as const;
      try {
        await claimPeerNonce(metadata.connectionId, metadata.nonce);
      } catch {
        return { error: "nonce" } as const;
      }
      return {
        reply: (statusCode: number, replyBody: string): WebTriggerResponse => ({
          statusCode,
          headers: {
            "Content-Type": ["application/json"],
            "Workdown-Signature": [
              sign(key.response, replyFields(signed, statusCode, replyBody)),
            ],
          },
          body: replyBody,
        }),
      } as const;
    },
  };
}

type Handshaker = Pick<PeerParties, "source" | "destination">;

/** Accept and ready: the Source is always the recipient. */
export const handshakeChannel = (
  secret: string,
  { source, destination }: Handshaker,
  connectionId: string,
  generation: string,
) =>
  handshakeChannelWithKeys(
    keys(secret, source, destination, connectionId, generation),
    { source, destination },
    connectionId,
    generation,
  );

/** Replays an accepted handshake whose bootstrap secret is already retired. */
export const handshakeChannelWithKeys = (
  key: SigningKeys,
  { source, destination }: Handshaker,
  connectionId: string,
  generation: string,
) =>
  peerChannel({
    key,
    source,
    destination,
    recipient: source,
    connectionId,
    generation,
  });

export const revocationChannel = (
  secret: string,
  { source, destination, recipient, sender }: PeerParties,
  connectionId: string,
  generation: string,
) =>
  peerChannel({
    key: keys(secret, source, destination, connectionId, generation, sender),
    source,
    destination,
    recipient,
    connectionId,
    generation,
  });

/** Delivery always travels from Source to Destination. */
export const deliveryChannel = (
  secret: string,
  { source, destination }: PeerParties,
  connectionId: string,
  generation: string,
) =>
  peerChannel({
    key: keys(
      secret,
      source,
      destination,
      connectionId,
      generation,
      "delivery",
    ),
    source,
    destination,
    recipient: destination,
    connectionId,
    generation,
  });
