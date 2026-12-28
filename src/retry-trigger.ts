import type { AsyncEvent } from "@forge/events";
import { withLogContext } from "@forge-ahead/logging";
import { installation } from "./adapters/jira/jira";
import {
  WEB_AND_RETRY_JIRA_BUDGET_MS,
  withJiraBudget,
} from "./adapters/jira/jira-budget";
import { eventPrincipal } from "./adapters/jira/jira-event-adapter";
import { retryJiraRefresh } from "./adapters/jira/jira-trigger";
import { consumeGraphReplay } from "./adapters/twg/graph";
import { consumeBugSharing } from "./exchange/bug-sharing-worker";
import { findRegistration } from "./exchange/exchange-registry";
import type { RetryJob } from "./exchange/retry-queue";
import { consumeWithdrawal } from "./exchange/withdrawal";
import { observeInvocation } from "./logging/invocation";
import {
  backgroundLog,
  validHandoffId,
  withOperationalLogs,
} from "./logging/logging";
import { retryPeerRevocation } from "./peer-connection/revocation";
import { exchange } from "./rpc";

// Forge serializes InvocationError as a plain object in its constructor.
const requestedRetry = (value: unknown) =>
  value &&
  typeof value === "object" &&
  "_retry" in value &&
  value._retry === true;

export const onRetry = (
  event: AsyncEvent,
  context: { installContext?: string },
) =>
  withOperationalLogs(() =>
    observeInvocation(
      "retry",
      () =>
        withJiraBudget(() => {
          const handoffId = event.body?.["handoffId"];
          return withLogContext(
            validHandoffId(handoffId) ? { handoffId } : {},
            async () => {
              try {
                const result = await handleRetry(event, context);
                if (requestedRetry(result))
                  backgroundLog("retry", "retry-requested");
                return result;
              } catch (error) {
                backgroundLog("retry", "failed", { reason: "unknown" });
                throw error;
              }
            },
          );
        }, WEB_AND_RETRY_JIRA_BUDGET_MS),
      (value: unknown) => ({
        outcome: requestedRetry(value) ? "retry-requested" : "success",
      }),
    ),
  );

async function handleRetry(
  event: AsyncEvent,
  context: { installContext?: string },
) {
  const site = installation(context);
  if (!site)
    return backgroundLog("retry", "skipped", {
      reason: "installation-context-unavailable",
    });
  if (!event.body)
    return backgroundLog("retry", "skipped", { reason: "invalid-work" });
  const body = event.body as RetryJob;
  const retryCount = event.retryContext?.retryCount ?? 0;
  switch (body.kind) {
    case "bug-sharing-backfill":
    case "bug-sharing-issue":
      return consumeBugSharing(body, site, retryCount);
    case "jira-refresh":
      return retryJiraRefresh(body, site, retryCount);
    case "graph-replay":
      return consumeGraphReplay(body, site.cloudId, retryCount);
    case "withdrawal":
      return consumeWithdrawal(body["connectionId"]);
    case "peer-revocation":
      return retryPeerRevocation(body, context);
    case undefined:
      break;
    default:
      body satisfies never;
  }
  // Preserve the Exchange fallback for unexpected runtime kinds on queued
  // payloads. Its existing checks still decide whether the payload is usable.
  return retryExchange(event, site, event.body);
}

async function retryExchange(
  event: AsyncEvent,
  site: NonNullable<ReturnType<typeof installation>>,
  body: AsyncEvent["body"],
) {
  if (
    typeof body["connection"] !== "string" ||
    typeof body["document"] !== "string"
  )
    return backgroundLog("retry", "skipped", { reason: "invalid-work" });
  if (
    body["connection"] !== "development-loopback" &&
    body["stage"] !== "delivery"
  )
    return exchange.consumePeerPublication(event, site.cloudId);
  const registration = await findRegistration(
    site.cloudId,
    body["connection"],
    body["document"],
  );
  if (!registration)
    return backgroundLog("retry", "skipped", { reason: "no-registration" });
  return exchange.consume(event, {
    installation: site,
    principal: eventPrincipal(registration.accountId),
  });
}
