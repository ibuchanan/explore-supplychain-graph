import { err, ok, type Result } from "@forge-ahead/errors";
import { describe, expect, it, vi } from "vitest";
import {
  exchangeDocumentKey,
  type RetainedDocument,
} from "../../src/exchange/retained-state";
import {
  createSourceWorkdown,
  type SourceTarget,
} from "../../src/exchange/source-workdown";
import { document, memory, workdown } from "./exchange-fixtures";

// Characterizes what `deliver` reports for a candidate that is already
// retained with a delivery stage, before any new send is attempted.
const now = Date.parse("2026-12-24T10:00:00.000Z");
const at = (offsetMs: number) => new Date(now + offsetMs).toISOString();
const loopback = {
  cloudId: "00000000-0000-4000-8000-000000000001",
  connection: "development-loopback",
};
const peer = { ...loopback, connection: "peer-connection" };
const peerAttempt = {
  operationId: "11111111-1111-4111-8111-000000000018",
  startedAt: now - 1000,
};

type Delivery = NonNullable<RetainedDocument["delivery"]>;
const stage = (overrides: Partial<Delivery>): Delivery =>
  ({
    sequence: 3,
    lastSuccessfulSequence: 2,
    attempts: 1,
    lastFailure: null,
    nextAttemptAt: null,
    ...overrides,
  }) as Delivery;
const pendingStage = stage({ state: "pending", attempts: 0 });
const running = stage({ state: "running" });
const succeeded = stage({ state: "succeeded", lastSuccessfulSequence: 3 });
const failed = (lastFailure: Delivery["lastFailure"]) =>
  stage({ state: "failed", lastFailure });
const exhausted = stage({ state: "exhausted", lastFailure: "unknown" });
const unsupported = stage({
  state: "retry-delay-unsupported",
  lastFailure: "rate-limited",
});
const retrying = (offsetMs: number) =>
  stage({
    state: "retrying",
    lastFailure: "unknown",
    nextAttemptAt: at(offsetMs),
  });

async function deliverRetained(
  delivery: Delivery,
  options: {
    peerDelivery?: RetainedDocument["peerDelivery"];
    revision?: string;
  } = {},
) {
  const binding = options.peerDelivery ? peer : loopback;
  const store = memory();
  await store.compareAndSet(
    exchangeDocumentKey("source", binding, document),
    0,
    {
      document,
      workdown,
      updateSequenceNumber: 3,
      delivery,
      ...(options.peerDelivery ? { peerDelivery: options.peerDelivery } : {}),
    },
  );
  const receive = vi.fn(async (): Promise<Result<number, string>> => ok(3));
  const source = createSourceWorkdown(
    {
      store,
      now: () => now,
      random: () => 0,
      outgoingRevision: async () => options.revision,
    },
    receive,
  );
  const target: SourceTarget = options.peerDelivery
    ? {
        loopback: false,
        fence: { connection: peer.connection, revision: "revision" },
      }
    : { loopback: true };
  const result = await source.deliver(binding, { document, workdown }, target);
  return { result, sent: receive.mock.calls.length };
}

const unconfirmed = err("delivery-unconfirmed");
const unavailable = err("connection-unavailable");

describe("Source delivery outcome for a retained candidate", () => {
  it.each<[string, Delivery, Result<number, string>, number]>([
    ["pending", pendingStage, ok(3), 1],
    ["running", running, ok(3), 1],
    ["succeeded", succeeded, ok(3), 0],
    ["failed authorization", failed("authorization"), unconfirmed, 0],
    ["failed validation", failed("validation"), unconfirmed, 0],
    ["exhausted", exhausted, unconfirmed, 0],
    ["retry delay unsupported", unsupported, unconfirmed, 0],
    ["retrying, not yet due", retrying(1), unconfirmed, 0],
    ["retrying, due at the boundary", retrying(0), ok(3), 1],
  ])("loopback %s", async (_label, delivery, expected, sends) => {
    expect(await deliverRetained(delivery)).toEqual({
      result: expected,
      sent: sends,
    });
  });

  it.each<[string, Delivery, Result<number, string>, number]>([
    ["pending", pendingStage, ok(3), 1],
    ["running", running, ok(3), 1],
    ["succeeded", succeeded, ok(3), 0],
    // A definitive peer refusal is reported as such, not as unconfirmed.
    ["failed authorization", failed("authorization"), unavailable, 0],
    ["failed validation", failed("validation"), unconfirmed, 0],
    ["exhausted", exhausted, unconfirmed, 0],
    ["retry delay unsupported", unsupported, unconfirmed, 0],
    ["retrying, not yet due", retrying(1), unconfirmed, 0],
    ["retrying, due at the boundary", retrying(0), ok(3), 1],
  ])("peer %s", async (_label, delivery, expected, sends) => {
    expect(
      await deliverRetained(delivery, {
        peerDelivery: peerAttempt,
        revision: "revision",
      }),
    ).toEqual({ result: expected, sent: sends });
  });

  it("reports the accepted peer sequence, not the retained one", async () => {
    expect(
      await deliverRetained(succeeded, {
        peerDelivery: { ...peerAttempt, acceptedSequence: 5 },
        revision: "revision",
      }),
    ).toEqual({ result: ok(5), sent: 0 });
  });

  it.each<[string, Delivery]>([
    ["pending", pendingStage],
    ["succeeded", succeeded],
    ["failed validation", failed("validation")],
  ])(
    "reports an unavailable peer revision before the %s stage",
    async (_label, delivery) => {
      expect(
        await deliverRetained(delivery, { peerDelivery: peerAttempt }),
      ).toEqual({ result: unavailable, sent: 0 });
    },
  );
});
