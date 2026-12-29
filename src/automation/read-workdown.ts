import { getAppContext } from "@forge/api";
import { type Installation, installation } from "../adapters/jira/jira";
import { createAction } from "@forge-ahead/rpc/forge";
import { inputValidators } from "../rpc/generated/validators.js";
import {
  nativeOptions,
  refusal,
  refuseBeforeDispatch,
  requestsLoopback,
  withCommandInvocation,
} from "../rpc/native";

const method = "document.get";
const fail = (message: string) => ({ errors: [{ message }] });

/** Automation runs for exactly one registered site, never the rule's input. */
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

/** A rule context that names a site must name the registered one. */
function contextMatches(context: unknown, site: Installation) {
  if (!context || typeof context !== "object" || !("installContext" in context))
    return true;
  return (
    typeof context.installContext === "string" &&
    installation({ installContext: context.installContext })?.cloudId ===
      site.cloudId
  );
}

function automationRefusal(payload: unknown, context: unknown) {
  if (!inputValidators[method](payload) || requestsLoopback(payload))
    return refusal("input", -32602);
  const site = automationSite(getAppContext());
  if (!site || !contextMatches(context, site)) return refusal("installation");
  return undefined;
}

const invoke = createAction(method, {
  ...nativeOptions("action"),
  installation: () => automationSite(getAppContext()),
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
    try {
      const refused = refuseBeforeDispatch("action", method, () =>
        automationRefusal(payload, context),
      );
      if (refused?.gate === "input")
        return fail(
          "Provide an incoming Peer Connection ID and a document ID.",
        );
      if (refused)
        return fail(
          "The Jira installation for this Automation connection could not be verified.",
        );
      return await invoke(payload, context);
    } catch {
      return fail("Could not read the received Workdown.");
    }
  });
}
