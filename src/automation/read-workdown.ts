import { getAppContext } from "@forge/api";
import { authenticate, installation } from "../adapters/jira/jira";
import { withJiraBudget } from "../adapters/jira/jira-budget";
import { userJiraReader } from "../adapters/jira/jira-user-reader";
import { resolverAudit } from "../logging/audit";
import { invokeCommand } from "../rpc";
import type { Commands } from "../rpc/generated/contract";
import { inputValidators } from "../rpc/generated/validators.js";

const method = "document.get";

const fail = (message: string) => ({ errors: [{ message }] });

function automationSite(runtime: ReturnType<typeof getAppContext>) {
  const registered = runtime.installation;
  if (
    !registered ||
    registered.ari.installationId !== runtime.installationAri.installationId
  )
    return undefined;
  const sites = registered.contexts.flatMap((context) => {
    const site = installation({ installContext: context.toString() });
    return site ? [site] : [];
  });
  return sites.length === 1 ? sites[0] : undefined;
}

export const createReadWorkdown =
  (invoke: typeof invokeCommand) => (payload: unknown) =>
    withJiraBudget(async () => {
      if (
        !inputValidators[method](payload) ||
        payload.connection === "development-loopback"
      )
        return fail(
          "Provide an incoming Peer Connection ID and a document ID.",
        );

      try {
        const runtime = getAppContext();
        const site = automationSite(runtime);
        if (!site)
          return fail(
            "The Jira installation for this Automation connection could not be verified.",
          );

        const verified = await authenticate(userJiraReader(), site);
        if (verified.kind !== "authenticated")
          return fail(
            "Could not verify the Jira user for this Automation connection. Check the connection and app consent.",
          );

        const result = await invoke(
          method,
          payload,
          { installation: site, principal: verified.principal },
          resolverAudit(site, verified.principal),
          { callPath: "action" },
        );
        if (!result.isOk()) {
          if (result.error.code === -32010 || result.error.code === -32013)
            return fail(
              "The received Workdown or its incoming Peer Connection is unavailable.",
            );
          return fail("Could not read the received Workdown.");
        }
        return result.value as Commands[typeof method]["result"];
      } catch {
        return fail("Could not read the received Workdown.");
      }
    });

export const readWorkdown = createReadWorkdown(invokeCommand);
