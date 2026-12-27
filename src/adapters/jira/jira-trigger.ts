import { randomUUID } from "node:crypto";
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
  backgroundLog,
  jiraRefreshLog,
  logger,
  withOperationalLogs,
} from "../../logging/logging";
import { exchange } from "../../rpc";
import { type CommandContext, type Installation, installation } from "./jira";
import { jiraBudgetExhaustion, withJiraBudget } from "./jira-budget";
import { eventPrincipal } from "./jira-event-adapter";
import {
  decideRefreshOutcome,
  type RefreshFacts,
  type RefreshFields,
} from "./jira-refresh-outcome";

type RefreshJob = { kind: "jira-refresh"; issue: string; connection?: string };
type RefreshAttempt = { retryCount: number; correlationId: unknown };

function finishRefresh(
  facts: RefreshFacts,
  attempt?: RefreshAttempt,
  enqueueId?: string,
  recovery?: { outcome: string; reason: IngestionFailure["kind"] },
) {
  const decision = decideRefreshOutcome(attempt ? "retry" : "change", facts);
  const count = attempt && attempt.retryCount + 1;
  const correlationId = attempt ? attempt.correlationId : enqueueId;
  const writeTrace = () => {
    if (decision.trace)
      jiraRefreshLog(
        correlationId,
        decision.trace.outcome,
        count,
        decision.trace.reason,
      );
  };
  const traceFirst = facts.kind === "enqueue" || decision.outcome === "skipped";
  if (traceFirst) writeTrace();
  writeRefreshBackground(decision.background, count);
  if (recovery) logger.info(recovery, "workdown.jira-change.recovery");
  if (!traceFirst) writeTrace();
  return decision;
}

function writeRefreshBackground(
  background: ReturnType<typeof decideRefreshOutcome>["background"],
  count?: number,
) {
  if (background)
    backgroundLog(
      count === undefined ? "jira-change" : "jira-refresh",
      background.outcome,
      {
        ...background.fields,
        attempt: count ?? 1,
      },
    );
}

async function recover(
  job: RefreshJob,
  failure: IngestionFailure,
  attempt?: RefreshAttempt,
  fields: RefreshFields = { reason: failure.kind },
) {
  const now = Date.now();
  const status = fail(
    failure,
    { sequence: 0, attempts: (attempt?.retryCount ?? -1) + 2 },
    { now, random: Math.random() },
  );
  const retry = retryDirective(status, now);
  if (!retry || attempt)
    return finishRefresh(
      { kind: "recovery", state: status.state, fields, retry },
      attempt,
      undefined,
      {
        outcome: status.state,
        reason: failure.kind,
      },
    );

  const correlationId = randomUUID();
  const acknowledged = await confirmEnqueue(
    { ...job, correlationId },
    retry.delay,
  );
  return finishRefresh(
    { kind: "enqueue", acknowledged, fields },
    undefined,
    correlationId,
    {
      outcome: acknowledged ? status.state : "enqueue-failed",
      reason: failure.kind,
    },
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
  } satisfies { failure: IngestionFailure | undefined; fields: RefreshFields };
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
  const principal = eventPrincipal(accountId);
  const reports: JiraReadReport[] = [];
  let result: Awaited<ReturnType<typeof exchange.start>>;
  try {
    result = await exchange.start(
      { connection, profile: "jira-epic", issue },
      {
        installation: site,
        principal,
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
  const decision = await refreshRegistration(site, registration, attempt).catch(
    () => finishRefresh({ kind: "subject", attempted: 1, failed: 1 }, attempt),
  );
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
      return outcome === "completed" ? {} : { error: outcome };
    },
  });
  const result = await handle(event, site.cloudId);
  const outcome = { attempted: result.attempted, failed: result.failed };
  const decision =
    "lookupFailure" in result
      ? await recover(
          refreshJob(result.lookupFailure.issue),
          lookupFailure(result.lookupFailure.error),
          attempt,
        )
      : finishRefresh({ kind: "subject", ...outcome }, attempt);
  logger.info(outcome, "workdown.jira-change.completed");
  return toInvocationRetry(decision.retry);
}
