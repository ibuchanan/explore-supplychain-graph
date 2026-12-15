import { getAppContext } from "@forge/api";
import { registrationsForSubject } from "../../exchange/exchange-registry";
import { createJiraEventHandler } from "../../exchange/jira-events";
import { logger, withOperationalLogs } from "../../logging/logging";
import { realPeerDeliveryEnabled } from "../../peer-delivery-config";
import { exchange } from "../../rpc";
import { installation } from "./jira";
import { withJiraBudget } from "./jira-budget";
import { eventPrincipal } from "./jira-event-adapter";

export const onJiraChange = (
  event: unknown,
  context: { installContext?: string },
) =>
  withOperationalLogs(() =>
    withJiraBudget(() => handleJiraChange(event, context), 14_750),
  );

async function handleJiraChange(
  event: unknown,
  context: { installContext?: string },
) {
  const site = installation(context);
  if (
    !site ||
    (getAppContext().environmentType !== "DEVELOPMENT" &&
      !realPeerDeliveryEnabled())
  )
    return;
  const handle = createJiraEventHandler({
    registrations: registrationsForSubject,
    republish: (registration) =>
      exchange.start(
        {
          connection: registration.connection,
          profile: "jira-epic",
          issue: registration.document.split("/").at(-1) as string,
        },
        {
          installation: site,
          principal: eventPrincipal(registration.accountId),
        },
      ),
  });
  try {
    const outcome = await handle(event, site.cloudId);
    logger.info(outcome, "workdown.jira-change.completed");
  } catch {
    // Raw Jira events, errors and context are disclosure surfaces.
    logger.info({ outcome: "unavailable" }, "workdown.jira-change.failed");
  }
}
