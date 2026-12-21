import {
  type CommandContext,
  hasProjectAdminPermission,
  type Installation,
  readSourceJira,
} from "../adapters/jira/jira";
import { eventPrincipal } from "../adapters/jira/jira-event-adapter";
import {
  activePeer,
  readLifecycle,
} from "../peer-connection/connection-storage";
import { failureStatus, type IngestionFailure, nativeRetry } from "../retry";
import { exchange } from "../rpc";
import { generateWorkdown } from "../workdown/workdown";
import { bugSharingQueue, readBugSharingRoute } from "./bug-sharing";

const jiraId = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[1-9][0-9]{0,19}$/.test(value) &&
  value === value.trim();
const pageSize = 25;

export async function queueBugFromJiraEvent(
  event: unknown,
  site: Installation,
) {
  const input = event as
    | {
        eventType?: unknown;
        issue?: {
          id?: unknown;
          fields?: {
            project?: { id?: unknown };
            issuetype?: { name?: unknown };
          };
        };
      }
    | undefined;
  if (
    input?.eventType !== "avi:jira:created:issue" &&
    input?.eventType !== "avi:jira:updated:issue"
  )
    return;
  const issue = input.issue?.id;
  const fields = input.issue?.fields;
  const projectId = fields?.project?.id;
  if (!jiraId(issue) || !jiraId(projectId) || fields?.issuetype?.name !== "Bug")
    return;
  const route = await readBugSharingRoute(site.cloudId, projectId);
  if (route) await queueBug(projectId, route.revision, issue);
}

export async function consumeBugSharing(
  body: Record<string, unknown>,
  site: Installation,
  retryCount: number,
) {
  const { projectId, revision, kind } = body;
  if (!jiraId(projectId) || typeof revision !== "string") return;
  const load = () => readBugSharingRoute(site.cloudId, projectId);
  const route = await load();
  if (!route || route.revision !== revision) return;
  const record = (await readLifecycle(route.connectionId))?.payload.record;
  if (!activePeer(record, route.connectionId, "outgoing")) return;
  let transient: IngestionFailure | undefined;
  const context: CommandContext = {
    installation: site,
    principal: eventPrincipal(route.accountId),
    onTransientJiraRead: (failure) => {
      transient = failure;
    },
  };
  const retry = () => {
    if (!transient) return;
    const now = Date.now();
    return nativeRetry(
      failureStatus(
        transient,
        0,
        undefined,
        retryCount + 1,
        now,
        Math.random(),
      ),
      now,
    );
  };
  if (!(await hasProjectAdminPermission(projectId, context))) return retry();
  const current = async () => (await load())?.revision === revision;
  if (kind === "bug-sharing-backfill") {
    await backfillPage(context, {
      projectId,
      revision,
      token: body["nextPageToken"],
      current,
    });
    return retry();
  }
  const { issue } = body;
  if (kind !== "bug-sharing-issue" || !jiraId(issue)) return;
  await exchange.start(
    { issue, profile: "jira-bug", connection: route.connectionId },
    context,
    {
      current,
      generate: (params, caller) => generateWorkdown(params, caller, projectId),
      schedule: async (_body, delay) =>
        queueBug(projectId, revision, issue, delay),
    },
  );
  return retry();
}

async function backfillPage(
  context: CommandContext,
  {
    projectId,
    revision,
    token,
    current,
  }: {
    projectId: string;
    revision: string;
    token: unknown;
    current: () => Promise<boolean>;
  },
) {
  const query = new URLSearchParams({
    jql: `project = ${projectId} AND issuetype = "Bug" ORDER BY id ASC`,
    maxResults: String(pageSize),
    fields: "id",
    failFast: "true",
  });
  if (typeof token === "string") query.set("nextPageToken", token);
  const response = await readSourceJira(context, `search/jql?${query}`).catch(
    () => undefined,
  );
  if (!response?.ok) return;
  const page = (await response.json()) as {
    issues?: { id?: unknown }[];
    nextPageToken?: unknown;
    isLast?: unknown;
  } | null;
  if (
    !Array.isArray(page?.issues) ||
    page.issues.length > pageSize ||
    !(await current())
  )
    return;
  for (const row of page.issues) {
    if (jiraId(row?.id)) await queueBug(projectId, revision, row.id);
  }
  const next = page.nextPageToken;
  if (
    page.isLast === false &&
    typeof next === "string" &&
    next &&
    next !== token
  )
    await bugSharingQueue.push({
      body: {
        kind: "bug-sharing-backfill",
        projectId,
        revision,
        nextPageToken: next,
      },
    });
}

async function queueBug(
  projectId: string,
  revision: string,
  issue: string,
  delayInSeconds?: number,
) {
  await bugSharingQueue.push({
    body: { kind: "bug-sharing-issue", projectId, revision, issue },
    ...(delayInSeconds === undefined ? {} : { delayInSeconds }),
    concurrency: { key: `bug-sharing:${issue}`, limit: 1 },
  });
}
