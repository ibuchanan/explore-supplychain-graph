import { type ConnectionPhase, connectionPhase } from "./connection-phase";
import type { Lifecycle } from "./connection-storage";

type Payload = Lifecycle["payload"];
type Direction = Payload["record"]["direction"];
type Receipt = NonNullable<Payload["accepted"]>;
/** A phase name, or `inconsistent:<reason>` for an inconsistent phase. */
type PhaseKey =
  | Exclude<ConnectionPhase["name"], "inconsistent">
  | `inconsistent:${Extract<ConnectionPhase, { name: "inconsistent" }>["reason"]}`;

const phaseKey = (phase: ConnectionPhase): PhaseKey =>
  phase.name === "inconsistent" ? `inconsistent:${phase.reason}` : phase.name;

/** The next payload, or the phase (or wrong direction) the transition refused. */
export type TransitionResult =
  { payload: Payload } | { disallowed: PhaseKey | "wrong-direction" };

/** A pure lifecycle change that may start only from the listed phases. */
type Transition<Input> = ((
  lifecycle: Lifecycle,
  now: number,
  input: Input,
) => TransitionResult) & {
  /** Whether the transition may start from this lifecycle at `now`. */
  allows: (lifecycle: Lifecycle, now: number) => boolean;
};

function transition<Input>(
  direction: Direction,
  from: readonly PhaseKey[],
  apply: (payload: Payload, input: Input, now: number) => Payload,
): Transition<Input> {
  const check = (
    lifecycle: Lifecycle,
    now: number,
  ): PhaseKey | "wrong-direction" =>
    lifecycle.payload.record.direction === direction
      ? phaseKey(connectionPhase(lifecycle, now))
      : "wrong-direction";
  const run = (lifecycle: Lifecycle, now: number, input: Input) => {
    const key = check(lifecycle, now);
    return key !== "wrong-direction" && from.includes(key)
      ? { payload: apply(lifecycle.payload, input, now) }
      : { disallowed: key };
  };
  return Object.assign(run, {
    allows: (lifecycle: Lifecycle, now: number) => {
      const key = check(lifecycle, now);
      return key !== "wrong-direction" && from.includes(key);
    },
  });
}

/** Identifies one send attempt; reused unchanged by every later send. */
type Attempt = { operationId: string; startedAt: number; digest: string };

// Count one more send; an existing attempt keeps its operation and start time.
const recordSend = (
  existing: Payload["accept"],
  { operationId, startedAt, digest }: Attempt,
) => ({
  operationId: existing?.operationId ?? operationId,
  startedAt: existing?.startedAt ?? startedAt,
  sends: (existing?.sends ?? 0) + 1,
  digest,
});

/** Named Peer Connection handshake transitions, for each side. */
export const handshake = {
  /**
   * Destination: persist an acceptance send before it leaves. An attempt
   * stored without acceptance progress still resends, as it did before ticket
   * 015; that phase carries no send window, so the caller checks it.
   */
  recordAcceptAttempt: transition<Attempt>(
    "incoming",
    [
      "invited",
      "acceptance-sending",
      "inconsistent:acceptance-attempt-without-progress",
    ],
    (payload, attempt) => ({
      ...payload,
      accept: recordSend(payload.accept, attempt),
      record: { ...payload.record, acceptanceProgress: "unconfirmed" },
    }),
  ),
  /**
   * Destination: persist a readiness send before it leaves. An active record
   * that never stored readiness still sends, as it did before ticket 015.
   */
  recordReadyAttempt: transition<Attempt>(
    "incoming",
    ["readiness-unconfirmed", "inconsistent:active-without-readiness"],
    (payload, attempt) => ({
      ...payload,
      ready: recordSend(payload.ready, attempt),
    }),
  ),
  /**
   * Destination: the Source verifiably accepted the recorded send. A reply to
   * the last send arrives after the budget closes, so that phase settles too.
   */
  accept: transition<void>(
    "incoming",
    ["acceptance-sending", "acceptance-unconfirmed"],
    (payload) => ({
      ...payload,
      record: {
        ...settled(payload.record),
        state: "active",
        credentialGeneration: 1,
        readiness: "unconfirmed",
      },
    }),
  ),
  /**
   * Destination: the Source verifiably refused the recorded send. The record
   * stays pending and reads as `refused`; the stored flag is unchanged so
   * records written before ticket 015 read the same way.
   */
  refuse: transition<void>(
    "incoming",
    ["acceptance-sending", "acceptance-unconfirmed"],
    (payload) => ({
      ...payload,
      record: settled(payload.record),
      refused: true,
    }),
  ),
  /** Destination: the Source verifiably confirmed readiness at `now`. */
  ready: transition<void>(
    "incoming",
    ["readiness-unconfirmed", "inconsistent:active-without-readiness"],
    (payload, _, now) => ({
      ...payload,
      record: {
        ...settled(payload.record),
        state: "active",
        credentialGeneration: 1,
        readiness: "confirmed",
      },
      completedAt: now,
    }),
  ),
  /** Source: commit a verified acceptance from the invited Destination. */
  commitAcceptance: transition<{
    receipt: Receipt;
    destination: {
      cloudId: string;
      environmentId: string;
      installationId: string;
      peerEndpoint: string;
    };
  }>("outgoing", ["invited"], (payload, { receipt, destination }) => ({
    ...payload,
    accepted: receipt,
    record: {
      ...payload.record,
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
  })),
  /** Source: commit verified readiness; completion is the commit time. */
  commitReadiness: transition<Receipt>(
    "outgoing",
    ["readiness-unconfirmed", "inconsistent:active-without-readiness"],
    (payload, receipt) => ({
      ...payload,
      readied: receipt,
      completedAt: receipt.committedAt,
      record: { ...payload.record, readiness: "confirmed" },
    }),
  ),
};

// A settled send no longer reports acceptance in progress.
function settled({ acceptanceProgress: _, ...record }: Payload["record"]) {
  return record;
}
