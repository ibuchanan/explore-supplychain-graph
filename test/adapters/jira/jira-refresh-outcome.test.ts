import { expect, it } from "vitest";
import { refreshReport } from "../../../src/adapters/jira/jira-refresh-outcome";

const enqueue = {
  kind: "enqueue",
  acknowledged: false,
  correlationId: "correlation",
  fields: { reason: "unavailable" },
} as const;

it("settles a queue submission from its receipt, not its retry plan", () => {
  expect(refreshReport("change", enqueue)).toEqual({
    decision: {
      outcome: "enqueue-unconfirmed",
      background: {
        outcome: "enqueue-unconfirmed",
        fields: { reason: "unavailable" },
      },
    },
    background: {
      stage: "jira-change",
      outcome: "enqueue-unconfirmed",
      fields: { reason: "unavailable" },
    },
    trace: { outcome: "enqueue-unconfirmed", reason: undefined },
  });
});

it("reports a change once for its Subject", () => {
  for (const facts of [
    { kind: "subject", attempted: 0, failed: 0 },
    { kind: "registration-succeeded" },
  ] as const) {
    expect(refreshReport("change", facts)).toMatchObject({
      background: undefined,
      trace: undefined,
    });
    expect(refreshReport("retry", facts)).toMatchObject({
      background: { stage: "jira-refresh" },
      trace: { outcome: expect.any(String) },
    });
  }
});

it("leaves a failed Subject's background to its registrations", () => {
  expect(
    refreshReport("retry", { kind: "subject", attempted: 2, failed: 1 }),
  ).toMatchObject({ background: undefined, trace: { outcome: "failed" } });
});

it("never traces invalid queued work", () => {
  expect(refreshReport("retry", { kind: "invalid-work" })).toMatchObject({
    background: { outcome: "skipped", fields: { reason: "invalid-work" } },
    trace: undefined,
  });
});
