import { randomUUID } from "node:crypto";
import { getAppContext } from "@forge/api";
import {
  defineLogObjectSummaryPolicy,
  withLogContext,
} from "@forge-ahead/logging";
import {
  createWebtrigger,
  type WebtriggerResponse,
} from "@forge-ahead/rpc/webtrigger";
import {
  authenticate,
  authenticateAdmin,
  installation,
} from "./adapters/jira/jira";
import {
  WEB_AND_RETRY_JIRA_BUDGET_MS,
  withJiraBudget,
} from "./adapters/jira/jira-budget";
import { audit } from "./logging/audit";
import { logger, withOperationalLogs } from "./logging/logging";
import { completeDiscovery, options } from "./rpc";

const errorPolicy = defineLogObjectSummaryPolicy({
  kind: "invocationError",
  fields: {},
});

const authenticatedHandle = createWebtrigger({
  ...options,
  audit,
  installation,
  authenticate,
  context: (installation, principal) => ({ installation, principal }),
});
const adminHandle = createWebtrigger({
  ...options,
  audit,
  installation,
  authenticate: authenticateAdmin,
  context: (installation, principal) => ({ installation, principal }),
});
function isDevelopment(): boolean {
  try {
    return getAppContext().environmentType === "DEVELOPMENT";
  } catch {
    return false;
  }
}

const handle: typeof adminHandle = async (request, context) => {
  if (!isDevelopment())
    return {
      statusCode: 403,
      headers: { "Content-Type": ["application/json"] },
      body: JSON.stringify({ error: "Forbidden" }),
    };
  let method: unknown;
  try {
    method = JSON.parse(request.body ?? "").method;
  } catch {
    /* Malformed requests retain the existing admin admission policy. */
  }
  const response = await (method === "logs.list" ||
    method === "exchange.start" ||
    method === "exchange.status" ||
    method === "document.get" ||
    method === "publication.status" ||
    method === "connections.invite" ||
    method === "connections.import" ||
    method === "connections.list" ||
    method === "connections.accept" ||
    method === "connections.revoke" ||
    method === "webhooks.get" ||
    method === "webhooks.set"
    ? authenticatedHandle
    : adminHandle)(request, context);
  if (method === "connections.invite")
    return {
      ...response,
      headers: { ...response.headers, "Cache-Control": ["no-store"] },
    };
  if (method === "rpc.discover" && response.statusCode === 200)
    return {
      ...response,
      body: JSON.stringify(completeDiscovery(JSON.parse(response.body))),
    };
  return response;
};

function summarizeResponse(
  response: WebtriggerResponse,
): Record<string, unknown> {
  if (response.statusCode !== 200)
    return { statusCode: response.statusCode, outcome: "failure" };
  const envelope = JSON.parse(response.body) as { error?: { code?: unknown } };
  return {
    statusCode: response.statusCode,
    outcome: envelope.error ? "failure" : "success",
    ...(typeof envelope.error?.code === "number"
      ? { rpcErrorCode: envelope.error.code }
      : {}),
  };
}

export const runSync: typeof handle = async (request, context) =>
  withOperationalLogs(() =>
    withLogContext({ operation: "webtrigger", requestId: randomUUID() }, () =>
      logger.invocation(
        { eventType: "webtrigger" },
        () =>
          withJiraBudget(
            () => handle(request, context),
            WEB_AND_RETRY_JIRA_BUDGET_MS,
          ),
        {
          successMessage: "workdown.rpc.completed",
          errorMessage: "workdown.rpc.failed",
          errorPolicy,
          summarizeResult: summarizeResponse,
        },
      ),
    ),
  );

export const runAsync = runSync;

export { onPeer } from "./peer-handshake";
