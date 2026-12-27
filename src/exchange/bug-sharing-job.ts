type BugSharingRouteRevision = { projectId: string; revision: string };

export type BugSharingBackfillJob = BugSharingRouteRevision & {
  kind: "bug-sharing-backfill";
  nextPageToken?: string;
};

type BugSharingIssueJob = BugSharingRouteRevision & {
  kind: "bug-sharing-issue";
  issue: string;
};

export type BugSharingJob = BugSharingBackfillJob | BugSharingIssueJob;

export const isJiraId = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[1-9][0-9]{0,19}$/.test(value) &&
  value === value.trim();

export function parseBugSharingJob(
  body: Record<string, unknown>,
): BugSharingJob | undefined {
  const { projectId, revision, kind, issue, nextPageToken } = body;
  if (!isJiraId(projectId) || typeof revision !== "string") return undefined;
  if (kind === "bug-sharing-backfill")
    return {
      kind,
      projectId,
      revision,
      ...(typeof nextPageToken === "string" ? { nextPageToken } : {}),
    };
  if (kind === "bug-sharing-issue" && isJiraId(issue))
    return { kind, projectId, revision, issue };
  return undefined;
}

export function planBugSharingBackfill(
  job: BugSharingBackfillJob,
  page: {
    issues: readonly ({ id?: unknown } | null)[];
    nextPageToken?: unknown;
    isLast?: unknown;
  },
): BugSharingJob[] {
  const { projectId, revision } = job;
  const jobs: BugSharingJob[] = [];
  for (const row of page.issues) {
    if (isJiraId(row?.id))
      jobs.push({
        kind: "bug-sharing-issue",
        projectId,
        revision,
        issue: row.id,
      });
  }
  const next = page.nextPageToken;
  if (
    page.isLast === false &&
    typeof next === "string" &&
    next &&
    next !== job.nextPageToken
  )
    jobs.push({ ...job, nextPageToken: next });
  return jobs;
}
