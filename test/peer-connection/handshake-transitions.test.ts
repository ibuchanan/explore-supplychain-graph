import { describe, expect, it } from "vitest";
import type { Lifecycle } from "../../src/peer-connection/connection-storage";
import { handshake } from "../../src/peer-connection/handshake-transitions";

// Starting phases come from the ticket 014 phase table; resulting payloads are
// the ones the handshake wrote before ticket 015, written out by hand.
const now = Date.parse("2026-12-24T12:00:00.000Z");
const later = new Date(now + 3_600_000).toISOString();
const id = "11111111-1111-4111-8111-111111111111";
const peer = {
  cloudId: "22222222-2222-4222-8222-222222222222",
  environmentId: "33333333-3333-4333-8333-333333333333",
};

type Record = Lifecycle["payload"]["record"];
const lifecycle = (
  record: Partial<Record>,
  payload: Omit<Partial<Lifecycle["payload"]>, "record"> = {},
): Lifecycle => ({
  revision: "44444444-4444-4444-8444-444444444444",
  payload: {
    record: {
      connectionId: id,
      peer,
      invitationExpiresAt: later,
      direction: "incoming",
      state: "pending",
      ...record,
    },
    ...payload,
  },
});

const earlier = new Date(now - 1).toISOString();
// One accept send started a second ago; three sends exhaust the budget.
const sent = (sends: number) => ({
  accept: { operationId: id, startedAt: now - 1000, sends, digest: "d" },
});
const active = (readiness?: "unconfirmed" | "confirmed") =>
  ({
    state: "active",
    ...(readiness && { readiness, credentialGeneration: 1 }),
  }) as const;
const receipt = { operationId: id, digest: "d", committedAt: now - 1000 };

// One lifecycle per starting phase, keyed by the phase each transition names.
const phases = {
  "invited (Destination)": lifecycle({}),
  "invited (Source)": lifecycle({ direction: "outgoing" }),
  "invitation-expired": lifecycle({ invitationExpiresAt: earlier }),
  "acceptance-sending": lifecycle(
    { acceptanceProgress: "unconfirmed" },
    sent(1),
  ),
  "acceptance-unconfirmed": lifecycle(
    { acceptanceProgress: "unconfirmed" },
    sent(3),
  ),
  refused: lifecycle({}, { ...sent(1), refused: true }),
  "readiness-unconfirmed (Destination)": lifecycle(active("unconfirmed")),
  "readiness-unconfirmed (Source)": lifecycle(
    { direction: "outgoing", ...active("unconfirmed") },
    { accepted: receipt },
  ),
  "ready (Destination)": lifecycle(active("confirmed")),
  "ready (Source)": lifecycle(
    { direction: "outgoing", ...active("confirmed") },
    { accepted: receipt, readied: receipt, completedAt: now - 1000 },
  ),
  revoked: lifecycle({
    state: "revoked",
    credentialGeneration: 1,
    revocationNotification: "acknowledged",
  }),
  "active without readiness (Destination)": lifecycle(active()),
  "active without readiness (Source)": lifecycle({
    direction: "outgoing",
    ...active(),
  }),
  "refused but active": lifecycle(active("unconfirmed"), { refused: true }),
  "acceptance attempt without progress": lifecycle({}, sent(1)),
} satisfies { [phase: string]: Lifecycle };
type Phase = keyof typeof phases;
// What each catalog entry reads as under the ticket 014 phase table.
const phaseKeys: { [phase in Phase]: string } = {
  "invited (Destination)": "invited",
  "invited (Source)": "invited",
  "invitation-expired": "invitation-expired",
  "acceptance-sending": "acceptance-sending",
  "acceptance-unconfirmed": "acceptance-unconfirmed",
  refused: "refused",
  "readiness-unconfirmed (Destination)": "readiness-unconfirmed",
  "readiness-unconfirmed (Source)": "readiness-unconfirmed",
  "ready (Destination)": "ready",
  "ready (Source)": "ready",
  revoked: "revoked",
  "active without readiness (Destination)":
    "inconsistent:active-without-readiness",
  "active without readiness (Source)": "inconsistent:active-without-readiness",
  "refused but active": "inconsistent:refused-not-pending",
  "acceptance attempt without progress":
    "inconsistent:acceptance-attempt-without-progress",
};
// Destination transitions refuse Source records whatever their phase.
const sourceSide = (phase: Phase) =>
  phase.endsWith("(Source)") ? "outgoing" : "incoming";

// Each transition with a valid input and the catalog phases it may start from.
const allowed: {
  [name in keyof typeof handshake]: { input: never; from: Phase[] };
} = {
  recordAcceptAttempt: {
    input: { operationId: id, startedAt: now, digest: "d" } as never,
    from: [
      "invited (Destination)",
      "acceptance-sending",
      "acceptance attempt without progress",
    ],
  },
  recordReadyAttempt: {
    input: { operationId: id, startedAt: now, digest: "r" } as never,
    from: [
      "readiness-unconfirmed (Destination)",
      "active without readiness (Destination)",
    ],
  },
  // A verified reply settles the recorded send, even one made at the limit.
  accept: {
    input: undefined as never,
    from: ["acceptance-sending", "acceptance-unconfirmed"],
  },
  refuse: {
    input: undefined as never,
    from: ["acceptance-sending", "acceptance-unconfirmed"],
  },
  ready: {
    input: undefined as never,
    from: [
      "readiness-unconfirmed (Destination)",
      "active without readiness (Destination)",
    ],
  },
  commitAcceptance: {
    input: { receipt, destination: {} } as never,
    from: ["invited (Source)"],
  },
  commitReadiness: {
    input: receipt as never,
    from: [
      "readiness-unconfirmed (Source)",
      "active without readiness (Source)",
    ],
  },
};

describe.each(Object.entries(allowed))(
  "handshake.%s",
  (name, { input, from }) => {
    const run = handshake[name as keyof typeof handshake];
    const direction = sourceSide(from[0] as Phase);
    it.each(
      Object.keys(phases).filter((phase) => !from.includes(phase as Phase)),
    )("rejects %s", (phase) => {
      const start = phases[phase as Phase];
      expect(run(start, now, input)).toEqual({
        disallowed:
          sourceSide(phase as Phase) === direction
            ? phaseKeys[phase as Phase]
            : "wrong-direction",
      });
      expect(run.allows(start, now)).toBe(false);
    });
    it.each(from)("starts from %s", (phase) => {
      expect(run(phases[phase], now, input)).toHaveProperty("payload");
      expect(run.allows(phases[phase], now)).toBe(true);
    });
  },
);

describe("handshake.recordAcceptAttempt", () => {
  it("counts a resend under the attempt's original operation", () => {
    const result = handshake.recordAcceptAttempt(
      phases["acceptance-sending"],
      now,
      { operationId: "other", startedAt: now, digest: "d" },
    );
    expect(result).toEqual({
      payload: expect.objectContaining({
        accept: {
          operationId: id,
          startedAt: now - 1000,
          sends: 2,
          digest: "d",
        },
      }),
    });
  });

  it("records the first acceptance send from an invitation", () => {
    const result = handshake.recordAcceptAttempt(lifecycle({}), now, {
      operationId: id,
      startedAt: now,
      digest: "d",
    });
    expect(result).toEqual({
      payload: {
        record: {
          connectionId: id,
          peer,
          invitationExpiresAt: later,
          direction: "incoming",
          state: "pending",
          acceptanceProgress: "unconfirmed",
        },
        accept: { operationId: id, startedAt: now, sends: 1, digest: "d" },
      },
    });
  });
});

describe("handshake.recordReadyAttempt", () => {
  it("records a readiness send and leaves the record unchanged", () => {
    const start = phases["readiness-unconfirmed (Destination)"];
    const result = handshake.recordReadyAttempt(start, now, {
      operationId: id,
      startedAt: now,
      digest: "r",
    });
    expect(result).toEqual({
      payload: {
        record: start.payload.record,
        ready: { operationId: id, startedAt: now, sends: 1, digest: "r" },
      },
    });
  });
});

describe("handshake.accept", () => {
  it("activates the Connection and keeps the settled attempt", () => {
    const result = handshake.accept(phases["acceptance-unconfirmed"], now);
    expect(result).toEqual({
      payload: {
        record: {
          connectionId: id,
          peer,
          invitationExpiresAt: later,
          direction: "incoming",
          state: "active",
          credentialGeneration: 1,
          readiness: "unconfirmed",
        },
        ...sent(3),
      },
    });
  });
});

describe("handshake.refuse", () => {
  it("leaves the Connection pending and reads as refused", () => {
    const result = handshake.refuse(phases["acceptance-sending"], now);
    expect(result).toEqual({
      payload: {
        record: {
          connectionId: id,
          peer,
          invitationExpiresAt: later,
          direction: "incoming",
          state: "pending",
        },
        ...sent(1),
        refused: true,
      },
    });
    if ("payload" in result)
      expect(handshake.accept.allows({ revision: "r", ...result }, now)).toBe(
        false,
      );
  });
});

describe("handshake.ready", () => {
  it("confirms readiness and records when the handshake completed", () => {
    const result = handshake.ready(
      phases["active without readiness (Destination)"],
      now,
    );
    expect(result).toEqual({
      payload: {
        record: {
          connectionId: id,
          peer,
          invitationExpiresAt: later,
          direction: "incoming",
          state: "active",
          credentialGeneration: 1,
          readiness: "confirmed",
        },
        completedAt: now,
      },
    });
  });
});

describe("handshake.commitAcceptance", () => {
  it("activates the Source record with the accepting Destination", () => {
    const destination = {
      cloudId: "55555555-5555-4555-8555-555555555555",
      environmentId: "66666666-6666-4666-8666-666666666666",
      installationId: "77777777-7777-4777-8777-777777777777",
      peerEndpoint: "https://destination.example/peer",
    };
    const result = handshake.commitAcceptance(phases["invited (Source)"], now, {
      receipt,
      destination,
    });
    expect(result).toEqual({
      payload: {
        record: {
          connectionId: id,
          invitationExpiresAt: later,
          direction: "outgoing",
          state: "active",
          readiness: "unconfirmed",
          credentialGeneration: 1,
          peer: {
            cloudId: "55555555-5555-4555-8555-555555555555",
            environmentId: "66666666-6666-4666-8666-666666666666",
            installationId: "77777777-7777-4777-8777-777777777777",
          },
          peerEndpoint: "https://destination.example/peer",
        },
        accepted: receipt,
      },
    });
  });
});

describe("handshake.commitReadiness", () => {
  it("confirms readiness at the time the Source committed it", () => {
    const readied = { operationId: id, digest: "r", committedAt: now - 5 };
    const result = handshake.commitReadiness(
      phases["readiness-unconfirmed (Source)"],
      now,
      readied,
    );
    expect(result).toEqual({
      payload: {
        record: {
          connectionId: id,
          peer,
          invitationExpiresAt: later,
          direction: "outgoing",
          state: "active",
          readiness: "confirmed",
          credentialGeneration: 1,
        },
        accepted: receipt,
        readied,
        completedAt: now - 5,
      },
    });
  });
});
