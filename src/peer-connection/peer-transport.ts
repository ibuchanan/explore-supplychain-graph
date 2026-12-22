import { fetch, type WebTriggerResponse } from "@forge/api";
import { Queue } from "@forge/events";
import { claimPeerNonce, type Lifecycle } from "./connection-storage";
import { peerDescriptor } from "./peer-endpoint";
import {
  type Descriptor,
  type decodeHeaders,
  digest,
  encodeHeaders,
  type keys,
  matches,
  sign,
} from "./peer-wire";

export const rejected = '{"outcome":"rejected"}';
export const notFound = {
  statusCode: 404,
  headers: { "Content-Type": ["text/plain"] },
  body: "Not found",
};
export const unavailable = {
  statusCode: 503,
  headers: { "Content-Type": ["text/plain"] },
  body: "Unavailable",
};

export type SigningKeys = ReturnType<typeof keys>;
type DecodedPeer = NonNullable<ReturnType<typeof decodeHeaders>>;

const replyFields = (fields: string[], status: number, body: string) => [
  ...fields,
  String(status),
  digest(body),
];

export async function postPeer(
  recipient: Descriptor,
  metadata: DecodedPeer["metadata"],
  body: string,
  key: string,
  fields: string[],
) {
  const response = await fetch(recipient.peerEndpoint, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(4000),
    headers: encodeHeaders(metadata, sign(key, fields)),
    body,
  });
  return { response, content: await response.text() };
}

export async function admitPeer(
  { metadata, signature }: DecodedPeer,
  key: SigningKeys,
  fields: string[],
) {
  if (!matches(signature, key.request, fields))
    return { error: "signature" } as const;
  try {
    await claimPeerNonce(metadata.connectionId, metadata.nonce);
  } catch {
    return { error: "nonce" } as const;
  }
  return {
    reply: (statusCode: number, body: string): WebTriggerResponse => ({
      statusCode,
      headers: {
        "Content-Type": ["application/json"],
        "Workdown-Signature": [
          sign(key.response, replyFields(fields, statusCode, body)),
        ],
      },
      body,
    }),
  } as const;
}

export function authenticPeerReply(
  response: Awaited<ReturnType<typeof fetch>>,
  content: string,
  key: string,
  fields: string[],
) {
  return (
    response.headers.get("content-type") === "application/json" &&
    !response.headers.has("content-encoding") &&
    matches(
      response.headers.get("workdown-signature"),
      key,
      replyFields(fields, response.status, content),
    )
  );
}

// JSON.parse alone loses duplicate members. Tokenize only after a successful parse.
export function uniqueMembers(body: string) {
  const objects: Set<string>[] = [];
  const tokens = body.matchAll(/"(?:\\[\s\S]|[^"\\])*"\s*:?|[{}]/g);
  for (const [token] of tokens) {
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (token.endsWith(":")) {
      const key = JSON.parse(token.slice(0, -1)) as string;
      const object = objects.at(-1);
      if (!object || object.has(key)) return false;
      object.add(key);
    }
  }
  return true;
}

export const peerQueue = new Queue({ key: "workdown-retries" });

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
