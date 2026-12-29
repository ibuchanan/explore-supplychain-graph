import { describe, expect, it } from "vitest";
import { withdrawalStageOutcome } from "../../src/exchange/withdrawal-stage";

// Expected outcomes come from docs/reference/exchange-lifecycle.md#withdrawal
// and the retry policy in docs/reference/limits.md, not from the implementation.
const now = Date.parse("2026-12-24T12:00:00.000Z");
const tracked = { now, random: 0.5, coverage: true };
const unknown = { ...tracked, coverage: undefined };
const exhausted = { kind: "exhausted" } as const;
const done = { cursor: null, connectorIndex: 0 };
const current = { kind: "at-item", cursor: "c1", connectorIndex: 0 } as const;
const following = { kind: "at-item", cursor: "c2", connectorIndex: 0 } as const;
const storedCurrent = { cursor: "c1", connectorIndex: 0 };
const settled = (state: string) => ({
  state,
  lastFailure: null,
  nextAttemptAt: null,
});
const authorization = {
  state: "failed",
  lastFailure: "authorization",
  nextAttemptAt: null,
} as const;

describe("withdrawalStageOutcome after a clean step", () => {
  it("is not-required when a complete inventory had no targets", () => {
    expect(
      withdrawalStageOutcome(
        { attempts: 0 },
        { resolved: exhausted, next: exhausted, didWork: false },
        tracked,
      ),
    ).toEqual({
      checkpoint: { attempts: 0, ...done },
      status: settled("not-required"),
    });
  });

  it("succeeds once a complete inventory had targets removed", () => {
    expect(
      withdrawalStageOutcome(
        { attempts: 0, didWork: true, ...storedCurrent },
        { resolved: current, next: exhausted, didWork: false },
        tracked,
      ).status,
    ).toEqual(settled("succeeded"));
  });

  it.each([false, undefined])(
    "is unknown for tracking flag %s, even after work",
    (coverage) => {
      expect(
        withdrawalStageOutcome(
          { attempts: 0, ...storedCurrent },
          { resolved: current, next: exhausted, didWork: true },
          { ...tracked, coverage },
        ).status,
      ).toEqual(settled("unknown"));
    },
  );

  it("stays pending and resets attempts while targets remain", () => {
    expect(
      withdrawalStageOutcome(
        { attempts: 2, ...storedCurrent },
        {
          resolved: current,
          next: { ...following, connectorIndex: 1 },
          didWork: true,
        },
        tracked,
      ),
    ).toEqual({
      checkpoint: {
        attempts: 0,
        cursor: "c2",
        connectorIndex: 1,
        didWork: true,
      },
      status: settled("pending"),
    });
  });

  it("reports a kept terminal failure before unknown coverage once exhausted", () => {
    expect(
      withdrawalStageOutcome(
        { attempts: 0, didWork: true, failure: authorization },
        { resolved: exhausted, next: exhausted, didWork: false },
        unknown,
      ).status,
    ).toEqual(authorization);
  });
});

describe("withdrawalStageOutcome after a failed step", () => {
  it("retries a transient failure without advancing the checkpoint", () => {
    expect(
      withdrawalStageOutcome(
        { attempts: 0, ...storedCurrent },
        {
          resolved: current,
          next: following,
          didWork: false,
          failure: { kind: "unavailable" },
        },
        tracked,
      ),
    ).toEqual({
      checkpoint: { attempts: 1, ...storedCurrent },
      status: {
        state: "retrying",
        lastFailure: "unavailable",
        nextAttemptAt: "2026-12-24T12:00:05.000Z",
      },
    });
  });

  it("exhausts on the fourth attempt and keeps it for the end", () => {
    expect(
      withdrawalStageOutcome(
        { attempts: 3, ...storedCurrent },
        {
          resolved: current,
          next: following,
          didWork: false,
          failure: { kind: "timeout" },
        },
        tracked,
      ),
    ).toEqual({
      checkpoint: {
        attempts: 0,
        cursor: "c2",
        connectorIndex: 0,
        failure: {
          state: "exhausted",
          lastFailure: "timeout",
          nextAttemptAt: null,
        },
      },
      status: settled("pending"),
    });
  });

  it("keeps a stopped target's failure after advancing past the last target", () => {
    expect(
      withdrawalStageOutcome(
        { attempts: 0, ...storedCurrent },
        {
          resolved: current,
          next: exhausted,
          didWork: true,
          failure: { kind: "authorization" },
        },
        tracked,
      ),
    ).toEqual({
      checkpoint: {
        attempts: 0,
        ...done,
        didWork: true,
        failure: authorization,
      },
      status: authorization,
    });
  });

  it("keeps the first terminal failure over a later one", () => {
    const first = { ...authorization, lastFailure: "validation" } as const;
    expect(
      withdrawalStageOutcome(
        { attempts: 0, ...storedCurrent, failure: first },
        {
          resolved: current,
          next: exhausted,
          didWork: false,
          failure: { kind: "authorization" },
        },
        tracked,
      ).status,
    ).toEqual(first);
  });

  it("reports the failure when the inventory itself could not be read", () => {
    expect(
      withdrawalStageOutcome(
        { attempts: 0, ...storedCurrent },
        { resolved: current, didWork: false, failure: { kind: "validation" } },
        tracked,
      ),
    ).toEqual({
      checkpoint: {
        attempts: 1,
        ...storedCurrent,
        failure: { ...authorization, lastFailure: "validation" },
      },
      status: { ...authorization, lastFailure: "validation" },
    });
  });
});
