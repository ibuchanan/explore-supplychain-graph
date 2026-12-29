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
  | { kind: "invalid-work" }
  | { kind: "no-registration" }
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

function enqueueDecision({
  acknowledged,
  fields,
}: Extract<RefreshFacts, { kind: "enqueue" }>): RefreshDecision {
  const outcome = acknowledged ? "queued" : "enqueue-unconfirmed";
  return { outcome, background: { outcome, fields } };
}

function recoveryDecision({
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

/** A Subject with no attempted registrations settles like no registration. */
function subjectDecision(
  facts:
    | Extract<RefreshFacts, { kind: "subject" }>
    | { kind: "registration-succeeded" | "no-registration" },
): RefreshDecision {
  if (
    facts.kind === "no-registration" ||
    (facts.kind === "subject" && !facts.attempted)
  )
    return {
      outcome: "skipped",
      reason: "no-registration",
      background: { outcome: "skipped", fields: { reason: "no-registration" } },
    };
  if (facts.kind === "subject" && facts.failed) return { outcome: "failed" };
  return { outcome: "completed", background: { outcome: "completed" } };
}

function decideRefreshOutcome(facts: RefreshFacts): RefreshDecision {
  switch (facts.kind) {
    case "enqueue":
      return enqueueDecision(facts);
    case "recovery":
      return recoveryDecision(facts);
    case "subject":
    case "registration-succeeded":
    case "no-registration":
      return subjectDecision(facts);
    case "failed":
      return {
        outcome: "failed",
        background: { outcome: "failed", fields: facts.fields },
      };
    case "invalid-work":
      return {
        outcome: "skipped",
        background: { outcome: "skipped", fields: { reason: "invalid-work" } },
      };
    case "storage-failed":
      return { outcome: "failed", background: { outcome: "storage-failed" } };
  }
}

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
