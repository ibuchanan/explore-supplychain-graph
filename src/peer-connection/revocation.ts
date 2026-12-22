import { randomUUID } from "node:crypto";
import { scheduleWithdrawal } from "../exchange/withdrawal";
import { audit } from "../logging/audit";
import { runtimeIdentity } from "../logging/log-events";
import { retireAutomationCredential } from "../publication/automation-webhook";
import {
  deletePeerSecret,
  inspectedRecord,
  type Lifecycle,
  readLifecycle,
  readPeerSecret,
  revocationWindowMs,
  storePeerSecret,
  writeLifecycle,
} from "./connection-storage";
import { type Binding, localDescriptor, peerBinding } from "./peer-endpoint";
import {
  admitPeer,
  authenticPeerReply,
  notFound,
  peerParties,
  peerQueue,
  postPeer,
  rejected,
} from "./peer-transport";
import {
  type Descriptor,
  type decodeHeaders,
  digest,
  keys,
  requestFields,
  uuid,
  validKey,
} from "./peer-wire";

const revokeBody = '{"operation":"revoke"}';
const revokedBody = '{"outcome":"revoked"}';
const retryDelays = [5, 15, 45];

const generation = (state: Lifecycle) =>
  state.payload.record.credentialGeneration ??
  (state.payload.record.direction === "incoming" && state.payload.accept
    ? 1
    : undefined);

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
  const wire = local && peerParties(local, record, false);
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

export async function receiveRevocation(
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
  const wire = peerParties(local, record, true);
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
