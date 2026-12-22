import { randomBytes, randomUUID } from "node:crypto";
import { publishConnectionAudit } from "../logging/audit";
import { connectionSetupLog, type SetupDetail } from "../logging/logging";
import {
  type Lifecycle,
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
import { peerDescriptor } from "./peer-endpoint";
import { authenticPeerReply, postPeer, rejected } from "./peer-transport";
import {
  type Descriptor,
  digest,
  keys,
  requestFields,
  validKey,
} from "./peer-wire";

const newSecret = () => randomBytes(32).toString("base64url");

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
