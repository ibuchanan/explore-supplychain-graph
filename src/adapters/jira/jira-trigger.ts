import { randomUUID } from "node:crypto";
import { err, ok } from "@forge-ahead/errors";
import { withLogContext } from "@forge-ahead/logging";
import { queueBugFromJiraEvent } from "../../exchange/bug-sharing-worker";
import type { ExchangeRegistration } from "../../exchange/exchange-commands";
import {
  findRegistration,
  registrationsForSubject,
} from "../../exchange/exchange-registry";
import { createJiraEventHandler } from "../../exchange/jira-events";
import {
  classifyFailure,
  type IngestionFailure,
  retryDirective,
  toInvocationRetry,
} from "../../exchange/retry";
import { enqueueRetry } from "../../exchange/retry-queue";
import { fail } from "../../exchange/retry-stage";
import {
  type BackgroundFields,
  backgroundLog,
  jiraRefreshLog,
  logger,
  withOperationalLogs,
} from "../../logging/logging";
import { exchange } from "../../rpc";
import { type CommandContext, type Installation, installation } from "./jira";
import { jiraBudgetExhaustion, withJiraBudget } from "./jira-budget";
import { eventPrincipal } from "./jira-event-adapter";
import { type RefreshFacts, refreshReport } from "./jira-refresh-outcome";

export type RefreshJob = {
  kind: "jira-refresh";
  issue: string;
  connection?: string;
};
type RefreshAttempt = { retryCount: number; correlationId: unknown };

function finishRefresh(facts: RefreshFacts, attempt?: RefreshAttempt) {
  const { decision, background, trace } = refreshReport(
    attempt ? "retry" : "change",
    facts,
  );
  const count = attempt && attempt.retryCount + 1;
  if (background)
    backgroundLog(background.stage, background.outcome, {
      ...background.fields,
      attempt: count ?? 1,
    });
  if (trace)
    jiraRefreshLog(
      facts.kind === "enqueue" ? facts.correlationId : attempt?.correlationId,
      trace.outcome,
      count,
      trace.reason,
    );
  return decision;
}

async function recover(
  job: RefreshJob,
  failure: IngestionFailure,
  attempt?: RefreshAttempt,
  fields: BackgroundFields = { reason: failure.kind },
) {
  const now = Date.now();
  const status = fail(
    failure,
    { sequence: 0, attempts: (attempt?.retryCount ?? -1) + 2 },
    { now, random: Math.random() },
  );
  const retry = retryDirective(status, now);
  if (!retry || attempt) {
    const decision = finishRefresh(
      { kind: "recovery", state: status.state, fields, retry },
      attempt,
    );
    logRecovery(status.state, failure);
    return decision;
  }

  const correlationId = randomUUID();
  const acknowledged = await confirmEnqueue(
    { ...job, correlationId },
    retry.delay,
  );
  const decision = finishRefresh({
    kind: "enqueue",
    acknowledged,
    correlationId,
    fields,
  });
  logRecovery(acknowledged ? status.state : "enqueue-failed", failure);
  return decision;
}

function logRecovery(outcome: string, failure: IngestionFailure) {
  logger.info(
    { outcome, reason: failure.kind },
    "workdown.jira-change.recovery",
  );
}

async function confirmEnqueue(
  job: RefreshJob & { correlationId: string },
  delayInSeconds: number,
) {
  try {
    await enqueueRetry(job, { delayInSeconds });
    return true;
  } catch {
    return false;
  }
}

function lookupFailure(error: unknown) {
  return classifyFailure(
    error && typeof error === "object" && "responseDetails" in error
      ? error.responseDetails
      : error,
  );
}

const refreshJob = (issue: string, connection?: string): RefreshJob => ({
  kind: "jira-refresh",
  issue,
  ...(connection === undefined ? {} : { connection }),
});

type JiraReadReport = Parameters<
  NonNullable<CommandContext["onJiraReadFailure"]>
>;

function readFailureFacts(
  reports: JiraReadReport[],
  budget: ReturnType<typeof jiraBudgetExhaustion>,
) {
  const latest = [...reports].reverse();
  const failure = latest.find(([, retry]) => retry !== undefined)?.[1];
  const evidence = latest.find(([value]) => value !== undefined)?.[0];
  return {
    failure,
    fields: budget
      ? { reason: budget }
      : (evidence ?? { reason: failure?.kind ?? "unknown" }),
  } satisfies {
    failure: IngestionFailure | undefined;
    fields: BackgroundFields;
  };
}

async function refreshRegistration(
  site: Installation,
  registration: ExchangeRegistration,
  attempt?: RefreshAttempt,
) {
  const issue = registration.document.slice(
    registration.document.lastIndexOf("/") + 1,
  );
  const { connection, accountId } = registration;
  const reports: JiraReadReport[] = [];
  let result: Awaited<ReturnType<typeof exchange.start>>;
  try {
    result = await exchange.start(
      { connection, profile: "jira-epic", issue },
      {
        installation: site,
        principal: eventPrincipal(accountId),
        callPath: "event",
        onJiraReadFailure: (...report) => {
          reports.push(report);
        },
      },
    );
  } catch {
    const { outcome } = finishRefresh(
      {
        kind: "failed",
        fields: { reason: jiraBudgetExhaustion() ?? "unknown" },
      },
      attempt,
    );
    return { outcome };
  }
  if (!("error" in result))
    return finishRefresh({ kind: "registration-succeeded" }, attempt);

  const { failure, fields } = readFailureFacts(reports, jiraBudgetExhaustion());
  if (failure)
    return recover(refreshJob(issue, connection), failure, attempt, fields);
  return finishRefresh(
    result.error === "storage-unavailable"
      ? { kind: "storage-failed" }
      : { kind: "failed", fields },
    attempt,
  );
}

export const onJiraChange = (
  event: unknown,
  context: { installContext?: string },
) =>
  withOperationalLogs(() =>
    withLogContext({ operation: "jira-change", requestId: randomUUID() }, () =>
      withJiraBudget(async () => {
        const site = installation(context);
        if (!site) {
          backgroundLog("jira-change", "skipped", {
            reason: "installation-context-unavailable",
          });
          return;
        }
        try {
          return await refreshSubject(event, site);
        } finally {
          await queueBugFromJiraEvent(event, site);
        }
      }, 14_750),
    ),
  );

export async function retryJiraRefresh(
  body: Record<string, unknown>,
  site: Installation,
  retryCount: number,
) {
  const { issue, connection, correlationId } = body;
  const attempt = { retryCount, correlationId };
  if (
    typeof issue !== "string" ||
    !/^\d+$/.test(issue) ||
    (connection !== undefined && typeof connection !== "string")
  ) {
    finishRefresh({ kind: "invalid-work" }, attempt);
    return;
  }
  if (connection === undefined)
    return refreshSubject(
      { eventType: "avi:jira:updated:issue", issue: { id: issue } },
      site,
      attempt,
    );

  const document = `ari:cloud:jira:${site.cloudId}:issue/${issue}`;
  let registration: ExchangeRegistration | undefined;
  try {
    registration = await findRegistration(site.cloudId, connection, document);
  } catch (error) {
    const decision = await recover(
      refreshJob(issue, connection),
      lookupFailure(error),
      attempt,
    );
    return toInvocationRetry(decision.retry);
  }
  if (!registration) {
    finishRefresh({ kind: "no-registration" }, attempt);
    logger.info(
      { outcome: "no-registration" },
      "workdown.jira-change.recovery",
    );
    return;
  }
  const decision = await refreshRegistration(site, registration, attempt);
  const retry = toInvocationRetry(decision.retry);
  if (!retry)
    logger.info(
      { outcome: decision.outcome === "completed" ? "succeeded" : "failed" },
      "workdown.jira-change.completed",
    );
  return retry;
}

async function refreshSubject(
  event: unknown,
  site: Installation,
  attempt?: RefreshAttempt,
) {
  const handle = createJiraEventHandler({
    registrations: registrationsForSubject,
    republish: async (registration) => {
      // Fan-out recovery is per registration, with its own correlation ID.
      const { outcome } = await refreshRegistration(site, registration);
      return outcome === "completed" ? ok(undefined) : err(outcome);
    },
  });
  const result = await handle(event, site.cloudId);
  const outcome =
    "error" in result ? { attempted: 0, failed: 0 } : result.value;
  const decision =
    "error" in result
      ? await recover(
          refreshJob(result.error.issue),
          lookupFailure(result.error.error),
          attempt,
        )
      : finishRefresh({ kind: "subject", ...outcome }, attempt);
  logger.info(outcome, "workdown.jira-change.completed");
  return toInvocationRetry(decision.retry);
}
