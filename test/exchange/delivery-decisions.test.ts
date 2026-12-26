import { describe, expect, it } from "vitest";
import {
  type RetentionDecision,
  type RetentionInputs,
  retentionDecision,
} from "../../src/exchange/delivery-decisions";
import { document, workdown } from "./exchange-fixtures";

const now = Date.parse("2026-12-24T10:00:00.000Z");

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
