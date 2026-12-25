import { err, ok } from "@forge-ahead/errors";
import { describe, expect, it } from "vitest";
import {
  type RetentionDecision,
  type RetentionInputs,
  retentionDecision,
  type SourceDecision,
  sourceDeliveryDecision,
} from "../../src/exchange/delivery-decisions";
import type { RetainedDocument } from "../../src/exchange/retained-state";
import { document, workdown } from "./exchange-fixtures";

const now = Date.parse("2026-12-24T10:00:00.000Z");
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
const peer = { operationId: "operation", startedAt: now - 1000 };
const fence = { connection: "peer-connection", revision: "revision" };

const attempt: SourceDecision = { kind: "attempt" };
const report = (result: SourceDecision & { kind: "report" }) => result;
const accepted = (sequence: number) =>
  report({ kind: "report", result: ok(sequence) });
const unconfirmed = report({
  kind: "report",
  result: err("delivery-unconfirmed"),
});
const unavailable = report({
  kind: "report",
  result: err("connection-unavailable"),
});

type Row = [
  string,
  Delivery | undefined,
  RetainedDocument["peerDelivery"],
  typeof fence | undefined,
  SourceDecision,
];

describe("sourceDeliveryDecision", () => {
  it.each<Row>([
    ["no stage yet", undefined, undefined, undefined, attempt],
    [
      "pending",
      stage({ state: "pending", attempts: 0 }),
      undefined,
      undefined,
      attempt,
    ],
    ["running", stage({ state: "running" }), undefined, undefined, attempt],
    [
      "succeeded",
      stage({ state: "succeeded" }),
      undefined,
      undefined,
      accepted(3),
    ],
    ["succeeded peer", stage({ state: "succeeded" }), peer, fence, accepted(3)],
    [
      "succeeded peer with a newer acknowledgment",
      stage({ state: "succeeded" }),
      { ...peer, acceptedSequence: 5 },
      fence,
      accepted(5),
    ],
    [
      "loopback authorization failure",
      stage({ state: "failed", lastFailure: "authorization" }),
      undefined,
      undefined,
      unconfirmed,
    ],
    [
      "peer authorization refusal",
      stage({ state: "failed", lastFailure: "authorization" }),
      peer,
      fence,
      unavailable,
    ],
    [
      "peer validation failure",
      stage({ state: "failed", lastFailure: "validation" }),
      peer,
      fence,
      unconfirmed,
    ],
    [
      "exhausted",
      stage({ state: "exhausted", lastFailure: "unknown" }),
      undefined,
      undefined,
      unconfirmed,
    ],
    [
      "retrying, not yet due",
      stage({
        state: "retrying",
        lastFailure: "unknown",
        nextAttemptAt: new Date(now + 1).toISOString(),
      }),
      undefined,
      undefined,
      unconfirmed,
    ],
    [
      "retrying, due at the boundary",
      stage({
        state: "retrying",
        lastFailure: "unknown",
        nextAttemptAt: new Date(now).toISOString(),
      }),
      undefined,
      undefined,
      attempt,
    ],
    // An unavailable peer revision is reported before the stage is consulted.
    [
      "peer without a revision, pending",
      stage({ state: "pending", attempts: 0 }),
      peer,
      undefined,
      unavailable,
    ],
    [
      "peer without a revision, succeeded",
      stage({ state: "succeeded" }),
      peer,
      undefined,
      unavailable,
    ],
  ])("%s", (_label, delivery, peerDelivery, peerFence, expected) => {
    expect(
      sourceDeliveryDecision(
        {
          updateSequenceNumber: 3,
          ...(delivery ? { delivery } : {}),
          ...(peerDelivery ? { peerDelivery } : {}),
        },
        peerFence,
        now,
      ),
    ).toEqual(expected);
  });
});

describe("retentionDecision", () => {
  const digest = "body-digest";
  const changed = workdown.replace(
    "No description provided.",
    "Updated content.",
  );
  const incoming = { document, workdown, updateSequenceNumber: 12 };
  const inputs = (known: Partial<RetentionInputs>): RetentionInputs => ({
    candidate: incoming,
    bodyDigest: digest,
    now,
    ...known,
  });
  const stored = (updateSequenceNumber: number, body = workdown) => ({
    document,
    workdown: body,
    updateSequenceNumber,
    revision: "retained",
  });
  // Receipts last one day plus ten minutes beyond the 24-hour send window.
  const receiptFor = (sequence: number) => ({
    digest,
    sequence,
    expiresAt: now + 87_000_000,
  });
  const read = (
    input: Extract<RetentionDecision, { kind: "read" }>["input"],
  ): RetentionDecision => ({ kind: "read", input });
  const fresh = { fenced: true, receipt: null };

  it.each<[string, Partial<RetentionInputs>, RetentionDecision]>([
    // Inputs are requested in order, and only when the decision needs them.
    ["nothing read yet", {}, read("fence")],
    ["a current fence", { fenced: true }, read("receipt")],
    ["no receipt", fresh, read("retained")],
    [
      "a matching receipt",
      { fenced: true, receipt: receiptFor(14) },
      read("replay-fence"),
    ],
    // Stale fence.
    ["a stale fence", { fenced: false }, { kind: "unconfirmed" }],
    // Receipts for this operation.
    [
      "a valid receipt under a current fence",
      { fenced: true, receipt: receiptFor(14), replayFenced: true },
      { kind: "replay", sequence: 14 },
    ],
    [
      "a valid receipt after the fence changed",
      { fenced: true, receipt: receiptFor(14), replayFenced: false },
      { kind: "unconfirmed" },
    ],
    [
      "a receipt for different bytes",
      { fenced: true, receipt: { ...receiptFor(14), digest: "other" } },
      { kind: "rejected" },
    ],
    [
      "a receipt expiring now",
      { fenced: true, receipt: { ...receiptFor(14), expiresAt: now } },
      { kind: "rejected" },
    ],
    [
      "a receipt expiring just after now",
      {
        fenced: true,
        receipt: { ...receiptFor(14), expiresAt: now + 1 },
        replayFenced: true,
      },
      { kind: "replay", sequence: 14 },
    ],
    // Retained state.
    [
      "invalid retention",
      { ...fresh, retained: { ...stored(12), updateSequenceNumber: 0 } },
      { kind: "unconfirmed" },
    ],
    [
      "nothing retained",
      { ...fresh, retained: null },
      { kind: "retain", sequence: 12, receipt: receiptFor(12) },
    ],
    [
      "an older retained sequence",
      { ...fresh, retained: stored(11, changed) },
      { kind: "retain", sequence: 12, receipt: receiptFor(12) },
    ],
    [
      "the same sequence and bytes",
      { ...fresh, retained: stored(12) },
      {
        kind: "acknowledge",
        sequence: 12,
        receipt: receiptFor(12),
        revision: "retained",
      },
    ],
    [
      "the same sequence with different bytes",
      { ...fresh, retained: stored(12, changed) },
      { kind: "rejected" },
    ],
    [
      "a newer retained sequence with different bytes",
      { ...fresh, retained: stored(14, changed) },
      {
        kind: "acknowledge",
        sequence: 14,
        receipt: receiptFor(14),
        revision: "retained",
      },
    ],
    [
      "a newer retained sequence without a revision to fence",
      { ...fresh, retained: { document, workdown, updateSequenceNumber: 14 } },
      { kind: "unconfirmed" },
    ],
  ])("given %s", (_label, known, expected) => {
    expect(retentionDecision(inputs(known))).toEqual(expected);
  });
});
