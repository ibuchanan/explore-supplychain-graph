import type { retryDirective } from "../../exchange/retry";
import type { fail } from "../../exchange/retry-stage";
import type { backgroundLog, jiraRefreshLog } from "../../logging/logging";

export type RefreshFields = NonNullable<Parameters<typeof backgroundLog>[2]>;
type Trace = {
  outcome: Parameters<typeof jiraRefreshLog>[1];
  reason?: Parameters<typeof jiraRefreshLog>[3];
};

type Directive = NonNullable<ReturnType<typeof retryDirective>>;
type RecoveryState = ReturnType<typeof fail>["state"];
export type RefreshFacts =
  | { kind: "registration-succeeded" }
  | { kind: "subject"; attempted: number; failed: number }
  | { kind: "invalid-work" | "no-registration" }
  | { kind: "failed"; fields: RefreshFields }
  | { kind: "storage-failed" }
  | {
      kind: "recovery";
      state: RecoveryState;
      fields: RefreshFields;
      retry?: Directive | undefined;
    }
  | { kind: "enqueue"; acknowledged: boolean; fields: RefreshFields };

type Decision = {
  outcome: Trace["outcome"];
  trace?: Trace;
  background?: {
    outcome: Parameters<typeof backgroundLog>[1];
    fields?: RefreshFields;
  };
  retry?: Directive;
};

export function decideRefreshOutcome(
  origin: "change" | "retry",
  facts: RefreshFacts,
): Decision {
  const queued = origin === "retry";
  switch (facts.kind) {
    case "enqueue": {
      const outcome = facts.acknowledged ? "queued" : "enqueue-unconfirmed";
      return {
        outcome,
        background: { outcome, fields: facts.fields },
        trace: { outcome },
      };
    }
    case "recovery":
      return recoveryOutcome(queued, facts);
    case "registration-succeeded":
      return queued ? completed(queued) : { outcome: "completed" };
    case "subject":
      if (!facts.attempted) return noRegistration(queued);
      if (facts.failed)
        return {
          outcome: "failed",
          ...(queued && { trace: { outcome: "failed" } }),
        };
      return completed(queued);
    case "no-registration":
      return noRegistration(queued);
    case "invalid-work":
      return {
        outcome: "skipped",
        background: { outcome: "skipped", fields: { reason: "invalid-work" } },
      };
    case "failed":
    case "storage-failed":
      return {
        outcome: "failed",
        background: {
          outcome: facts.kind,
          ...(facts.kind === "failed" && { fields: facts.fields }),
        },
        ...(queued && { trace: { outcome: "failed" } }),
      };
  }
}

function recoveryOutcome(
  queued: boolean,
  facts: Extract<RefreshFacts, { kind: "recovery" }>,
): Decision {
  if (facts.retry && queued)
    return {
      outcome: "retry-requested",
      retry: facts.retry,
      background: { outcome: "retry-requested", fields: facts.fields },
      trace: { outcome: "retry-requested" },
    };
  const reason =
    facts.state === "exhausted" || facts.state === "retry-delay-unsupported"
      ? facts.state
      : undefined;
  return {
    outcome: "failed",
    background: { outcome: facts.state, fields: facts.fields },
    ...(queued && { trace: { outcome: "failed", reason } }),
  };
}

function completed(queued: boolean): Decision {
  return {
    outcome: "completed",
    background: { outcome: "completed" },
    ...(queued && { trace: { outcome: "completed" } }),
  };
}

function noRegistration(queued: boolean): Decision {
  return queued
    ? {
        outcome: "skipped",
        background: {
          outcome: "skipped",
          fields: { reason: "no-registration" },
        },
        trace: { outcome: "skipped", reason: "no-registration" },
      }
    : { outcome: "skipped" };
}
