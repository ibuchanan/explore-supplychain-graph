import { describe, expect, it } from "vitest";
import { withdrawalStageOutcome } from "../../src/exchange/withdrawal-stage";

// Expected outcomes come from docs/reference/exchange-lifecycle.md#withdrawal
// and the retry policy in docs/reference/limits.md, not from the
// implementation.
const now = Date.parse("2026-12-24T12:00:00.000Z");
const clock = { now, random: 0.5 };
const done = { cursor: null, connectorIndex: 0 };
const settled = (state: string) => ({
  state,
  lastFailure: null,
  nextAttemptAt: null,
});

describe("withdrawalStageOutcome after a clean step", () => {
  it("is not-required when a complete inventory had no targets", () => {
    expect(
      withdrawalStageOutcome(
        { attempts: 0 },
        { position: done, didWork: false },
        { tracked: true, ...clock },
      ),
    ).toEqual({
      checkpoint: { attempts: 0, ...done },
      status: settled("not-required"),
    });
  });

  it("succeeds once a complete inventory had targets removed", () => {
    expect(
      withdrawalStageOutcome(
        { attempts: 0, didWork: true, cursor: "c1", connectorIndex: 1 },
        { position: done, didWork: false },
        { tracked: true, ...clock },
      ).status,
    ).toEqual(settled("succeeded"));
  });

  it("is unknown when the inventory predates tracking, even after work", () => {
    expect(
      withdrawalStageOutcome(
        { attempts: 0 },
        { position: done, didWork: true },
        { tracked: undefined, ...clock },
      ).status,
    ).toEqual(settled("unknown"));
  });

  it("stays pending and resets attempts while targets remain", () => {
    expect(
      withdrawalStageOutcome(
        { attempts: 2, cursor: "c1", connectorIndex: 0 },
        { position: { cursor: "c2", connectorIndex: 1 }, didWork: true },
        { tracked: true, ...clock },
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

  it("reports a kept terminal failure once the inventory is exhausted", () => {
    const failure = {
      state: "failed",
      lastFailure: "authorization",
      nextAttemptAt: null,
    } as const;
    expect(
      withdrawalStageOutcome(
        { attempts: 0, didWork: true, failure },
        { position: done, didWork: false },
        { tracked: true, ...clock },
      ).status,
    ).toEqual(failure);
  });
});

describe("withdrawalStageOutcome after a failed step", () => {
  const authorization = {
    state: "failed",
    lastFailure: "authorization",
    nextAttemptAt: null,
  } as const;

  it("retries a transient failure without advancing the checkpoint", () => {
    expect(
      withdrawalStageOutcome(
        { attempts: 0, cursor: "c1", connectorIndex: 0 },
        {
          position: { cursor: "c2", connectorIndex: 0 },
          didWork: false,
          failure: { kind: "unavailable" },
        },
        { tracked: true, ...clock },
      ),
    ).toEqual({
      checkpoint: { attempts: 1, cursor: "c1", connectorIndex: 0 },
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
        { attempts: 3, cursor: "c1", connectorIndex: 0 },
        {
          position: { cursor: "c2", connectorIndex: 0 },
          didWork: false,
          failure: { kind: "timeout" },
        },
        { tracked: true, ...clock },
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

  it("keeps a stopped target's failure and moves on to other targets", () => {
    expect(
      withdrawalStageOutcome(
        { attempts: 0, cursor: "c1", connectorIndex: 0 },
        {
          position: done,
          didWork: true,
          failure: { kind: "authorization" },
        },
        { tracked: true, ...clock },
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
        { attempts: 0, failure: first },
        { position: done, didWork: false, failure: { kind: "authorization" } },
        { tracked: true, ...clock },
      ).status,
    ).toEqual(first);
  });

  it("reports the failure when the inventory itself could not be read", () => {
    expect(
      withdrawalStageOutcome(
        { attempts: 0, cursor: "c1", connectorIndex: 0 },
        { didWork: false, failure: { kind: "validation" } },
        { tracked: true, ...clock },
      ),
    ).toEqual({
      checkpoint: {
        attempts: 1,
        cursor: "c1",
        connectorIndex: 0,
        failure: { ...authorization, lastFailure: "validation" },
      },
      status: { ...authorization, lastFailure: "validation" },
    });
  });
});
