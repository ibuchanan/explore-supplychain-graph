import { randomUUID } from "node:crypto";
import { enqueueRetry } from "../exchange/retry-queue";
import { scheduleWithdrawal } from "../exchange/withdrawal";
import { audit, peerAuditEvent, publishPeerTarget } from "../logging/audit";
import { retireAutomationCredential } from "../publication/automation-webhook";
import {
  deletePeerSecret,
  type Lifecycle,
  readLifecycle,
  readPeerSecret,
  revocationWindowMs,
  storePeerSecret,
  writeLifecycle,
} from "./connection-storage";
import { peerParties, revocationChannel } from "./peer-channel";
import {
  localDescriptor,
  peerBinding,
  type RuntimeBinding,
} from "./peer-endpoint";
import { notFound, rejected } from "./peer-replies";
import {
  notificationRetryDelays,
  notificationWindowClosed,
  type RevokeInput,
  revocation as transitions,
  type Settlement,
} from "./revocation-transitions";
import {
  type Descriptor,
  type decodeHeaders,
  digest,
  uuid,
  validKey,
} from "./peer-wire";

const revokeBody = '{"operation":"revoke"}';
const revokedBody = '{"outcome":"revoked"}';

const generation = (state: Lifecycle) =>
  state.payload.record.credentialGeneration ??
  (state.payload.record.direction === "incoming" && state.payload.accept
    ? 1
    : undefined);

// Revoke through the transition, then retire every credential except the
// revocation one, which is retained for the notification window.
async function tombstone(
  before: Lifecycle,
  notice: RevokeInput,
  secret?: string,
) {
  const id = before.payload.record.connectionId;
  // Captured before the credential is stored, so the window ends first.
  const now = Date.now();
  let input = notice;
  if (secret) {
    const retained = await storePeerSecret(
      id,
      "revocation",
      secret,
      revocationWindowMs / 1000,
    ).catch(() => undefined);
    if (retained !== secret) {
      if (input.notification === "acknowledged")
        throw Error("Revocation credential unavailable");
      input = { notification: "failed" };
    }
  }
  const revoked = transitions.revoke(before, now, input);
  if ("disallowed" in revoked)
    throw Error(`Revocation refused from ${revoked.disallowed}`);
  const next = await writeLifecycle(before, revoked.payload);
  // Use the existing queue; the durable tombstone is authoritative if enqueue fails.
  await Promise.allSettled([
    ...["bootstrap", "receipt-keys", "operational"].map((key) =>
      deletePeerSecret(id, key),
    ),
    retireAutomationCredential(next.payload.record),
    ...(next.payload.record.direction === "incoming" &&
    input.notification === "acknowledged"
      ? [scheduleWithdrawal(id)]
      : []),
  ]);
  return next;
}

/** The revoked lifecycle; read its phase for the notification an Admin sees. */
export async function revokePeer(
  before: Lifecycle,
  binding: RuntimeBinding,
): Promise<Lifecycle> {
  const { record } = before.payload;
  if (record.state === "revoked") {
    // The tombstone remains authoritative; a Destination admin can retry deletion.
    await retireAutomationCredential(record);
    return before;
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
    current = validKey(secret)
      ? await tombstone(
          before,
          { notification: "pending", operationId: randomUUID() },
          secret,
        )
      : await tombstone(before, {
          notification: bound ? "failed" : "not-applicable",
        });
  } catch (error) {
    const latest = await readLifecycle(record.connectionId);
    if (latest?.payload.record.state === "revoked") return latest;
    throw error;
  }
  if (current.payload.revocation) {
    // Once the tombstone is durable, a transport failure cannot fail the Command.
    await sendRevocation(current, binding).catch(() => undefined);
  }
  if (record.direction === "incoming")
    await scheduleWithdrawal(record.connectionId).catch(() => undefined);
  if (current.payload.revocation) {
    // A reply too late to settle leaves the notification pending with a retry
    // queued; its phase reports it as inspection does, never as in progress.
    return (
      (await readLifecycle(record.connectionId).catch(() => undefined)) ??
      current
    );
  }
  return current;
}

type RevocationProgress = NonNullable<Lifecycle["payload"]["revocation"]>;
type Settled = Settlement["status"];

// Settle only through the transition; it refuses a late acknowledgment.
async function settle(current: Lifecycle, status: Settled) {
  const next = transitions.settleNotification(current, Date.now(), { status });
  if ("disallowed" in next) return false;
  await writeLifecycle(current, next.payload);
  return true;
}

// Everything needed to sign a revocation, or undefined if any of it is gone.
async function revocationRoute(
  record: Lifecycle["payload"]["record"],
  binding: RuntimeBinding,
) {
  const local = await localDescriptor(binding).catch(() => undefined);
  const parties = local && peerParties(local, record, false);
  const secret = await readPeerSecret<string>(
    record.connectionId,
    "revocation",
  );
  if (!parties || !validKey(secret) || !record.credentialGeneration) return;
  return { parties, secret, generation: String(record.credentialGeneration) };
}

async function queueRevocationRetry(
  connectionId: string,
  { operationId }: RevocationProgress,
  sends: number,
) {
  const delay = notificationRetryDelays[sends - 1];
  if (delay === undefined) return false;
  return enqueueRetry(
    { kind: "peer-revocation", connectionId, operationId, sends },
    {
      delayInSeconds: delay + Math.floor(Math.random() * 3),
      concurrencyKey: `peer-revocation:${connectionId}`,
    },
  ).then(
    () => true,
    () => false,
  );
}

// Only a signed reply can settle the notification, and the settle transition
// refuses one read after the window; anything else leaves the queued retry to
// try again.
async function postRevocation(
  route: NonNullable<Awaited<ReturnType<typeof revocationRoute>>>,
  { connectionId }: Lifecycle["payload"]["record"],
  { operationId }: RevocationProgress,
): Promise<Settled | undefined> {
  const channel = revocationChannel(
    route.secret,
    route.parties,
    connectionId,
    route.generation,
  );
  try {
    const { response, content, authentic } = await channel.post(
      channel.metadata(operationId),
      revokeBody,
    );
    if (!authentic) return;
    if (response.status === 200 && content === revokedBody)
      return "acknowledged";
    if (response.status === 409 && content === rejected) return "failed";
  } catch {
    // Unverified transport outcomes can consume the still-queued retry.
  }
  return;
}

// A closed window or spent budget gives up; anything else has nothing to send.
const givesUp: ReadonlySet<string> = new Set([
  "window-closed",
  "budget-exhausted",
]);

async function sendRevocation(before: Lifecycle, binding: RuntimeBinding) {
  const send = transitions.recordNotificationSend(before, Date.now());
  if ("disallowed" in send) {
    if (givesUp.has(send.disallowed)) await settle(before, "failed");
    return;
  }
  const route = await revocationRoute(before.payload.record, binding);
  if (!route) {
    await settle(before, "failed");
    return;
  }
  await deliverRevocation(await writeLifecycle(before, send.payload), route);
}

// Queue the next retry, then post the recorded send and settle on its reply.
async function deliverRevocation(
  current: Lifecycle,
  route: NonNullable<Awaited<ReturnType<typeof revocationRoute>>>,
) {
  const { record, revocation } = current.payload;
  // The send transition always leaves a recorded send.
  if (!revocation) return;
  const queued = await queueRevocationRetry(
    record.connectionId,
    revocation,
    revocation.sends,
  );
  if (notificationWindowClosed(current.payload, Date.now())) {
    await settle(current, "failed");
    return;
  }
  const status = await postRevocation(route, record, revocation);
  if (status && (await settle(current, status))) return;
  if (!queued) await settle(current, "failed");
}

// Commit the peer's verified revocation; false if the transition refuses it.
async function commitPeerRevocation(
  before: Lifecycle,
  receipt: NonNullable<Lifecycle["payload"]["revocationReceipt"]>,
  secret: string,
) {
  if (before.payload.record.state !== "revoked") {
    await tombstone(before, { notification: "acknowledged", receipt }, secret);
    return true;
  }
  const settled = transitions.settleNotification(before, Date.now(), {
    status: "acknowledged",
    receipt,
  });
  if ("disallowed" in settled) return false;
  await writeLifecycle(before, settled.payload);
  return true;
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
  const channel = revocationChannel(secret, wire, id, metadata.generation);
  if (expired()) return notFound;
  const { reply } = await channel.admit(decoded, body);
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
  const { operationId } = metadata;
  await audit.publish(
    peerAuditEvent("attempt", "connections.revoke", operationId, "started"),
  );
  if (expired()) return notFound;
  if (!(await commitPeerRevocation(before, receipt, secret))) return notFound;
  await audit.publish(
    peerAuditEvent("outcome", "connections.revoke", operationId, "succeeded"),
  );
  await publishPeerTarget("connections.revoke", record);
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
