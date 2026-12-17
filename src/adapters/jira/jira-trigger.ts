import { Queue } from "@forge/events";
import type { ExchangeRegistration } from "../../exchange";
import {
  findRegistration,
  registrationsForSubject,
} from "../../exchange/exchange-registry";
import { createJiraEventHandler } from "../../exchange/jira-events";
import { logger, withOperationalLogs } from "../../logging/logging";
import {
  classifyFailure,
  failureStatus,
  type IngestionFailure,
  retryDirective,
  toInvocationRetry,
} from "../../retry";
import { exchange } from "../../rpc";
import { type Installation, installation } from "./jira";
import { withJiraBudget } from "./jira-budget";
import { eventPrincipal } from "./jira-event-adapter";

const queue = new Queue({ key: "workdown-retries" });
type RefreshJob = { kind: "jira-refresh"; issue: string; connection?: string };

async function recover(
  job: RefreshJob,
  failure: IngestionFailure,
  retryCount?: number,
) {
  const now = Date.now();
  const status = failureStatus(
    failure,
    0,
    undefined,
    (retryCount ?? -1) + 2,
    now,
    Math.random(),
  );
  const retry = retryDirective(status, now);
  let outcome: string = status.state;
  if (retry && retryCount === undefined) {
    try {
      await queue.push({ body: job, delayInSeconds: retry.delay });
    } catch {
      outcome = "enqueue-failed";
    }
  }
  logger.info(
    { outcome, reason: failure.kind },
    "workdown.jira-change.recovery",
  );
  if (retryCount !== undefined) return toInvocationRetry(retry);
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
  retryCount?: number,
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
      ? await recover(refreshJob(issue, connection), failure, retryCount)
      : undefined;
  return { result, retry };
}

export const onJiraChange = (
  event: unknown,
  context: { installContext?: string },
) =>
  withOperationalLogs(() =>
    withJiraBudget(() => {
      const site = installation(context);
      if (site) return refreshSubject(event, site);
      return undefined;
    }, 14_750),
  );

export async function retryJiraRefresh(
  body: Record<string, unknown>,
  site: Installation,
  retryCount: number,
) {
  const { issue, connection } = body;
  if (typeof issue !== "string" || !/^\d+$/.test(issue)) return;
  if (connection === undefined)
    return refreshSubject(
      { eventType: "avi:jira:updated:issue", issue: { id: issue } },
      site,
      retryCount,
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
      retryCount,
    );
  }
  if (!registration) {
    logger.info(
      { outcome: "no-registration" },
      "workdown.jira-change.recovery",
    );
    return;
  }
  try {
    const { result, retry } = await refreshRegistration(
      site,
      registration,
      retryCount,
    );
    if (!retry)
      logger.info(
        { outcome: "error" in result ? "failed" : "succeeded" },
        "workdown.jira-change.completed",
      );
    return retry;
  } catch {
    logger.info({ outcome: "failed" }, "workdown.jira-change.completed");
    return undefined;
  }
}

async function refreshSubject(
  event: unknown,
  site: Installation,
  retryCount?: number,
) {
  let directive: Awaited<ReturnType<typeof recover>>;
  const handle = createJiraEventHandler({
    lookupFailed: async (issue, error) => {
      directive = await recover(
        refreshJob(issue),
        lookupFailure(error),
        retryCount,
      );
    },
    registrations: registrationsForSubject,
    republish: async (registration) =>
      (await refreshRegistration(site, registration)).result,
  });
  const outcome = await handle(event, site.cloudId);
  logger.info(outcome, "workdown.jira-change.completed");
  return directive;
}
