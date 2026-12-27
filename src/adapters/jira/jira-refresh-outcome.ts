import type { RetryDirective } from "../../exchange/retry";
import type { FailedAttemptState } from "../../exchange/retry-stage";
import type {
  BackgroundData,
  BackgroundFields,
  JiraRefreshData,
} from "../../logging/logging";

type RefreshOrigin = "change" | "retry";

/** What one refresh run observed, collected at the Jira and queue boundaries. */
export type RefreshFacts =
  | { kind: "registration-succeeded" }
  | { kind: "subject"; attempted: number; failed: number }
  | { kind: "invalid-work" | "no-registration" }
  | { kind: "failed"; fields: BackgroundFields }
  | { kind: "storage-failed" }
  | {
      kind: "recovery";
      state: FailedAttemptState;
      fields: BackgroundFields;
      retry: RetryDirective | undefined;
    }
  | {
      kind: "enqueue";
      acknowledged: boolean;
      correlationId: string;
      fields: BackgroundFields;
    };

/**
 * How a run settles: its outcome, the trace reason, and the background record.
 * A Subject with failed registrations has no background record of its own;
 * each registration already reported its failure.
 */
type RefreshDecision = {
  outcome: JiraRefreshData["outcome"];
  reason?: JiraRefreshData["reason"];
  background?: {
    outcome: BackgroundData["outcome"];
    fields?: BackgroundFields;
  };
  retry?: RetryDirective;
};

function decideRefreshOutcome(facts: RefreshFacts): RefreshDecision {
  switch (facts.kind) {
    case "enqueue": {
      const outcome = facts.acknowledged ? "queued" : "enqueue-unconfirmed";
      return { outcome, background: { outcome, fields: facts.fields } };
    }
    case "recovery":
      return recovered(facts);
    case "subject":
      return subjectOutcome(facts);
    case "failed":
      return {
        outcome: "failed",
        background: { outcome: "failed", fields: facts.fields },
      };
    default:
      return settled[facts.kind];
  }
}

function recovered({
  state,
  fields,
  retry,
}: Extract<RefreshFacts, { kind: "recovery" }>): RefreshDecision {
  if (retry)
    return {
      outcome: "retry-requested",
      retry,
      background: { outcome: "retry-requested", fields },
    };
  return {
    outcome: "failed",
    ...((state === "exhausted" || state === "retry-delay-unsupported") && {
      reason: state,
    }),
    background: { outcome: state, fields },
  };
}

function subjectOutcome({
  attempted,
  failed,
}: Extract<RefreshFacts, { kind: "subject" }>): RefreshDecision {
  if (!attempted) return noRegistration;
  return failed ? { outcome: "failed" } : completed;
}

const completed: RefreshDecision = {
  outcome: "completed",
  background: { outcome: "completed" },
};

const noRegistration: RefreshDecision = {
  outcome: "skipped",
  reason: "no-registration",
  background: { outcome: "skipped", fields: { reason: "no-registration" } },
};

/** Facts without a payload always settle the same way. */
const settled: Record<
  Exclude<RefreshFacts["kind"], "enqueue" | "recovery" | "subject" | "failed">,
  RefreshDecision
> = {
  "registration-succeeded": completed,
  "no-registration": noRegistration,
  "invalid-work": {
    outcome: "skipped",
    background: { outcome: "skipped", fields: { reason: "invalid-work" } },
  },
  "storage-failed": {
    outcome: "failed",
    background: { outcome: "storage-failed" },
  },
};

/**
 * A change run reports once for its Subject, so one fanned-out registration's
 * success and a Subject without registrations stay out of the background log.
 */
const reportsBackground = (origin: RefreshOrigin, facts: RefreshFacts) =>
  origin === "retry" ||
  !(
    facts.kind === "registration-succeeded" ||
    (facts.kind === "subject" && !facts.attempted)
  );

/** Only a queued run, and the change that queued it, has a refresh trace. */
const reportsTrace = (origin: RefreshOrigin, facts: RefreshFacts) =>
  facts.kind === "enqueue" ||
  (origin === "retry" && facts.kind !== "invalid-work");

/** The decision plus the records this run's origin writes for it. */
export function refreshReport(origin: RefreshOrigin, facts: RefreshFacts) {
  const decision = decideRefreshOutcome(facts);
  const { outcome, reason, background } = decision;
  const stage: BackgroundData["stage"] =
    origin === "retry" ? "jira-refresh" : "jira-change";
  return {
    decision,
    background:
      background && reportsBackground(origin, facts)
        ? { stage, ...background }
        : undefined,
    trace: reportsTrace(origin, facts) ? { outcome, reason } : undefined,
  };
}
