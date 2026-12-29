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
import { exchange } from "../rpc";
import { readBugSharingRoute } from "./bug-sharing";
import {
  type BugSharingBackfillJob,
  type BugSharingJob,
  isJiraId,
  parseBugSharingJob,
  planBugSharingBackfill,
} from "./bug-sharing-job";
import { type IngestionFailure, nativeRetry } from "./retry";
import { enqueueRetry } from "./retry-queue";
import { fail } from "./retry-stage";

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
  if (
    !isJiraId(issue) ||
    !isJiraId(projectId) ||
    fields?.issuetype?.name !== "Bug"
  )
    return;
  const route = await readBugSharingRoute(site.cloudId, projectId);
  if (route)
    await enqueueBugSharingJob({
      kind: "bug-sharing-issue",
      projectId,
      revision: route.revision,
      issue,
    });
}

export async function consumeBugSharing(
  body: Record<string, unknown>,
  site: Installation,
  retryCount: number,
) {
  const job = parseBugSharingJob(body);
  if (!job) return;
  const { projectId, revision } = job;
  const load = () => readBugSharingRoute(site.cloudId, projectId);
  const route = await load();
  if (!route || route.revision !== revision) return;
  const lifecycle = await readLifecycle(route.connectionId);
  if (!activePeer(lifecycle, route.connectionId, "outgoing", Date.now()))
    return;
  let transient: IngestionFailure | undefined;
  const context: CommandContext = {
    installation: site,
    principal: eventPrincipal(route.accountId),
    callPath: "event",
    onJiraReadFailure: (_, retry) => {
      if (retry) transient = retry;
    },
  };
  const retry = () => {
    if (!transient) return;
    const now = Date.now();
    return nativeRetry(
      fail(
        transient,
        { sequence: 0, attempts: retryCount + 1 },
        { now, random: Math.random() },
      ),
      now,
    );
  };
  if (!(await hasProjectAdminPermission(projectId, context))) return retry();
  const current = async () => (await load())?.revision === revision;
  if (job.kind === "bug-sharing-backfill") {
    await backfillPage(context, job, current);
  } else {
    await exchange.shareBug(
      { issue: job.issue, connection: route.connectionId, projectId },
      context,
      { current, schedule: (delay) => enqueueBugSharingJob(job, delay) },
    );
  }
  return retry();
}

async function backfillPage(
  context: CommandContext,
  job: BugSharingBackfillJob,
  current: () => Promise<boolean>,
) {
  const { projectId, nextPageToken } = job;
  const query = new URLSearchParams({
    jql: `project = ${projectId} AND issuetype = "Bug" ORDER BY id ASC`,
    maxResults: String(pageSize),
    fields: "id",
    failFast: "true",
  });
  if (nextPageToken !== undefined) query.set("nextPageToken", nextPageToken);
  const response = await readSourceJira(context, `search/jql?${query}`).catch(
    () => undefined,
  );
  if (!response?.ok) return;
  const page = (await response.json()) as {
    issues?: ({ id?: unknown } | null)[];
    nextPageToken?: unknown;
    isLast?: unknown;
  } | null;
  const { issues, isLast, nextPageToken: next } = page ?? {};
  if (!Array.isArray(issues) || issues.length > pageSize || !(await current()))
    return;
  for (const followUp of planBugSharingBackfill(job, {
    issues,
    isLast,
    nextPageToken: next,
  }))
    await enqueueBugSharingJob(followUp);
}

async function enqueueBugSharingJob(
  job: BugSharingJob,
  delayInSeconds?: number,
) {
  if (job.kind === "bug-sharing-backfill") await enqueueRetry(job);
  else
    await enqueueRetry(job, {
      delayInSeconds,
      concurrencyKey: `bug-sharing:${job.issue}`,
    });
}
