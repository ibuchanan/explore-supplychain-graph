import { getAppContext } from "@forge/api";
import { installation } from "../adapters/jira/jira";
import { createAction } from "@forge-ahead/rpc/forge";
import { logCommandRefusal } from "../logging/command-observation";
import { inputValidators } from "../rpc/generated/validators.js";
import { nativeOptions, withCommandInvocation } from "../rpc/native";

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
    const installContext = context.toString();
    const site = installation({ installContext });
    return site ? [{ site, installContext }] : [];
  });
  return sites.length === 1 ? sites[0] : undefined;
}

const invoke = createAction(method, {
  ...nativeOptions("action"),
  installation: (context) =>
    context && typeof context === "object" ? installation(context) : undefined,
  present: (response) => {
    if ("result" in response) return response.result;
    switch (response.error.code) {
      case -32002:
        return fail("Identity verification unavailable. Retry later.");
      case -32001:
        return fail(
          "Could not verify the Jira user for this Automation connection. Check the connection and app consent.",
        );
      case -32010:
      case -32013:
        return fail(
          "The received Workdown or its incoming Peer Connection is unavailable.",
        );
      default:
        return fail("Could not read the received Workdown.");
    }
  },
});

export function readWorkdown(payload: unknown, context: unknown) {
  return withCommandInvocation("automation", async () => {
    const startedAt = performance.now();
    if (
      !inputValidators[method](payload) ||
      payload.connection === "development-loopback"
    ) {
      logCommandRefusal("action", method, "input", startedAt, -32602);
      return fail("Provide an incoming Peer Connection ID and a document ID.");
    }

    try {
      const local = automationSite(getAppContext());
      if (
        !local ||
        (context &&
          typeof context === "object" &&
          "installContext" in context &&
          (typeof context.installContext !== "string" ||
            installation({ installContext: context.installContext })
              ?.cloudId !== local.site.cloudId))
      ) {
        logCommandRefusal("action", method, "installation", startedAt);
        return fail(
          "The Jira installation for this Automation connection could not be verified.",
        );
      }
      const principal =
        context && typeof context === "object" && "principal" in context
          ? context.principal
          : undefined;
      return await invoke(payload, {
        installContext: local.installContext,
        principal,
      });
    } catch {
      return fail("Could not read the received Workdown.");
    }
  });
}
