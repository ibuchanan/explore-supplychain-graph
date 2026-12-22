import { randomUUID } from "node:crypto";
import { audit, publishConnectionAudit } from "../logging/audit";
import { runtimeIdentity } from "../logging/log-events";
import { connectionSetupLog } from "../logging/logging";
import {
  type Lifecycle,
  readLifecycle,
  readPeerSecret,
  storePeerSecret,
  writeLifecycle,
} from "./connection-storage";
import {
  accepted,
  fresh,
  ready,
  removeBootstrap,
  windowMs,
} from "./handshake-common";
import {
  handshakeChannel,
  handshakeChannelWithKeys,
  type SigningKeys,
} from "./peer-channel";
import { isForgeEndpoint, peerDescriptor } from "./peer-endpoint";
import {
  notFound,
  rejected,
  unavailable,
  uniqueMembers,
} from "./peer-transport";
import {
  type Descriptor,
  type decodeHeaders,
  digest,
  uuid,
  validKey,
} from "./peer-wire";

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

// An accepted bootstrap replays with the keys retained at acceptance, because
// the bootstrap secret itself is already retired.
async function openChannel(
  parties: { source: Descriptor; destination: Descriptor },
  secretName: HandshakePhase["secretName"],
  id: string,
  generation: string,
  replay: boolean,
) {
  const channel = replay
    ? await readPeerSecret<SigningKeys>(id, "receipt-keys").then(
        (retained) =>
          retained &&
          handshakeChannelWithKeys(retained, parties, id, generation),
      )
    : await readPeerSecret<string>(id, secretName).then(
        (secret) =>
          validKey(secret) && handshakeChannel(secret, parties, id, generation),
      );
  return channel &&
    validKey(channel.key.request) &&
    validKey(channel.key.response)
    ? channel
    : undefined;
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
  const receipt = before.payload[receiptField];
  const bodyDigest = digest(body);
  const exact =
    receipt?.operationId === metadata.operationId &&
    receipt.digest === bodyDigest;
  const channel = await openChannel(
    { source, destination },
    secretName,
    id,
    metadata.generation,
    secretName === "bootstrap" && record.state === "active" && exact,
  );
  if (
    !channel ||
    (secretName === "operational" && record.credentialGeneration !== 1)
  ) {
    refuse();
    return;
  }
  const admission = await channel.admit(decoded, body);
  if (admission.error === "signature") refuse();
  if (!admission.reply) return;
  return {
    key: channel.key,
    receipt,
    bodyDigest,
    exact,
    reply: admission.reply,
  };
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

export function operationalHandshake(
  body: string,
): "ready" | "revoke" | undefined {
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

export async function receiveHandshake(
  message: PeerMessage,
  operation: "accept" | "ready" | undefined,
  now: number,
) {
  const { record } = message.before.payload;
  // Not yet authenticated, so these refusals are logged without a Connection
  // ID; the sender sees only an unsigned 404 and this is the one local trace.
  const stage =
    message.decoded.metadata.generation === "0" ? "accept-peer" : "ready-peer";
  if (
    !operation ||
    record.direction !== "outgoing" ||
    record.state === "revoked"
  )
    return refuse(stage, "wrong-state");
  const phase =
    operation === "accept"
      ? prepareAcceptance(message, now)
      : prepareReadiness(message);
  if (!phase) return refuse(stage, "not-acceptable");
  return finishHandshake(message, phase);
}
