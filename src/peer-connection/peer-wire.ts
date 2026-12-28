import { createHash, createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import type { Commands } from "../rpc/generated/contract";

export type Descriptor = Commands["connections.invite"]["result"]["source"];
export const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const noncePattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const validKey = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);
export const digest = (body: string) =>
  createHash("sha256").update(body).digest("hex");
const direction = "source-to-destination";
const describe = (d: Descriptor) => [
  d.appId,
  d.environmentId,
  d.cloudId,
  d.installationId,
  d.peerEndpoint,
];

function frame(fields: string[]) {
  return Buffer.concat(
    fields.map((value) => {
      const bytes = Buffer.from(value);
      const size = Buffer.alloc(4);
      size.writeUInt32BE(bytes.length);
      return Buffer.concat([size, bytes]);
    }),
  );
}

export function keys(
  secret: string,
  source: Descriptor,
  destination: Descriptor,
  connectionId: string,
  generation: string,
  revocationSender?: "source" | "destination" | "delivery",
) {
  const phase = generation === "0" ? "bootstrap" : "operational";
  const base = [
    "workdown.peer.v1",
    ...describe(source),
    ...describe(destination),
    connectionId,
    generation,
    direction,
    phase,
  ];
  function derive(sender: string, purpose: string) {
    return Buffer.from(
      hkdfSync(
        "sha256",
        Buffer.from(secret, "base64url"),
        Buffer.alloc(32),
        frame([...base, sender, purpose]),
        32,
      ),
    ).toString("base64url");
  }
  if (revocationSender === "delivery")
    return {
      request: derive("source", "delivery-request"),
      response: derive("destination", "delivery-response"),
    };
  if (revocationSender) {
    return {
      request: derive(revocationSender, "revocation-request"),
      response: derive(
        revocationSender === "source" ? "destination" : "source",
        "revocation-response",
      ),
    };
  }
  return {
    request: derive("destination", "request"),
    response: derive("source", "response"),
  };
}

export function sign(key: string, fields: string[]) {
  return createHmac("sha256", Buffer.from(key, "base64url"))
    .update(frame(fields))
    .digest("base64url");
}

export function matches(signature: unknown, key: string, fields: string[]) {
  return (
    validKey(signature) &&
    timingSafeEqual(Buffer.from(signature), Buffer.from(sign(key, fields)))
  );
}

export function requestFields(
  source: Descriptor,
  destination: Descriptor,
  headers: Metadata,
  body: string,
  recipient: Descriptor,
) {
  return [
    "1",
    "POST",
    recipient.peerEndpoint,
    source.installationId,
    destination.installationId,
    headers.connectionId,
    direction,
    headers.generation,
    headers.operationId,
    headers.nonce,
    headers.timestamp,
    digest(body),
  ];
}

type Metadata = Record<keyof typeof headerNames, string>;
const headerNames = {
  connectionId: "workdown-connection-id",
  generation: "workdown-generation",
  operationId: "workdown-operation-id",
  nonce: "workdown-nonce",
  timestamp: "workdown-timestamp",
} as const;

export function encodeHeaders(metadata: Metadata, signature: string) {
  return {
    "content-type": "application/json",
    "workdown-version": "1",
    "workdown-signature": signature,
    ...Object.fromEntries(
      Object.entries(headerNames).map(([field, header]) => [
        header,
        metadata[field as keyof Metadata],
      ]),
    ),
  };
}

export function decodeHeaders(
  headers: Record<string, string[]> | undefined,
  now: number,
) {
  const all = new Map<string, string>();
  const names = new Set([
    "content-type",
    "workdown-version",
    "workdown-signature",
    ...Object.values(headerNames),
  ]);
  for (const [raw, values] of Object.entries(headers ?? {})) {
    const name = raw.toLowerCase();
    if (
      name === "content-encoding" ||
      (name.startsWith("workdown-") && !names.has(name))
    )
      return;
    if (!names.has(name)) continue;
    if (
      !Array.isArray(values) ||
      values.length !== 1 ||
      typeof values[0] !== "string" ||
      all.has(name)
    )
      return;
    all.set(name, values[0]);
  }
  if (
    all.get("content-type") !== "application/json" ||
    all.get("workdown-version") !== "1"
  )
    return;
  const signature = all.get("workdown-signature");
  const metadata = Object.fromEntries(
    Object.entries(headerNames).map(([field, header]) => [
      field,
      all.get(header) ?? "",
    ]),
  ) as Metadata;
  const time = Date.parse(metadata.timestamp);
  if (
    !validKey(signature) ||
    !uuid.test(metadata.connectionId) ||
    !uuid.test(metadata.operationId) ||
    !noncePattern.test(metadata.nonce) ||
    !["0", "1"].includes(metadata.generation) ||
    !Number.isFinite(time) ||
    new Date(time).toISOString() !== metadata.timestamp ||
    Math.abs(time - now) > 300_000
  )
    return;
  return { metadata, signature };
}

// JSON.parse alone loses duplicate members. Tokenize only after a successful parse.
function uniqueMembers(body: string) {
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

export const isUuid = (value: unknown): value is string =>
  typeof value === "string" && uuid.test(value);

/** A plain object with exactly these members, no more and no fewer. */
export function hasExactKeys<const K extends string>(
  value: unknown,
  keys: readonly K[],
): value is Record<K, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

/**
 * Parse a signed body that must be an object with exactly these members and
 * no duplicate member at any depth. Anything else is undefined, so every
 * reader refuses malformed bodies the same way.
 */
export function parseExactObject<const K extends string>(
  body: string,
  keys: readonly K[],
) {
  try {
    const value: unknown = JSON.parse(body);
    return hasExactKeys(value, keys) && uniqueMembers(body) ? value : undefined;
  } catch {
    return undefined;
  }
}
