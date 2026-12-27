import { describe, expect, it } from "vitest";
import {
  parseBugSharingJob,
  planBugSharingBackfill,
} from "../../src/exchange/bug-sharing-job";

const route = { projectId: "10001", revision: "route-revision" };
const backfill = { kind: "bug-sharing-backfill", ...route } as const;
const issueJob = { kind: "bug-sharing-issue", ...route, issue: "10042" };

describe("parseBugSharingJob", () => {
  it.each([
    [backfill, backfill],
    [
      { ...backfill, nextPageToken: "page-2" },
      { ...backfill, nextPageToken: "page-2" },
    ],
    [
      { ...backfill, nextPageToken: "" },
      { ...backfill, nextPageToken: "" },
    ],
    [{ ...backfill, nextPageToken: 2 }, backfill],
    [{ ...issueJob, handoffId: "ignored" }, issueJob],
    [
      { ...issueJob, revision: "" },
      { ...issueJob, revision: "" },
    ],
  ])("parses %o as %o", (body, expected) => {
    expect(parseBugSharingJob(body)).toEqual(expected);
  });

  it.each([
    ["missing kind", route],
    ["unknown kind", { ...issueJob, kind: "jira-refresh" }],
    ["missing project", { kind: backfill.kind, revision: route.revision }],
    ["numeric project", { ...backfill, projectId: 10001 }],
    ["zero project", { ...backfill, projectId: "0" }],
    ["leading-zero project", { ...backfill, projectId: "010001" }],
    ["oversized project", { ...backfill, projectId: "1".repeat(21) }],
    ["project with trailing newline", { ...backfill, projectId: "10001\n" }],
    ["missing revision", { kind: backfill.kind, projectId: route.projectId }],
    ["non-string revision", { ...backfill, revision: 1 }],
    ["missing issue", { kind: issueJob.kind, ...route }],
    ["numeric issue", { ...issueJob, issue: 10042 }],
    ["non-ID issue", { ...issueJob, issue: "BUG-1" }],
  ])("drops a body with %s", (_reason, body) => {
    expect(parseBugSharingJob(body)).toBeUndefined();
  });
});

describe("planBugSharingBackfill", () => {
  it("queues valid Bugs in page order, then the next page", () => {
    expect(
      planBugSharingBackfill(backfill, {
        issues: [{ id: "10042" }, null, { id: 10044 }, {}, { id: "10043" }],
        isLast: false,
        nextPageToken: "page-2",
      }),
    ).toEqual([
      issueJob,
      { ...issueJob, issue: "10043" },
      { ...backfill, nextPageToken: "page-2" },
    ]);
  });

  it.each([
    ["repeated token", { isLast: false, nextPageToken: "page-2" }],
    ["empty token", { isLast: false, nextPageToken: "" }],
    ["missing token", { isLast: false }],
    ["non-string token", { isLast: false, nextPageToken: 3 }],
    ["last page", { isLast: true, nextPageToken: "page-3" }],
    ["no pagination flag", { nextPageToken: "page-3" }],
  ])("queues only the page's Bugs with %s", (_reason, pagination) => {
    expect(
      planBugSharingBackfill(
        { ...backfill, nextPageToken: "page-2" },
        {
          issues: [{ id: "10042" }],
          ...pagination,
        },
      ),
    ).toEqual([issueJob]);
  });
});
