import { expect, it } from "vitest";
import {
  type RefreshFacts,
  refreshReport,
} from "../../../src/adapters/jira/jira-refresh-outcome";

type Report = ReturnType<typeof refreshReport>;
const fields = { reason: "unavailable" } as const;
const retry = { delay: 5, reason: "retry-request" } as const;

it.each([
  [{ kind: "registration-succeeded" }, "completed", { outcome: "completed" }],
  [
    { kind: "subject", attempted: 2, failed: 0 },
    "completed",
    { outcome: "completed" },
  ],
  [
    { kind: "subject", attempted: 0, failed: 0 },
    "skipped",
    { outcome: "skipped", fields: { reason: "no-registration" } },
    "no-registration",
  ],
  [
    { kind: "no-registration" },
    "skipped",
    { outcome: "skipped", fields: { reason: "no-registration" } },
    "no-registration",
  ],
  [{ kind: "failed", fields }, "failed", { outcome: "failed", fields }],
  [{ kind: "storage-failed" }, "failed", { outcome: "storage-failed" }],
  [
    { kind: "recovery", state: "exhausted", fields, retry: undefined },
    "failed",
    { outcome: "exhausted", fields },
    "exhausted",
  ],
  [
    {
      kind: "recovery",
      state: "retry-delay-unsupported",
      fields,
      retry: undefined,
    },
    "failed",
    { outcome: "retry-delay-unsupported", fields },
    "retry-delay-unsupported",
  ],
  [
    { kind: "recovery", state: "failed", fields, retry: undefined },
    "failed",
    { outcome: "failed", fields },
  ],
  [
    { kind: "recovery", state: "retrying", fields, retry },
    "retry-requested",
    { outcome: "retry-requested", fields },
    undefined,
    retry,
  ],
  [
    {
      kind: "enqueue",
      acknowledged: true,
      correlationId: "receipt",
      fields: {},
    },
    "queued",
    { outcome: "queued", fields: {} },
  ],
] satisfies [
  RefreshFacts,
  Report["decision"]["outcome"],
  NonNullable<Report["decision"]["background"]>,
  Report["decision"]["reason"]?,
  Report["decision"]["retry"]?,
][])("reports %j", (...[facts, outcome, background, reason, retry]) => {
  expect(refreshReport("retry", facts)).toStrictEqual({
    decision: {
      outcome,
      background,
      ...(reason && { reason }),
      ...(retry && { retry }),
    },
    background: { stage: "jira-refresh", ...background },
    trace: { outcome, reason },
  });
});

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
