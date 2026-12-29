import { describe, expect, it } from "vitest";
import {
  claim,
  disable,
  fail,
  isDue,
  isStopped,
  pending,
  secondsUntilDue,
  stop,
  succeed,
} from "../../src/exchange/retry-stage";
import type { RetryStageStatus as StageStatus } from "../../src/rpc/generated/contract";

// Expected values come from the retry policy in docs/reference/limits.md:
// four attempts, 5/15/45-second backoff with 0.8–1.2 jitter rounded up,
// authorization and validation stop, Retry-After honored up to 900 seconds.
const now = Date.parse("2026-12-24T12:00:00.000Z");
const at = (seconds: number) => new Date(now + seconds * 1000).toISOString();
const clock = (random: number) => ({ now, random });
const previous = {
  state: "running" as const,
  sequence: 3,
  lastSuccessfulSequence: 2,
  attempts: 0,
  lastFailure: null,
  nextAttemptAt: null,
};

describe("fail", () => {
  it.each([["authorization"], ["validation"]] as const)(
    "stops a %s failure as failed without a next attempt",
    (kind) => {
      expect(
        fail({ kind }, { sequence: 3, previous, attempts: 1 }, clock(0.5)),
      ).toEqual({
        state: "failed",
        sequence: 3,
        lastSuccessfulSequence: 2,
        attempts: 1,
        lastFailure: kind,
        nextAttemptAt: null,
      });
    },
  );

  it.each([
    ["rate-limited"],
    ["unavailable"],
    ["timeout"],
    ["unknown"],
  ] as const)("retries a transient %s failure", (kind) => {
    expect(
      fail({ kind }, { sequence: 3, previous, attempts: 1 }, clock(0.5)),
    ).toEqual({
      state: "retrying",
      sequence: 3,
      lastSuccessfulSequence: 2,
      attempts: 1,
      lastFailure: kind,
      nextAttemptAt: at(5),
    });
  });

  it.each([
    [1, 0, 4],
    [1, 0.5, 5],
    [1, 0.999, 6],
    [2, 0, 12],
    [2, 0.999, 18],
    [3, 0, 36],
    [3, 0.5, 45],
    [3, 0.999, 54],
    // Math.random() is below 1, so 0.999 stands for the top of the jitter range.
  ])(
    "backs off attempt %i with randomness %d by %i seconds",
    (attempts, random, seconds) => {
      const status = fail(
        { kind: "unavailable" },
        { sequence: 3, previous, attempts },
        clock(random),
      );
      expect(status).toMatchObject({
        state: "retrying",
        nextAttemptAt: at(seconds),
      });
    },
  );

  it("rounds a jittered delay up to the next whole second", () => {
    const status = fail(
      { kind: "timeout" },
      { sequence: 3, previous, attempts: 1 },
      clock(0.26),
    );
    // 5 × (0.8 + 0.26 × 0.4) = 4.52 seconds.
    expect(status.nextAttemptAt).toBe(at(5));
  });

  it("exhausts the fourth attempt and caps recorded attempts at four", () => {
    for (const attempts of [4, 5]) {
      expect(
        fail(
          { kind: "unavailable" },
          { sequence: 3, previous, attempts },
          clock(0.5),
        ),
      ).toEqual({
        state: "exhausted",
        sequence: 3,
        lastSuccessfulSequence: 2,
        attempts: 4,
        lastFailure: "unavailable",
        nextAttemptAt: null,
      });
    }
  });

  it("keeps a stopping failure ahead of exhaustion", () => {
    expect(
      fail(
        { kind: "validation" },
        { sequence: 3, previous, attempts: 4 },
        clock(0.5),
      ),
    ).toMatchObject({ state: "failed", attempts: 4 });
  });

  it("starts without a last successful sequence when nothing came before", () => {
    expect(
      fail({ kind: "unknown" }, { sequence: 1, attempts: 1 }, clock(0.5)),
    ).toMatchObject({ sequence: 1, lastSuccessfulSequence: null });
  });

  describe("provider Retry-After", () => {
    const rateLimited = (retryAfter: string, attempts = 1) =>
      fail(
        { kind: "rate-limited", retryAfter },
        { sequence: 3, previous, attempts },
        clock(0.5),
      );

    it("waits for a longer delay-seconds value", () => {
      expect(rateLimited("30").nextAttemptAt).toBe(at(30));
    });

    it("never retries earlier than the computed backoff", () => {
      expect(rateLimited("2").nextAttemptAt).toBe(at(5));
    });

    it("accepts the 900-second limit itself", () => {
      expect(rateLimited("900")).toMatchObject({
        state: "retrying",
        nextAttemptAt: at(900),
      });
    });

    it("records a delay above 900 seconds as unsupported, even on the last attempt", () => {
      for (const attempts of [1, 4])
        expect(rateLimited("901", attempts)).toEqual({
          state: "retry-delay-unsupported",
          sequence: 3,
          lastSuccessfulSequence: 2,
          attempts,
          lastFailure: "rate-limited",
          nextAttemptAt: null,
        });
    });

    it("tolerates surrounding whitespace on delay-seconds", () => {
      expect(rateLimited(" 30 ").nextAttemptAt).toBe(at(30));
    });

    it("reads an IMF-fixdate relative to the injected clock", () => {
      expect(rateLimited("Thu, 24 Dec 2026 12:01:00 GMT").nextAttemptAt).toBe(
        at(60),
      );
      expect(rateLimited("Thu, 24 Dec 2026 12:15:01 GMT").state).toBe(
        "retry-delay-unsupported",
      );
    });

    it("treats a past IMF-fixdate as no provider delay", () => {
      expect(rateLimited("Thu, 24 Dec 2026 11:00:00 GMT").nextAttemptAt).toBe(
        at(5),
      );
    });

    it.each([["-5"], ["1.5"], ["soon"], ["Thursday, 24-Dec-26 12:01:00 GMT"]])(
      "ignores the unsupported value %j",
      (retryAfter) => {
        expect(rateLimited(retryAfter).nextAttemptAt).toBe(at(5));
      },
    );
  });
});

const stage = (
  state: StageStatus["state"],
  nextAttemptAt: string | null = null,
): StageStatus & { sequence: number } => ({
  state,
  sequence: 3,
  lastSuccessfulSequence: 2,
  attempts: 1,
  lastFailure: null,
  nextAttemptAt,
});

describe("isStopped", () => {
  it.each([
    ["succeeded"],
    ["failed"],
    ["exhausted"],
    ["retry-delay-unsupported"],
    ["disabled"],
  ] as const)("stops at %s", (state) => {
    expect(isStopped(stage(state))).toBe(true);
  });

  it.each([
    ["idle"],
    ["pending"],
    ["running"],
    ["retrying"],
    ["unknown"],
  ] as const)("keeps %s open", (state) => {
    expect(isStopped(stage(state))).toBe(false);
  });

  it("treats a missing stage as open", () => {
    expect(isStopped(undefined)).toBe(false);
  });
});

describe("isDue", () => {
  it("is not due a millisecond before the next attempt time", () => {
    expect(isDue(stage("retrying", at(5)), now + 4999)).toBe(false);
  });

  it("is due exactly at the next attempt time", () => {
    expect(isDue(stage("retrying", at(5)), now + 5000)).toBe(true);
  });

  it("is due after the next attempt time", () => {
    expect(isDue(stage("retrying", at(5)), now + 5001)).toBe(true);
  });

  it("is due whenever there is no next attempt time", () => {
    expect(isDue(stage("pending"), now)).toBe(true);
  });
});

describe("secondsUntilDue", () => {
  it("rounds the remaining wait up to whole seconds", () => {
    expect(secondsUntilDue(stage("retrying", at(5)), now + 1)).toBe(5);
    expect(secondsUntilDue(stage("retrying", at(5)), now + 1000)).toBe(4);
  });

  it("is zero once due or without a next attempt time", () => {
    expect(secondsUntilDue(stage("retrying", at(5)), now + 6000)).toBe(0);
    expect(secondsUntilDue(stage("pending"), now)).toBe(0);
  });
});

describe("claim", () => {
  const prior = (
    state: StageStatus["state"],
    attempts: number | null = 1,
    nextAttemptAt: string | null = null,
    sequence = 3,
  ): StageStatus => ({
    state,
    sequence,
    lastSuccessfulSequence: 2,
    attempts,
    lastFailure: state === "retrying" ? "unavailable" : null,
    nextAttemptAt,
  });

  it("claims a first attempt as running with no attempts recorded yet", () => {
    expect(claim(undefined, { sequence: 3, queueAttempt: 1 }, now)).toEqual({
      kind: "ready",
      attempts: 1,
      running: {
        state: "running",
        sequence: 3,
        lastSuccessfulSequence: null,
        attempts: 0,
        lastFailure: null,
        nextAttemptAt: null,
      },
    });
  });

  it("counts on from the stored attempts and keeps the last success", () => {
    expect(
      claim(
        prior("retrying", 2, at(5)),
        { sequence: 3, queueAttempt: 1 },
        now + 5000,
      ),
    ).toEqual({
      kind: "ready",
      attempts: 3,
      running: {
        state: "running",
        sequence: 3,
        lastSuccessfulSequence: 2,
        attempts: 2,
        lastFailure: null,
        nextAttemptAt: null,
      },
    });
  });

  it("lets the queue's attempt number win when storage lags behind it", () => {
    expect(
      claim(prior("pending", 0), { sequence: 3, queueAttempt: 3 }, now),
    ).toMatchObject({ kind: "ready", attempts: 3 });
  });

  it("never claims more than four attempts", () => {
    expect(
      claim(prior("running", 4), { sequence: 3, queueAttempt: 9 }, now),
    ).toMatchObject({ kind: "ready", attempts: 4, running: { attempts: 3 } });
  });

  it("settles a succeeded stage as succeeded", () => {
    expect(
      claim(prior("succeeded"), { sequence: 3, queueAttempt: 1 }, now),
    ).toEqual({
      kind: "settled",
      succeeded: true,
    });
  });

  it.each([
    ["failed"],
    ["exhausted"],
    ["retry-delay-unsupported"],
    ["disabled"],
  ] as const)("settles a %s stage without another attempt", (state) => {
    expect(claim(prior(state), { sequence: 3, queueAttempt: 1 }, now)).toEqual({
      kind: "settled",
      succeeded: false,
    });
  });

  it("settles a retry that is not yet due, and claims it once due", () => {
    const retrying = prior("retrying", 1, at(5));
    expect(
      claim(retrying, { sequence: 3, queueAttempt: 1 }, now + 4999),
    ).toEqual({
      kind: "settled",
      succeeded: false,
    });
    expect(
      claim(retrying, { sequence: 3, queueAttempt: 1 }, now + 5000),
    ).toMatchObject({ kind: "ready", attempts: 2 });
  });

  it("treats a stage for another sequence as a fresh start", () => {
    expect(
      claim(prior("failed", 4, null, 2), { sequence: 3, queueAttempt: 1 }, now),
    ).toMatchObject({
      kind: "ready",
      attempts: 1,
      running: { lastSuccessfulSequence: null },
    });
  });
});

describe("succeed", () => {
  it("records the sequence as the last success with the attempts used", () => {
    expect(succeed(3, 2)).toEqual({
      state: "succeeded",
      sequence: 3,
      lastSuccessfulSequence: 3,
      attempts: 2,
      lastFailure: null,
      nextAttemptAt: null,
    });
  });
});

describe("stop", () => {
  it("stops an unauthorized retry as an authorization failure", () => {
    expect(stop({ ...stage("retrying", at(5)), attempts: 2 })).toEqual({
      state: "failed",
      sequence: 3,
      lastSuccessfulSequence: 2,
      attempts: 2,
      lastFailure: "authorization",
      nextAttemptAt: null,
    });
  });

  it("counts one attempt when none was recorded", () => {
    expect(stop({ ...stage("pending"), attempts: null })).toMatchObject({
      attempts: 1,
    });
  });
});

describe("pending", () => {
  it("starts a new sequence with no attempts and keeps the last success", () => {
    expect(pending(4, 3)).toEqual({
      state: "pending",
      sequence: 4,
      lastSuccessfulSequence: 3,
      attempts: 0,
      lastFailure: null,
      nextAttemptAt: null,
    });
  });
});

describe("disable", () => {
  it("stops a stage with no sequence and keeps the last success", () => {
    expect(disable(3)).toEqual({
      state: "disabled",
      sequence: null,
      lastSuccessfulSequence: 3,
      attempts: 0,
      lastFailure: null,
      nextAttemptAt: null,
    });
  });
});
