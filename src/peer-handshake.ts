import { randomBytes, randomUUID } from "node:crypto";
import {
  fetch,
  getAppContext,
  type WebTriggerRequest,
  type WebTriggerResponse,
  webTrigger,
} from "@forge/api";
import { Queue } from "@forge/events";
import { err, ok } from "@forge-ahead/errors";
import { withLogContext } from "@forge-ahead/logging";
import { installation } from "./adapters/jira/jira";
import {
  exchangeDocumentKey,
  type RetainedDocument,
  validRetainedDocument,
} from "./exchange";
import { scheduleWithdrawal } from "./exchange/withdrawal";
import {
  type DeliveryFence,
  exchangeStore,
  readDeliveryReceipt,
  saveDeliveryReceipt,
} from "./exchange-storage";
import { audit, publishConnectionAudit } from "./logging/audit";
import { runtimeIdentity } from "./logging/log-events";
import {
  connectionSetupLog,
  type PeerEndpointIssue,
  type SetupDetail,
  withOperationalLogs,
} from "./logging/logging";
import {
  activePeer,
  claimPeerNonce,
  deletePeerSecret,
  inspectedRecord,
  type Lifecycle,
  readLifecycle,
  readPeerSecret,
  revocationWindowMs,
  storePeerSecret,
  writeLifecycle,
} from "./peer-connection/connection-storage";
import {
  type Descriptor,
  decodeHeaders,
  digest,
  encodeHeaders,
  keys,
  matches,
  requestFields,
  sign,
  uuid,
  validKey,
} from "./peer-connection/peer-wire";
import { retireAutomationCredential } from "./publication/automation-webhook";
import { retainedCandidate } from "./publication/destination";

const windowMs = 600_000;
const accepted = '{"outcome":"accepted","credentialGeneration":1}';
const ready = '{"outcome":"ready"}';
const rejected = '{"outcome":"rejected"}';
const notFound = {
  statusCode: 404,
  headers: { "Content-Type": ["text/plain"] },
  body: "Not found",
};
const unavailable = {
  statusCode: 503,
  headers: { "Content-Type": ["text/plain"] },
  body: "Unavailable",
};
const newSecret = () => randomBytes(32).toString("base64url");
type Binding = Omit<Descriptor, "peerEndpoint">;

export function peerEndpointHostname(endpoint: unknown): string | undefined {
  const url =
    typeof endpoint === "string" && endpoint.length <= 2048
      ? URL.parse(endpoint)
      : null;
  if (url && (url.protocol === "https:" || url.protocol === "http:"))
    return url.hostname;
  return undefined;
}

export function peerEndpointIssue(
  endpoint: unknown,
  installationId: string,
): PeerEndpointIssue | undefined {
  if (
    !uuid.test(installationId) ||
    typeof endpoint !== "string" ||
    endpoint.length > 2048
  )
    return "invalid-endpoint-value";
  const origin = `https://${installationId}.webtrigger.atlassian.app`;
  if (!endpoint.startsWith(`${origin}/`)) {
    const hostnameId =
      /^https:\/\/([0-9a-f-]+)\.webtrigger\.atlassian\.app\//.exec(
        endpoint,
      )?.[1];
    return hostnameId && uuid.test(hostnameId)
      ? "hostname-installation-mismatch"
      : "unexpected-hostname-format";
  }
  const prefix = `${origin}/public/`;
  if (
    !endpoint.startsWith(prefix) ||
    !/^[A-Za-z0-9_-]+$/.test(endpoint.slice(prefix.length))
  )
    return "invalid-path";
  return undefined;
}

export function isForgeEndpoint(
  endpoint: string,
  installationId: string,
): boolean {
  return peerEndpointIssue(endpoint, installationId) === undefined;
}

export async function localDescriptor(binding: Binding): Promise<Descriptor> {
  const peerEndpoint = await webTrigger.getUrl("workdown-peer");
  if (!isForgeEndpoint(peerEndpoint, binding.installationId))
    throw Error("Binding unavailable");
  return { ...binding, peerEndpoint };
}

function peerDescriptor(
  local: Descriptor,
  record: Lifecycle["payload"]["record"],
): Descriptor | undefined {
  const { peer, peerEndpoint } = record;
  if (
    !peer.installationId ||
    !peerEndpoint ||
    !isForgeEndpoint(peerEndpoint, peer.installationId)
  )
    return;
  return {
    appId: local.appId,
    cloudId: peer.cloudId,
    environmentId: peer.environmentId,
    installationId: peer.installationId,
    peerEndpoint,
  };
}

const fresh = (record: Lifecycle["payload"]["record"], now: number) =>
  Date.parse(record.invitationExpiresAt) > now;
async function removeBootstrap(id: string) {
  try {
    await deletePeerSecret(id, "bootstrap");
  } catch {
    /* Explicit application expiry and storage TTL still bound use. */
  }
}

type OutboundRecord = Lifecycle["payload"]["record"];
type OutboundReply = {
  body: string;
  record: Partial<
    Pick<OutboundRecord, "state" | "credentialGeneration" | "readiness">
  >;
  refused?: true;
};
type OutboundPhase = {
  name: "accept" | "ready";
  uncertain: "acceptance-unconfirmed" | "readiness-unconfirmed";
  secretName: "bootstrap" | "operational";
  generation: "0" | "1";
  canSend: (record: OutboundRecord, now: number) => boolean;
  provision?: (id: string) => Promise<string>;
  body: (destination: Descriptor, operational: string) => string;
  markSending: (record: OutboundRecord) => OutboundRecord;
  replies: ReadonlyMap<number, OutboundReply>;
  cleanup?: (id: string) => Promise<void>;
};

const outboundPhases = {
  accept: {
    name: "accept",
    uncertain: "acceptance-unconfirmed",
    secretName: "bootstrap",
    generation: "0",
    canSend: fresh,
    provision: (id) => storePeerSecret(id, "operational", newSecret()),
    body: (destination, operationalSecret) =>
      JSON.stringify({
        operation: "accept",
        destination: {
          appId: destination.appId,
          environmentId: destination.environmentId,
          cloudId: destination.cloudId,
          installationId: destination.installationId,
          peerEndpoint: destination.peerEndpoint,
        },
        operationalSecret,
      }),
    markSending: (record) => ({ ...record, acceptanceProgress: "unconfirmed" }),
    replies: new Map<number, OutboundReply>([
      [
        200,
        {
          body: accepted,
          record: {
            state: "active",
            credentialGeneration: 1,
            readiness: "unconfirmed",
          },
        },
      ],
      [409, { body: rejected, record: {}, refused: true }],
    ]),
    cleanup: removeBootstrap,
  },
  ready: {
    name: "ready",
    uncertain: "readiness-unconfirmed",
    secretName: "operational",
    generation: "1",
    canSend: () => true,
    body: () => '{"operation":"ready"}',
    markSending: (record) => record,
    replies: new Map<number, OutboundReply>([
      [
        200,
        {
          body: ready,
          record: {
            state: "active",
            credentialGeneration: 1,
            readiness: "confirmed",
          },
        },
      ],
    ]),
  },
} satisfies Record<OutboundPhase["name"], OutboundPhase>;

// An unconfirmed step with the reason it could not be confirmed.
const unconfirmed = (
  phase: OutboundPhase,
  detail: SetupDetail,
  peerStatus?: number,
) =>
  ({
    error: phase.uncertain,
    detail,
    ...(peerStatus === undefined ? {} : { peerStatus }),
  }) as const;

const outboundFailures = {
  "acceptance-unconfirmed": ["unconfirmed", "peer-unconfirmed"],
  "readiness-unconfirmed": ["unconfirmed", "peer-unconfirmed"],
  "invitation-rejected": ["refused", "invitation"],
  "storage-unavailable": ["failed", "storage"],
  "connection-binding-unavailable": ["failed", "binding"],
} as const;

// Only unconfirmed results carry a detail and the peer's HTTP status.
const diagnostics = (result: {
  error: string;
  detail?: SetupDetail;
  peerStatus?: number;
}): [SetupDetail | undefined, number | undefined] => [
  result.detail,
  result.peerStatus,
];

export async function acceptPeer(before: Lifecycle, destination: Descriptor) {
  const record = before.payload.record;
  const source = peerDescriptor(destination, record);
  if (
    !source ||
    source.installationId === destination.installationId ||
    source.cloudId === destination.cloudId
  ) {
    connectionSetupLog(
      record.state === "active" ? "ready-outbound" : "accept-outbound",
      "failed",
      record.connectionId,
      "binding",
    );
    return { error: "connection-binding-unavailable" } as const;
  }

  // Once acceptance is durable, retry readiness without using bootstrap again.
  const phases =
    record.state === "active"
      ? [outboundPhases.ready]
      : [outboundPhases.accept, outboundPhases.ready];
  let current = before;
  for (const phase of phases) {
    const stage = `${phase.name}-outbound` as const;
    const id = record.connectionId;
    connectionSetupLog(stage, "started", id);
    const result = await runOutboundPhase(
      phase,
      current,
      source,
      destination,
    ).catch((error: unknown) => {
      connectionSetupLog(stage, "failed", id, "storage");
      throw error;
    });
    if (result.error) {
      const [outcome, reason] = outboundFailures[result.error];
      connectionSetupLog(stage, outcome, id, reason, ...diagnostics(result));
      return { error: result.error } as const;
    }
    connectionSetupLog(
      stage,
      phase.name === "accept" ? "accepted" : "ready",
      id,
    );
    current = result.lifecycle;
  }
  return { record: current.payload.record } as const;
}

async function runOutboundPhase(
  phase: OutboundPhase,
  before: Lifecycle,
  source: Descriptor,
  destination: Descriptor,
) {
  const { record, refused } = before.payload;
  const id = record.connectionId;
  const existing = before.payload[phase.name];
  const now = Date.now();
  if (refused) return { error: "invitation-rejected" } as const;
  if (!phase.canSend(record, now))
    return existing
      ? unconfirmed(phase, "invitation-expired")
      : ({ error: "invitation-rejected" } as const);
  const progress = existing ?? {
    operationId: randomUUID(),
    startedAt: now,
    sends: 0,
  };
  const deadline = progress.startedAt + windowMs;
  if (progress.sends >= 3 || now >= deadline)
    return unconfirmed(phase, "send-window-closed");
  const secret = await readPeerSecret<string>(id, phase.secretName);
  if (!validKey(secret))
    return existing
      ? unconfirmed(phase, "secret-unavailable")
      : ({ error: "connection-binding-unavailable" } as const);
  const operational = phase.provision ? await phase.provision(id) : secret;
  if (!validKey(operational)) return { error: "storage-unavailable" } as const;
  const body = phase.body(destination, operational);
  const bodyDigest = digest(body);
  if (existing && existing.digest !== bodyDigest)
    return unconfirmed(phase, "request-changed");

  // Persist the attempt before sending; a failed write here is a storage error,
  // while a failure after the send leaves the remote outcome uncertain.
  const sending = await writeLifecycle(before, {
    ...before.payload,
    [phase.name]: {
      ...progress,
      sends: progress.sends + 1,
      digest: bodyDigest,
    },
    record: phase.markSending(record),
  });
  return sendRecordedHandshake(phase, {
    sending,
    source,
    destination,
    secret,
    body,
    operationId: progress.operationId,
    deadline,
  });
}

// A persisted attempt can settle only on a matching authenticated reply.
async function sendRecordedHandshake(
  phase: OutboundPhase,
  {
    sending,
    source,
    destination,
    secret,
    body,
    operationId,
    deadline,
  }: {
    sending: Lifecycle;
    source: Descriptor;
    destination: Descriptor;
    secret: string;
    body: string;
    operationId: string;
    deadline: number;
  },
) {
  const { record } = sending.payload;
  const id = record.connectionId;
  const sendingAt = Date.now();
  if (sendingAt >= deadline || !phase.canSend(record, sendingAt))
    return unconfirmed(phase, "send-window-closed");
  const metadata = {
    connectionId: id,
    operationId,
    nonce: randomUUID(),
    timestamp: new Date(sendingAt).toISOString(),
    generation: phase.generation,
  };
  const key = keys(secret, source, destination, id, metadata.generation);
  const fields = requestFields(source, destination, metadata, body);
  try {
    const { response, content } = await postPeer(
      source,
      metadata,
      body,
      key.request,
      fields,
    );
    // A 404 or 503 from the other site is deliberately unsigned, so status is
    // the only clue the sender gets about why it was not accepted.
    if (!authenticPeerReply(response, content, key.response, fields))
      return unconfirmed(phase, "unsigned-reply", response.status);
    const outcome = phase.replies.get(response.status);
    if (!outcome || content !== outcome.body)
      return unconfirmed(phase, "unexpected-reply", response.status);

    const { acceptanceProgress: _, ...settled } = record;
    const completedAt = phase.name === "ready" ? Date.now() : undefined;
    const next = await writeLifecycle(sending, {
      ...sending.payload,
      record: { ...settled, ...outcome.record },
      ...(outcome.refused && { refused: true }),
      ...(completedAt !== undefined && { completedAt }),
    });
    if (completedAt !== undefined)
      await publishConnectionAudit(
        "completed",
        next.payload.record,
        completedAt,
      );
    if (phase.cleanup) await phase.cleanup(id);
    return outcome.refused
      ? ({ error: "invitation-rejected" } as const)
      : ({ lifecycle: next } as const);
  } catch {
    return unconfirmed(phase, "request-failed");
  }
}

type SigningKeys = ReturnType<typeof keys>;
type DecodedPeer = NonNullable<ReturnType<typeof decodeHeaders>>;

const replyFields = (fields: string[], status: number, body: string) => [
  ...fields,
  String(status),
  digest(body),
];

async function postPeer(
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

async function admitPeer(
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

function authenticPeerReply(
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

function readAccept(body: string, source: Descriptor) {
  const value = JSON.parse(body);
  if (
    value?.operation !== "accept" ||
    Object.keys(value).length !== 3 ||
    !validKey(value.operationalSecret)
  )
    return;
  const d = value.destination;
  if (
    !d ||
    typeof d !== "object" ||
    Object.keys(d).length !== 5 ||
    d.appId !== source.appId ||
    typeof d.peerEndpoint !== "string"
  )
    return;
  if (
    ![d.cloudId, d.environmentId, d.installationId].every(
      (id) => typeof id === "string" && uuid.test(id),
    ) ||
    d.cloudId === source.cloudId ||
    d.installationId === source.installationId ||
    !isForgeEndpoint(d.peerEndpoint, d.installationId)
  )
    return;
  return { destination: d as Descriptor, secret: value.operationalSecret };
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

const revokeBody = '{"operation":"revoke"}';
const revokedBody = '{"outcome":"revoked"}';
const retryDelays = [5, 15, 45];
const peerQueue = new Queue({ key: "workdown-retries" });

const generation = (state: Lifecycle) =>
  state.payload.record.credentialGeneration ??
  (state.payload.record.direction === "incoming" && state.payload.accept
    ? 1
    : undefined);

function revocationWire(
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

async function tombstone(
  before: Lifecycle,
  status: "pending" | "acknowledged" | "failed" | "not-applicable",
  secret?: string,
  receipt?: NonNullable<Lifecycle["payload"]["revocationReceipt"]>,
) {
  const { record } = before.payload;
  const id = record.connectionId;
  const now = Date.now();
  const credentialGeneration = generation(before);
  if (secret) {
    const retained = await storePeerSecret(
      id,
      "revocation",
      secret,
      revocationWindowMs / 1000,
    ).catch(() => undefined);
    if (retained !== secret) {
      if (receipt) throw Error("Revocation credential unavailable");
      status = "failed";
    }
  }
  const pending = {
    state: "pending",
    lastFailure: null,
    nextAttemptAt: null,
  } as const;
  const next = await writeLifecycle(before, {
    record: {
      ...record,
      state: "revoked",
      ...(record.direction === "incoming" && {
        withdrawal: { storage: pending, twg: pending },
      }),
      revocationNotification: status,
      ...(credentialGeneration && { credentialGeneration }),
    },
    revokedAt: now,
    ...(status === "pending"
      ? { revocation: { operationId: randomUUID(), sends: 0 } }
      : {}),
    ...(receipt && { revocationReceipt: receipt }),
  });
  // Use the existing queue; the durable tombstone is authoritative if enqueue fails.
  await Promise.allSettled([
    ...["bootstrap", "receipt-keys", "operational"].map((key) =>
      deletePeerSecret(id, key),
    ),
    retireAutomationCredential(next.payload.record),
    ...(record.direction === "incoming" && receipt
      ? [scheduleWithdrawal(id)]
      : []),
  ]);
  return next;
}

export async function revokePeer(before: Lifecycle, binding: Binding) {
  const { record } = before.payload;
  if (record.state === "revoked") {
    // The tombstone remains authoritative; a Destination admin can retry deletion.
    await retireAutomationCredential(record);
    return inspectedRecord(before);
  }
  const bound = Boolean(
    generation(before) && record.peer.installationId && record.peerEndpoint,
  );
  const secret = bound
    ? await readPeerSecret<string>(record.connectionId, "operational").catch(
        () => undefined,
      )
    : undefined;
  let current: Lifecycle;
  try {
    current = await tombstone(
      before,
      validKey(secret) ? "pending" : bound ? "failed" : "not-applicable",
      validKey(secret) ? secret : undefined,
    );
  } catch (error) {
    const latest = await readLifecycle(record.connectionId);
    if (latest?.payload.record.state === "revoked")
      return latest.payload.record;
    throw error;
  }
  if (current.payload.revocation) {
    // Once the tombstone is durable, a transport failure cannot fail the Command.
    await sendRevocation(current, binding).catch(() => undefined);
  }
  if (record.direction === "incoming")
    await scheduleWithdrawal(record.connectionId).catch(() => undefined);
  if (current.payload.revocation) {
    return (
      (await readLifecycle(record.connectionId).catch(() => undefined))?.payload
        .record ?? current.payload.record
    );
  }
  return current.payload.record;
}

async function sendRevocation(before: Lifecycle, binding: Binding) {
  const { record, revocation, revokedAt } = before.payload;
  if (
    !revocation ||
    revokedAt === undefined ||
    record.state !== "revoked" ||
    record.revocationNotification !== "pending"
  )
    return;
  const id = record.connectionId;
  const finish = (current: Lifecycle, status: "acknowledged" | "failed") =>
    writeLifecycle(current, {
      ...current.payload,
      record: { ...current.payload.record, revocationNotification: status },
    });
  const expired = () => Date.now() >= revokedAt + revocationWindowMs;
  if (expired() || revocation.sends > retryDelays.length) {
    await finish(before, "failed");
    return;
  }
  const local = await localDescriptor(binding).catch(() => undefined);
  const wire = local && revocationWire(local, record, false);
  const secret = await readPeerSecret<string>(id, "revocation");
  if (!wire || !validKey(secret) || !record.credentialGeneration) {
    await finish(before, "failed");
    return;
  }
  const sends = revocation.sends + 1;
  const current = await writeLifecycle(before, {
    ...before.payload,
    revocation: { ...revocation, sends },
  });
  const delay = retryDelays[sends - 1];
  const queued =
    delay !== undefined &&
    (await peerQueue
      .push({
        body: {
          kind: "peer-revocation",
          connectionId: id,
          operationId: revocation.operationId,
          sends,
        },
        delayInSeconds: delay + Math.floor(Math.random() * 3),
        concurrency: { key: `peer-revocation:${id}`, limit: 1 },
      })
      .then(
        () => true,
        () => false,
      ));
  if (expired()) {
    await finish(current, "failed");
    return;
  }
  const metadata = {
    connectionId: id,
    operationId: revocation.operationId,
    nonce: randomUUID(),
    timestamp: new Date().toISOString(),
    generation: String(record.credentialGeneration),
  };
  const { source, destination, recipient, sender } = wire;
  const key = keys(
    secret,
    source,
    destination,
    id,
    metadata.generation,
    sender,
  );
  const fields = requestFields(
    source,
    destination,
    metadata,
    revokeBody,
    recipient,
  );
  let status: "acknowledged" | "failed" | undefined;
  try {
    const { response, content } = await postPeer(
      recipient,
      metadata,
      revokeBody,
      key.request,
      fields,
    );
    if (
      !expired() &&
      authenticPeerReply(response, content, key.response, fields)
    ) {
      if (response.status === 200 && content === revokedBody)
        status = "acknowledged";
      if (response.status === 409 && content === rejected) status = "failed";
    }
  } catch {
    // Unverified transport outcomes can consume the still-queued retry.
  }
  if (status || !queued) await finish(current, status ?? "failed");
}

async function receiveRevocation(
  local: Descriptor,
  before: Lifecycle,
  decoded: NonNullable<ReturnType<typeof decodeHeaders>>,
  body: string,
) {
  const { record, revokedAt, revocationReceipt } = before.payload;
  const { metadata } = decoded;
  const id = record.connectionId;
  const expired = () =>
    revokedAt !== undefined && Date.now() >= revokedAt + revocationWindowMs;
  const wire = revocationWire(local, record, true);
  if (!wire || expired() || metadata.generation !== String(generation(before)))
    return notFound;
  const secret = await readPeerSecret<string>(
    id,
    record.state === "revoked" ? "revocation" : "operational",
  );
  if (!validKey(secret)) return notFound;
  const { source, destination, recipient, sender } = wire;
  const key = keys(
    secret,
    source,
    destination,
    id,
    metadata.generation,
    sender,
  );
  const fields = requestFields(source, destination, metadata, body, recipient);
  if (expired()) return notFound;
  const { reply } = await admitPeer(decoded, key, fields);
  if (!reply || expired()) return notFound;
  const receipt = {
    operationId: metadata.operationId,
    digest: digest(body),
    committedAt: Date.now(),
  };
  if (revocationReceipt) {
    return revocationReceipt.operationId === receipt.operationId &&
      revocationReceipt.digest === receipt.digest
      ? reply(200, revokedBody)
      : reply(409, rejected);
  }
  const auditEvent: Parameters<typeof audit.publish>[0] = {
    specversion: "1.0",
    source: audit.source,
    id: randomUUID(),
    time: new Date().toISOString(),
    type: "com.forge-ahead.rpc.attempt",
    data: {
      ...runtimeIdentity(),
      method: "connections.revoke",
      correlationId: metadata.operationId,
      reason: "started",
    },
  };
  await audit.publish(auditEvent);
  if (expired()) return notFound;
  if (record.state === "revoked") {
    await writeLifecycle(before, {
      ...before.payload,
      revocationReceipt: receipt,
      record: { ...record, revocationNotification: "acknowledged" },
    });
  } else {
    await tombstone(before, "acknowledged", secret, receipt);
  }
  await audit.publish({
    ...auditEvent,
    id: randomUUID(),
    time: new Date().toISOString(),
    type: "com.forge-ahead.rpc.outcome",
    data: { ...auditEvent.data, reason: "succeeded" },
  });
  return expired() ? notFound : reply(200, revokedBody);
}

export async function retryPeerRevocation(
  body: Record<string, unknown>,
  context: { installContext?: string },
) {
  const { connectionId, operationId, sends } = body;
  if (
    typeof connectionId !== "string" ||
    !uuid.test(connectionId) ||
    typeof operationId !== "string" ||
    !uuid.test(operationId)
  )
    return;
  const binding = peerBinding(context);
  if (!binding) return;
  const before = await readLifecycle(connectionId);
  const progress = before?.payload.revocation;
  if (
    !before ||
    before.payload.record.connectionId !== connectionId ||
    progress?.operationId !== operationId ||
    progress.sends !== sends
  )
    return;
  await sendRevocation(before, binding);
}

function peerBinding(context: {
  installContext?: string;
}): Binding | undefined {
  const site = installation(context);
  if (!site) return;
  const runtime = getAppContext();
  const binding = {
    appId: runtime.appAri.appId,
    installationId: runtime.installationAri.installationId,
    environmentId: runtime.environmentAri.environmentId,
    cloudId: site.cloudId,
  };
  if (
    !Object.values(binding).every(
      (id) => typeof id === "string" && uuid.test(id),
    ) ||
    (runtime.installation &&
      (runtime.installation.ari.installationId !== binding.installationId ||
        !runtime.installation.contexts.some(
          ({ cloudId }) => cloudId === site.cloudId,
        )))
  )
    return;
  return binding;
}

export { activePeer } from "./peer-connection/connection-storage";

export async function sendPeerDelivery(
  candidate: RetainedDocument,
  binding: { cloudId: string; connection: string },
) {
  const { connection, cloudId } = binding;
  const attempt = candidate.peerDelivery;
  if (!attempt || Date.now() >= attempt.startedAt + 86_400_000)
    return err("delivery-expired");
  const current = await readLifecycle(connection);
  const record = current?.payload.record;
  if (
    !current?.revision ||
    !record ||
    !activePeer(record, connection, "outgoing")
  )
    return err("connection-unavailable");
  const identity = peerBinding({
    installContext: `ari:cloud:jira::site/${cloudId}`,
  });
  if (!identity) return err("connection-unavailable");
  const local = await localDescriptor(identity);
  const wire = revocationWire(local, record, false);
  const secret = await readPeerSecret<string>(connection, "operational");
  if (
    !wire ||
    !validKey(secret) ||
    (await readLifecycle(connection))?.revision !== current.revision
  )
    return err("connection-unavailable");
  const { source, destination } = wire;
  const metadata = {
    connectionId: connection,
    generation: String(record.credentialGeneration),
    operationId: attempt.operationId,
    nonce: randomUUID(),
    timestamp: new Date(Date.now()).toISOString(),
  };
  const { document, updateSequenceNumber, workdown } = candidate;
  const body = JSON.stringify({
    operation: "deliver",
    document,
    updateSequenceNumber,
    workdown,
  });
  const key = keys(
    secret,
    source,
    destination,
    connection,
    metadata.generation,
    "delivery",
  );
  const fields = requestFields(
    source,
    destination,
    metadata,
    body,
    destination,
  );
  const { response, content } = await postPeer(
    destination,
    metadata,
    body,
    key.request,
    fields,
  );
  if (
    Buffer.byteLength(content) > 4096 ||
    !authenticPeerReply(response, content, key.response, fields)
  )
    return err("delivery-unconfirmed");
  if (response.status === 409 && content === rejected)
    return err("connection-unavailable");
  if (response.status !== 200 || !uniqueMembers(content))
    return err("delivery-unconfirmed");
  const value = JSON.parse(content);
  if (
    !value ||
    Object.keys(value).length !== 3 ||
    value.outcome !== "accepted" ||
    value.document !== document ||
    !Number.isSafeInteger(value.updateSequenceNumber) ||
    value.updateSequenceNumber < updateSequenceNumber
  )
    return err("delivery-unconfirmed");
  if ((await readLifecycle(connection))?.revision !== current.revision)
    return err("connection-unavailable");
  return ok<number, string>(value.updateSequenceNumber);
}

async function receiveDelivery(
  local: Descriptor,
  before: Lifecycle,
  decoded: NonNullable<ReturnType<typeof decodeHeaders>>,
  body: string,
) {
  const record = before.payload.record;
  const { metadata } = decoded;
  const { connectionId: connection, generation, operationId } = metadata;
  if (
    !before.revision ||
    !activePeer(record, connection, "incoming") ||
    generation !== String(record.credentialGeneration)
  )
    return notFound;
  const wire = revocationWire(local, record, true);
  const secret = await readPeerSecret<string>(connection, "operational");
  if (!wire || !validKey(secret)) return notFound;
  const { source, destination } = wire;
  const key = keys(
    secret,
    source,
    destination,
    connection,
    generation,
    "delivery",
  );
  const fields = requestFields(
    source,
    destination,
    metadata,
    body,
    destination,
  );
  const { reply } = await admitPeer(decoded, key, fields);
  if (!reply) return notFound;
  const unconfirmed = () => reply(503, '{"outcome":"unconfirmed"}');
  const refusal = () => reply(409, rejected);
  const candidate = readDeliveryCandidate(body, source.cloudId);
  if (!candidate) return refusal();
  const storageKey = exchangeDocumentKey(
    "destination",
    { connection, cloudId: local.cloudId },
    candidate.document,
  );
  const fence = { connection, revision: before.revision };
  const bodyDigest = digest(body);
  try {
    const outcome = await retainDelivery({
      candidate,
      fence,
      operationId,
      storageKey,
      bodyDigest,
    });
    if (outcome === "rejected") return refusal();
    if (outcome === "unconfirmed") return unconfirmed();
    return reply(
      200,
      JSON.stringify({
        outcome: "accepted",
        document: candidate.document,
        updateSequenceNumber: outcome.sequence,
      }),
    );
  } catch {
    return unconfirmed();
  }
}

function readDeliveryCandidate(body: string, cloudId: string) {
  try {
    const value = JSON.parse(body);
    if (
      value?.operation !== "deliver" ||
      Object.keys(value).length !== 4 ||
      !uniqueMembers(body) ||
      typeof value.document !== "string" ||
      typeof value.workdown !== "string" ||
      !value.document.startsWith(`ari:cloud:jira:${cloudId}:issue/`)
    )
      return;
    const candidate: RetainedDocument = {
      document: value.document,
      workdown: value.workdown,
      updateSequenceNumber: value.updateSequenceNumber,
    };
    if (validRetainedDocument(candidate)) return candidate;
  } catch {
    // Invalid signed bodies receive the same refusal as schema violations.
  }
  return undefined;
}

type DeliveryRetention = {
  candidate: RetainedDocument;
  fence: DeliveryFence;
  operationId: string;
  storageKey: string;
  bodyDigest: string;
};
type RetentionOutcome = { sequence: number } | "rejected" | "unconfirmed";

async function retainDelivery(
  delivery: DeliveryRetention,
): Promise<RetentionOutcome> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const outcome = await attemptRetention(delivery);
    if (outcome !== "retry") return outcome;
  }
  return "unconfirmed";
}

async function attemptRetention({
  candidate,
  fence,
  operationId,
  storageKey,
  bodyDigest,
}: DeliveryRetention): Promise<RetentionOutcome | "retry"> {
  const { connection, revision } = fence;
  const { document, updateSequenceNumber } = candidate;
  if ((await readLifecycle(connection))?.revision !== revision)
    return "unconfirmed";
  const existing = await readDeliveryReceipt(connection, operationId);
  if (existing) return replayDeliveryReceipt(existing, bodyDigest, fence);

  const current = await exchangeStore.read(storageKey);
  if (current && !validRetainedDocument(current)) return "unconfirmed";
  const {
    updateSequenceNumber: previous = 0,
    workdown,
    publishedSequence: sequence,
    notificationPending: pending,
    revision: retainedRevision,
  } = current ?? {};
  if (previous === updateSequenceNumber && workdown !== candidate.workdown)
    return "rejected";
  const retainedSequence = Math.max(previous, updateSequenceNumber);
  const receipt = {
    digest: bodyDigest,
    sequence: retainedSequence,
    expiresAt: Date.now() + 87_000_000,
  };

  // Same or older delivery: acknowledge the retained sequence, not a new job.
  try {
    if (previous >= updateSequenceNumber) {
      if (!retainedRevision) return "unconfirmed";
      await saveDeliveryReceipt(
        fence,
        operationId,
        receipt,
        storageKey,
        retainedRevision,
        document,
      );
      return { sequence: retainedSequence };
    }
    const committed = await exchangeStore.compareAndSet(
      storageKey,
      previous,
      retainedCandidate(candidate, current),
      { sequence, pending, revision: retainedRevision },
      { fence, operationId, receipt },
    );
    if (!committed) return "retry";
  } catch {
    // Observe an existing receipt on the next pass if commit was uncertain.
    return "retry";
  }

  await enqueueRetainedDelivery(connection, document, retainedSequence);
  return { sequence: retainedSequence };
}

async function replayDeliveryReceipt(
  receipt: { digest: string; expiresAt: number; sequence: number },
  bodyDigest: string,
  { connection, revision }: DeliveryFence,
): Promise<RetentionOutcome> {
  if (receipt.digest !== bodyDigest || receipt.expiresAt <= Date.now())
    return "rejected";
  if ((await readLifecycle(connection))?.revision !== revision)
    return "unconfirmed";
  return { sequence: receipt.sequence };
}

async function enqueueRetainedDelivery(
  connection: string,
  document: string,
  sequence: number,
) {
  try {
    await peerQueue.push({
      body: { connection, document, sequence, stage: "ingestion" },
      concurrency: { key: JSON.stringify([connection, document]), limit: 1 },
    });
  } catch {
    // Durable retention is independent of enqueue; status remains pending.
  }
}

type PeerMessage = {
  source: Descriptor;
  before: Lifecycle;
  decoded: NonNullable<ReturnType<typeof decodeHeaders>>;
  body: string;
};
type HandshakeReceipt = NonNullable<Lifecycle["payload"]["accepted"]>;
type CommitOutcome = "committed" | "rejected" | "unavailable";
type HandshakePhase = {
  destination: Descriptor;
  secretName: "bootstrap" | "operational";
  receiptField: "accepted" | "readied";
  successBody: string;
  eligibleAfterNonce: () => boolean;
  canCommit: () => boolean;
  commit: (
    receipt: HandshakeReceipt,
    key: SigningKeys,
  ) => Promise<CommitOutcome>;
};

function prepareAcceptance(
  { source, before, body, decoded }: PeerMessage,
  now: number,
): HandshakePhase | undefined {
  const record = before.payload.record;
  let proposed: ReturnType<typeof readAccept>;
  try {
    proposed = readAccept(body, source);
  } catch {
    return;
  }
  if (
    !proposed ||
    !uniqueMembers(body) ||
    proposed.destination.cloudId !== record.peer.cloudId ||
    proposed.destination.environmentId !== record.peer.environmentId ||
    !fresh(record, now)
  )
    return;
  const { destination, secret } = proposed;
  const id = decoded.metadata.connectionId;
  return {
    destination,
    secretName: "bootstrap",
    receiptField: "accepted",
    successBody: accepted,
    eligibleAfterNonce: () => fresh(record, Date.now()),
    canCommit: () => record.state === "pending",
    async commit(receipt, key) {
      if ((await storePeerSecret(id, "operational", secret)) !== secret)
        return "rejected";
      const storedKeys = await storePeerSecret(id, "receipt-keys", key, 600);
      if (
        storedKeys.request !== key.request ||
        storedKeys.response !== key.response ||
        !fresh(record, Date.now())
      )
        return "unavailable";
      await writeLifecycle(before, {
        ...before.payload,
        accepted: receipt,
        record: {
          ...record,
          state: "active",
          readiness: "unconfirmed",
          credentialGeneration: 1,
          peer: {
            cloudId: destination.cloudId,
            environmentId: destination.environmentId,
            installationId: destination.installationId,
          },
          peerEndpoint: destination.peerEndpoint,
        },
      });
      await removeBootstrap(id);
      return "committed";
    },
  };
}

function prepareReadiness({
  source,
  before,
}: PeerMessage): HandshakePhase | undefined {
  const record = before.payload.record;
  const destination = peerDescriptor(source, record);
  if (!destination) return;
  return {
    destination,
    secretName: "operational",
    receiptField: "readied",
    successBody: ready,
    eligibleAfterNonce: () => record.state === "active",
    canCommit: () => record.readiness !== "confirmed",
    async commit(receipt) {
      await writeLifecycle(before, {
        ...before.payload,
        readied: receipt,
        completedAt: receipt.committedAt,
        record: { ...record, readiness: "confirmed" },
      });
      await publishConnectionAudit("completed", record, receipt.committedAt);
      return "committed";
    },
  };
}

async function authenticateHandshake(
  { source, before, decoded, body }: PeerMessage,
  { destination, secretName, receiptField }: HandshakePhase,
  stage: "ready-peer" | "accept-peer",
) {
  const refuse = () =>
    connectionSetupLog(stage, "refused", undefined, "authorization");
  const { metadata } = decoded;
  const id = metadata.connectionId;
  const record = before.payload.record;
  const secret = await readPeerSecret<string>(id, secretName);
  const receipt = before.payload[receiptField];
  const bodyDigest = digest(body);
  const exact =
    receipt?.operationId === metadata.operationId &&
    receipt.digest === bodyDigest;
  const key =
    secretName === "bootstrap" && record.state === "active" && exact
      ? await readPeerSecret<SigningKeys>(id, "receipt-keys")
      : validKey(secret)
        ? keys(secret, source, destination, id, metadata.generation)
        : undefined;
  if (
    !key ||
    !validKey(key.request) ||
    !validKey(key.response) ||
    (secretName === "operational" && record.credentialGeneration !== 1)
  ) {
    refuse();
    return;
  }
  const fields = requestFields(source, destination, metadata, body);
  const admission = await admitPeer(decoded, key, fields);
  if (admission.error === "signature") refuse();
  if (!admission.reply) return;
  return { key, receipt, bodyDigest, exact, reply: admission.reply };
}

async function replayCompletionAudit(
  lifecycle: Lifecycle,
  phase: HandshakePhase,
) {
  const { record, completedAt } = lifecycle.payload;
  if (phase.receiptField === "readied" && completedAt !== undefined)
    await publishConnectionAudit("completed", record, completedAt);
}

async function finishHandshake(message: PeerMessage, phase: HandshakePhase) {
  const stage = phase.receiptField === "readied" ? "ready-peer" : "accept-peer";
  const authenticated = await authenticateHandshake(
    message,
    phase,
    stage,
  ).catch((error: unknown) => {
    connectionSetupLog(stage, "failed", undefined, "storage");
    throw error;
  });
  if (!authenticated) return notFound;
  const { key, receipt, bodyDigest, exact, reply } = authenticated;
  const { connectionId: id, operationId } = message.decoded.metadata;
  const refuse = () => {
    connectionSetupLog(stage, "refused", id, "invitation");
    return reply(409, rejected);
  };
  const succeed = () => {
    connectionSetupLog(
      stage,
      stage === "ready-peer" ? "ready" : "accepted",
      id,
    );
    return reply(200, phase.successBody);
  };
  if (!phase.eligibleAfterNonce()) return refuse();
  if (receipt) {
    if (!exact) return refuse();
    if (Date.now() >= receipt.committedAt + windowMs) {
      connectionSetupLog(stage, "unconfirmed", id, "invitation");
      return unavailable;
    }
    const latest = await readLifecycle(id);
    if (latest?.payload.record.state !== "active") return refuse();
    await replayCompletionAudit(latest, phase);
    return succeed();
  }
  if (!phase.canCommit()) return refuse();
  const identity = runtimeIdentity();
  const auditEvent: Parameters<typeof audit.publish>[0] = {
    specversion: "1.0" as const,
    source: audit.source,
    id: randomUUID(),
    time: new Date().toISOString(),
    type: "com.forge-ahead.rpc.attempt" as const,
    data: {
      ...identity,
      method: "connections.accept",
      correlationId: operationId,
      reason: "started",
    },
  };
  try {
    await audit.publish(auditEvent);
  } catch (error) {
    connectionSetupLog(stage, "failed", id, "audit");
    throw error;
  }
  const outcome = await phase
    .commit({ operationId, digest: bodyDigest, committedAt: Date.now() }, key)
    .catch((error: unknown) => {
      connectionSetupLog(stage, "failed", id, "storage");
      throw error;
    });
  if (outcome === "rejected") return refuse();
  if (outcome === "unavailable") {
    connectionSetupLog(stage, "failed", id, "storage");
    return unavailable;
  }
  return succeed();
}

function operationalHandshake(body: string): "ready" | "revoke" | undefined {
  try {
    const value = JSON.parse(body);
    const operation = value?.operation;
    if (operation !== "ready" && operation !== "revoke") return;
    if (Object.keys(value).length !== 1 || !uniqueMembers(body)) return;
    return operation;
  } catch {
    return;
  }
}

function refuse(
  stage: "accept-peer" | "ready-peer",
  detail: "wrong-state" | "not-acceptable",
) {
  connectionSetupLog(stage, "refused", undefined, "invitation", detail);
  return notFound;
}

async function runPeer(
  request: WebTriggerRequest & { userPath?: string },
  context: { installContext?: string },
): Promise<WebTriggerResponse> {
  const now = Date.now();
  const decoded = decodeHeaders(request.headers, now);
  const body = request.body;
  if (
    !decoded ||
    request.method !== "POST" ||
    request.userPath ||
    Object.keys(request.queryParameters ?? {}).length ||
    !body
  )
    return notFound;
  const bytes = Buffer.byteLength(body);
  if (bytes > 262144 * 6 + 2048) return notFound;
  const binding = peerBinding(context);
  if (!binding) return notFound;
  const source = await localDescriptor(binding);
  if (request.path !== new URL(source.peerEndpoint).pathname) return notFound;
  const id = decoded.metadata.connectionId;
  const before = await readLifecycle(id);
  if (!before || before.payload.record.connectionId !== id) return notFound;
  const record = before.payload.record;
  const bootstrap = decoded.metadata.generation === "0";
  // An incoming operational request gets the delivery path first. A hidden
  // delivery response can still be a revocation and must fall through.
  if (
    !bootstrap &&
    record.direction === "incoming" &&
    record.state === "active"
  ) {
    const response = await receiveDelivery(source, before, decoded, body);
    if (response !== notFound) return response;
  }
  if (bytes > 4096) return notFound;
  const operation = bootstrap ? "accept" : operationalHandshake(body);
  if (operation === "revoke")
    return receiveRevocation(source, before, decoded, body);
  // Not yet authenticated, so these refusals are logged without a Connection
  // ID; the sender sees only an unsigned 404 and this is the one local trace.
  const stage = bootstrap ? "accept-peer" : "ready-peer";
  if (
    !operation ||
    record.direction !== "outgoing" ||
    record.state === "revoked"
  ) {
    return refuse(stage, "wrong-state");
  }
  const message = { source, before, decoded, body };
  const phase =
    operation === "accept"
      ? prepareAcceptance(message, now)
      : prepareReadiness(message);
  if (!phase) {
    return refuse(stage, "not-acceptable");
  }
  return finishHandshake(message, phase);
}

export async function onPeer(
  request: WebTriggerRequest & { userPath?: string },
  context: { installContext?: string },
): Promise<WebTriggerResponse> {
  return withOperationalLogs(() =>
    withLogContext({ operation: "peer", requestId: randomUUID() }, async () => {
      try {
        return await runPeer(request, context);
      } catch {
        return unavailable;
      }
    }),
  );
}
