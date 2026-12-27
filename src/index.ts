import { createWebtrigger } from "@forge-ahead/rpc/webtrigger";
import {
  authenticate,
  type CommandContext,
  installation,
} from "./adapters/jira/jira";
import {
  WEB_AND_RETRY_JIRA_BUDGET_MS,
  withJiraBudget,
} from "./adapters/jira/jira-budget";
import { audit } from "./logging/audit";
import { observeInvocation } from "./logging/invocation";
import { withOperationalLogs } from "./logging/logging";
import { classifyWebtriggerResponse } from "./logging/webtrigger-outcome";
import { authorizeWebCommand, options } from "./rpc";
import { isDevelopment } from "./runtime-environment";

// Verify identity at admission; each Command applies its own authorization.
const admit = createWebtrigger({
  ...options,
  authorize: authorizeWebCommand,
  audit,
  installation,
  authenticate,
  context: (installation, principal): CommandContext => ({
    installation,
    principal,
  }),
});

const handle: typeof admit = async (request, context) => {
  if (!isDevelopment())
    return {
      statusCode: 403,
      headers: { "Content-Type": ["application/json"] },
      body: JSON.stringify({ error: "Forbidden" }),
    };
  // The method selects response decoration only; admission never depends on it.
  let method: unknown;
  try {
    method = JSON.parse(request.body ?? "").method;
  } catch {
    /* Malformed requests fail after authentication as JSON-RPC errors. */
  }
  const response = await admit(request, context);
  if (method === "connections.invite")
    return {
      ...response,
      headers: { ...response.headers, "Cache-Control": ["no-store"] },
    };
  return response;
};

export const runSync: typeof handle = async (request, context) =>
  withOperationalLogs(() =>
    observeInvocation(
      "webtrigger",
      () =>
        withJiraBudget(
          () => handle(request, context),
          WEB_AND_RETRY_JIRA_BUDGET_MS,
        ),
      classifyWebtriggerResponse,
    ),
  );

export const runAsync = runSync;

export { onPeer } from "./peer-handshake";
