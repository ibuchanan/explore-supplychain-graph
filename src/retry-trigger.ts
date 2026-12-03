import { getAppContext } from "@forge/api";
import type { AsyncEvent } from "@forge/events";
import { registeredExchanges } from "./exchange-registry";
import { installation } from "./jira";
import { withJiraBudget } from "./jira-budget";
import { eventPrincipal } from "./jira-event-adapter";
import { withOperationalLogs } from "./logging";
import { retryPeerRevocation } from "./peer-handshake";
import { exchange } from "./rpc";

export const onRetry = (
  event: AsyncEvent,
  context: { installContext?: string },
) =>
  withOperationalLogs(() =>
    withJiraBudget(() => handleRetry(event, context), 34_750),
  );

async function handleRetry(
  event: AsyncEvent,
  context: { installContext?: string },
) {
  const site = installation(context);
  if (!site) return;
  const body = event.body;
  if (body?.["kind"] === "peer-revocation")
    return retryPeerRevocation(body, context);
  if (getAppContext().environmentType !== "DEVELOPMENT") return;
  if (
    !body ||
    typeof body["connection"] !== "string" ||
    typeof body["document"] !== "string"
  )
    return;
  const registration = (await registeredExchanges(site.cloudId)).find(
    (row) =>
      row.connection === body["connection"] &&
      row.document === body["document"],
  );
  if (!registration) return;
  return exchange.consume(event, {
    installation: site,
    principal: eventPrincipal(registration.accountId),
  });
}
