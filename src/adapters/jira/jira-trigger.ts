import { randomUUID } from "node:crypto";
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
import { fail } from "../../exchange/retry-stage";
import { enqueueRetry } from "../../exchange/retry-queue";
import {
  jiraRefreshLog,
  logger,
  withOperationalLogs,
} from "../../logging/logging";
import { exchange } from "../../rpc";
import { type Installation, installation } from "./jira";
import { withJiraBudget } from "./jira-budget";
import { eventPrincipal } from "./jira-event-adapter";

type RefreshJob = { kind: "jira-refresh"; issue: string; connection?: string };

type RefreshAttempt = { retryCount: number; correlationId: unknown };

async function recover(
  job: RefreshJob,
  failure: IngestionFailure,
  attempt?: RefreshAttempt,
) {
  const now = Date.now();
  const status = fail(
    failure,
    { sequence: 0, attempts: (attempt?.retryCount ?? -1) + 2 },
    { now, random: Math.random() },
  );
  const retry = retryDirective(status, now);
  let outcome: string = status.state;
  if (retry && !attempt) {
    const correlationId = randomUUID();
    try {
      await enqueueRetry(
        { ...job, correlationId },
        { delayInSeconds: retry.delay },
      );
      jiraRefreshLog(correlationId, "queued");
    } catch {
      outcome = "enqueue-failed";
      jiraRefreshLog(correlationId, "enqueue-unconfirmed");
    }
  }
  logger.info(
    { outcome, reason: failure.kind },
    "workdown.jira-change.recovery",
  );
  if (attempt) {
    jiraRefreshLog(
      attempt.correlationId,
      retry ? "retry-requested" : "failed",
      attempt.retryCount + 1,
      status.state === "exhausted" || status.state === "retry-delay-unsupported"
        ? status.state
        : undefined,
    );
    return toInvocationRetry(retry);
  }
  return undefined;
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

async function refreshRegistration(
  site: Installation,
  registration: ExchangeRegistration,
  attempt?: RefreshAttempt,
) {
  const issue = registration.document.slice(
    registration.document.lastIndexOf("/") + 1,
  );
  const { connection, accountId } = registration;
  let failure: IngestionFailure | undefined;
  const result = await exchange.start(
    { connection, profile: "jira-epic", issue },
    {
      installation: site,
      principal: eventPrincipal(accountId),
      onTransientJiraRead: (value) => {
        failure = value;
      },
    },
  );
  const retry =
    "error" in result && failure
      ? await recover(refreshJob(issue, connection), failure, attempt)
      : undefined;
  return {
    result,
    retry,
    recovered: "error" in result && failure !== undefined,
  };
}

export const onJiraChange = (
  event: unknown,
  context: { installContext?: string },
) =>
  withOperationalLogs(() =>
    withJiraBudget(async () => {
      const site = installation(context);
      if (!site) return;
      try {
        return await refreshSubject(event, site);
      } finally {
        await queueBugFromJiraEvent(event, site);
      }
    }, 14_750),
  );

export async function retryJiraRefresh(
  body: Record<string, unknown>,
  site: Installation,
  retryCount: number,
) {
  const { issue, connection, correlationId } = body;
  const attempt = { retryCount, correlationId };
  if (typeof issue !== "string" || !/^\d+$/.test(issue)) return;
  if (connection === undefined)
    return refreshSubject(
      { eventType: "avi:jira:updated:issue", issue: { id: issue } },
      site,
      attempt,
    );
  if (typeof connection !== "string") return;
  const document = `ari:cloud:jira:${site.cloudId}:issue/${issue}`;
  let registration: ExchangeRegistration | undefined;
  try {
    registration = await findRegistration(site.cloudId, connection, document);
  } catch (error) {
    return recover(
      refreshJob(issue, connection),
      lookupFailure(error),
      attempt,
    );
  }
  if (!registration) {
    jiraRefreshLog(correlationId, "skipped", retryCount + 1, "no-registration");
    logger.info(
      { outcome: "no-registration" },
      "workdown.jira-change.recovery",
    );
    return;
  }
  try {
    const { result, retry, recovered } = await refreshRegistration(
      site,
      registration,
      attempt,
    );
    if (!recovered)
      jiraRefreshLog(
        correlationId,
        "error" in result ? "failed" : "completed",
        retryCount + 1,
      );
    if (!retry)
      logger.info(
        { outcome: "error" in result ? "failed" : "succeeded" },
        "workdown.jira-change.completed",
      );
    return retry;
  } catch {
    jiraRefreshLog(correlationId, "failed", retryCount + 1);
    logger.info({ outcome: "failed" }, "workdown.jira-change.completed");
    return undefined;
  }
}

async function refreshSubject(
  event: unknown,
  site: Installation,
  attempt?: RefreshAttempt,
) {
  let directive: Awaited<ReturnType<typeof recover>>;
  let lookupFailed = false;
  const handle = createJiraEventHandler({
    lookupFailed: async (issue, error) => {
      lookupFailed = true;
      directive = await recover(
        refreshJob(issue),
        lookupFailure(error),
        attempt,
      );
    },
    registrations: registrationsForSubject,
    republish: async (registration) =>
      (await refreshRegistration(site, registration)).result,
  });
  const outcome = await handle(event, site.cloudId);
  if (attempt && !lookupFailed) {
    const { correlationId, retryCount } = attempt;
    if (outcome.attempted === 0)
      jiraRefreshLog(
        correlationId,
        "skipped",
        retryCount + 1,
        "no-registration",
      );
    else
      jiraRefreshLog(
        correlationId,
        outcome.failed ? "failed" : "completed",
        retryCount + 1,
      );
  }
  logger.info(outcome, "workdown.jira-change.completed");
  return directive;
}
