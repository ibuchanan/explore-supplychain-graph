import type { AsyncEvent } from "@forge/events";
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
import { consumeWithdrawal } from "./exchange/withdrawal";
import { observeInvocation } from "./logging/invocation";
import { withOperationalLogs } from "./logging/logging";
import { retryPeerRevocation } from "./peer-connection/revocation";
import { exchange } from "./rpc";

export const onRetry = (
  event: AsyncEvent,
  context: { installContext?: string },
) =>
  withOperationalLogs(() =>
    observeInvocation(
      "retry",
      () =>
        withJiraBudget(
          () => handleRetry(event, context),
          WEB_AND_RETRY_JIRA_BUDGET_MS,
        ),
      // Forge serializes InvocationError as a plain object in its constructor.
      (value: unknown) => ({
        outcome:
          value &&
          typeof value === "object" &&
          "_retry" in value &&
          value._retry === true
            ? "retry-requested"
            : "success",
      }),
    ),
  );

async function handleRetry(
  event: AsyncEvent,
  context: { installContext?: string },
) {
  const site = installation(context);
  if (!site) return;
  const body = event.body;
  if (!body) return;
  const retryCount = event.retryContext?.retryCount ?? 0;
  switch (body["kind"]) {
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
  }
  return retryExchange(event, site, body);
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
    return;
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
  if (!registration) return;
  return exchange.consume(event, {
    installation: site,
    principal: eventPrincipal(registration.accountId),
  });
}
