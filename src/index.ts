import { getAppContext } from "@forge/api";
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
import { commandErrors } from "./errors/command-errors";
import { observeInvocation, type ReturnedOutcome } from "./logging/invocation";
import { withOperationalLogs } from "./logging/logging";
import { completeDiscovery, options } from "./rpc";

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
  const response = await (method === "docs.read" ||
    method === "logs.list" ||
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

const refusedRpcCodes = new Set([
  -32700, // Parse error
  -32600, // Invalid request
  -32601, // Method not found
  -32602, // Invalid params
  -32001, // Forbidden
  commandErrors["invitation-rejected"].code,
  commandErrors["invitation-already-recorded"].code,
]);
const knownRpcCodes = new Set([
  ...refusedRpcCodes,
  -32603, // Internal error
  -32000, // Command failed
  ...Object.values(commandErrors).map(({ code }) => code),
]);

function hasField<K extends string>(
  value: unknown,
  key: K,
): value is Record<K, unknown> {
  return value !== null && typeof value === "object" && key in value;
}

function recognizedRpcCode(error: unknown): number | undefined {
  if (!hasField(error, "code")) return undefined;
  const { code } = error;
  return typeof code === "number" && knownRpcCodes.has(code) ? code : undefined;
}

function classifyResponse({
  statusCode,
  body,
}: WebtriggerResponse): ReturnedOutcome {
  if (statusCode !== 200)
    return {
      statusCode,
      outcome: statusCode >= 400 && statusCode < 500 ? "refused" : "failure",
    };
  const envelope: unknown = JSON.parse(body);
  if (hasField(envelope, "error")) {
    const rpcErrorCode = recognizedRpcCode(envelope.error);
    return {
      statusCode,
      outcome:
        rpcErrorCode !== undefined && refusedRpcCodes.has(rpcErrorCode)
          ? "refused"
          : "failure",
      ...(rpcErrorCode === undefined ? {} : { rpcErrorCode }),
    };
  }
  return {
    statusCode,
    outcome: hasField(envelope, "result") ? "success" : "failure",
  };
}

export const runSync: typeof handle = async (request, context) =>
  withOperationalLogs(() =>
    observeInvocation(
      "webtrigger",
      () =>
        withJiraBudget(
          () => handle(request, context),
          WEB_AND_RETRY_JIRA_BUDGET_MS,
        ),
      classifyResponse,
    ),
  );

export const runAsync = runSync;

export { onPeer } from "./peer-handshake";
