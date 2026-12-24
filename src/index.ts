import { AsyncLocalStorage } from "node:async_hooks";
import {
  createWebtrigger,
  type WebtriggerResponse,
} from "@forge-ahead/rpc/webtrigger";
import {
  authenticateWebCaller,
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
import { authorizeWebCommand, completeDiscovery, options } from "./rpc";
import { isDevelopment } from "./runtime-environment";
import { exportRemediation } from "./workdown/export-remediation";

const exportRead = new AsyncLocalStorage<{ transient: boolean }>();
// One admission for every caller; Command authorization requires Site Admin.
const admit = createWebtrigger({
  ...options,
  authorize: authorizeWebCommand,
  audit,
  installation,
  authenticate: authenticateWebCaller,
  context: (installation, principal): CommandContext => {
    const read = exportRead.getStore();
    return {
      installation,
      principal,
      ...(read && {
        onTransientJiraRead: () => {
          read.transient = true;
        },
      }),
    };
  },
});
function remediateExportResponse(
  response: WebtriggerResponse,
  transient: boolean,
) {
  if (response.statusCode !== 200) return response;
  const body = JSON.parse(response.body);
  if (!body?.error) return response;
  const { code, data } = body.error;
  const remediation = exportRemediation(code, transient);
  if (!remediation || (data !== undefined && !isDataObject(data)))
    return response;
  body.error.data = { ...data, remediation };
  return { ...response, body: JSON.stringify(body) };
}

function isDataObject(data: unknown): data is Record<string, unknown> {
  return data !== null && typeof data === "object" && !Array.isArray(data);
}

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
  if (method === "workdown.export") {
    const read = { transient: false };
    const response = await exportRead.run(read, () => admit(request, context));
    return remediateExportResponse(response, read.transient);
  }
  const response = await admit(request, context);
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
