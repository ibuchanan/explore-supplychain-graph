import { randomBytes, randomUUID } from "node:crypto";
import type { CommandContext } from "../adapters/jira/jira";
import { humanActor, publishConnectionAudit } from "../logging/audit";
import { connectionSetupLog, type SetupDetail } from "../logging/logging";
import { connectionPhase, maxSends, windowMs } from "./connection-phase";
import {
  type Lifecycle,
  readPeerSecret,
  removeBootstrap,
  storePeerSecret,
  writeLifecycle,
} from "./connection-storage";
import { accepted, fresh, ready } from "./handshake-common";
import { handshake } from "./handshake-transitions";
import type { TransitionResult } from "./lifecycle-transition";
import { handshakeChannel } from "./peer-channel";
import { peerDescriptor } from "./peer-endpoint";
import { rejected } from "./peer-replies";
import { type Descriptor, digest, validKey } from "./peer-wire";

const newSecret = () => randomBytes(32).toString("base64url");

type OutboundRecord = Lifecycle["payload"]["record"];
type OutboundReply = {
  body: string;
  /** The transition a verified reply with this body settles the send with. */
  settle: typeof handshake.accept;
  refused?: true;
};
type OutboundPhase = {
  name: "accept" | "ready";
  uncertain: "acceptance-unconfirmed" | "readiness-unconfirmed";
  /** The phase in which this step has used its sends without a reply. */
  exhausted: "acceptance-exhausted" | "readiness-exhausted";
  secretName: "bootstrap" | "operational";
  generation: "0" | "1";
  canSend: (record: OutboundRecord, now: number) => boolean;
  provision?: (id: string) => Promise<string>;
  body: (destination: Descriptor, operational: string) => string;
  /** The transition that persists each send before it leaves. */
  attempt: typeof handshake.recordAcceptAttempt;
  replies: ReadonlyMap<number, OutboundReply>;
  cleanup?: (id: string) => Promise<void>;
};

const outboundPhases = {
  accept: {
    name: "accept",
    uncertain: "acceptance-unconfirmed",
    exhausted: "acceptance-exhausted",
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
    attempt: handshake.recordAcceptAttempt,
    replies: new Map<number, OutboundReply>([
      [200, { body: accepted, settle: handshake.accept }],
      [409, { body: rejected, settle: handshake.refuse, refused: true }],
    ]),
    cleanup: removeBootstrap,
  },
  ready: {
    name: "ready",
    uncertain: "readiness-unconfirmed",
    exhausted: "readiness-exhausted",
    secretName: "operational",
    generation: "1",
    canSend: () => true,
    body: () => '{"operation":"ready"}',
    attempt: handshake.recordReadyAttempt,
    replies: new Map<number, OutboundReply>([
      [200, { body: ready, settle: handshake.ready }],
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

export async function acceptPeer(
  before: Lifecycle,
  destination: Descriptor,
  context?: CommandContext,
) {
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
      context,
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
  return { record: current.payload.record, lifecycle: current } as const;
}

async function runOutboundPhase(
  phase: OutboundPhase,
  before: Lifecycle,
  source: Descriptor,
  destination: Descriptor,
  context: CommandContext | undefined,
) {
  const { record } = before.payload;
  const id = record.connectionId;
  const existing = before.payload[phase.name];
  const now = Date.now();
  if (!startable(phase, before, now))
    return { error: "invitation-rejected" } as const;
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
  if (progress.sends >= maxSends || now >= deadline)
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
  const sending = await writeLifecycle(
    before,
    allowedPayload(
      phase.attempt(before, now, {
        operationId: progress.operationId,
        startedAt: progress.startedAt,
        digest: bodyDigest,
      }),
    ),
  );
  return sendRecordedHandshake(
    phase,
    {
      sending,
      source,
      destination,
      secret,
      body,
      operationId: progress.operationId,
      deadline,
    },
    context,
  );
}

// A step starts only from a phase its attempt allows, so a refusal ends it. An
// exhausted step still reaches the send checks, which report why it stays
// unconfirmed without recording another attempt.
function startable(phase: OutboundPhase, before: Lifecycle, now: number) {
  if (phase.attempt.allows(before, now)) return true;
  const current = connectionPhase(before, now);
  return (
    current.name === phase.exhausted ||
    (current.name === "inconsistent" &&
      current.reason === "acceptance-attempt-without-progress")
  );
}

// Every check before an attempt write keeps the phase the attempt starts from,
// so a refused attempt is a defect and fails the step like a storage error.
function allowedPayload(result: TransitionResult) {
  if ("payload" in result) return result.payload;
  throw new Error(`Handshake attempt disallowed from ${result.disallowed}`);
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
  context: CommandContext | undefined,
) {
  const { record } = sending.payload;
  const id = record.connectionId;
  const sendingAt = Date.now();
  if (sendingAt >= deadline || !phase.canSend(record, sendingAt))
    return unconfirmed(phase, "send-window-closed");
  const channel = handshakeChannel(
    secret,
    { source, destination },
    id,
    phase.generation,
  );
  const metadata = channel.metadata(operationId, sendingAt);
  try {
    const { response, content, authentic } = await channel.post(metadata, body);
    // A 404 or 503 from the other site is deliberately unsigned, so status is
    // the only clue the sender gets about why it was not accepted.
    if (!authentic)
      return unconfirmed(phase, "unsigned-reply", response.status);
    const outcome = phase.replies.get(response.status);
    if (!outcome || content !== outcome.body)
      return unconfirmed(phase, "unexpected-reply", response.status);

    const settledAt = Date.now();
    const settlement = outcome.settle(sending, settledAt);
    if (!("payload" in settlement))
      return unconfirmed(phase, "wrong-state", response.status);
    const completedAt = phase.name === "ready" ? settledAt : undefined;
    const next = await writeLifecycle(sending, settlement.payload);
    if (completedAt !== undefined)
      await publishConnectionAudit(
        "completed",
        next.payload.record,
        completedAt,
        context?.callPath,
        context ? humanActor(context, "site-admin") : undefined,
      );
    if (phase.cleanup) await phase.cleanup(id);
    return outcome.refused
      ? ({ error: "invitation-rejected" } as const)
      : ({ lifecycle: next } as const);
  } catch {
    return unconfirmed(phase, "request-failed");
  }
}
