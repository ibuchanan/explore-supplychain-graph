import { afterEach, describe, expect, it, vi } from "vitest";
import { call, callResult, epic, failure } from "./workdown-export-harness";

const profiles = [
  { profile: "jira-bug", workType: "Bug" },
  { profile: "jira-test", workType: "Test" },
  { profile: "jira-test-set", workType: "Test Set" },
  { profile: "jira-test-plan", workType: "Test Plan" },
  { profile: "jira-test-execution", workType: "Test Execution" },
] as const;

function standaloneIssue(name: string) {
  return {
    ...epic,
    fields: {
      ...epic.fields,
      summary: "Verify checkout",
      issuetype: { id: "10420", name, hierarchyLevel: 0, subtask: false },
      description: {
        type: "doc",
        version: 1,
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: "Check guest checkout." }],
          },
        ],
      },
      status: { name: "Open", statusCategory: { key: "new" } },
      priority: { name: "High" },
      resolution: { name: "Not in the export" },
      labels: ["not-in-the-export"],
      created: "2026-11-14T10:30:00.000Z",
      duedate: "2026-11-20",
      parent: { id: "10001" },
      issuelinks: [{ id: "10002" }],
      assignee: { displayName: "Excluded person" },
      attachment: [{ filename: "excluded-file" }],
      customfield_15000: "excluded requirement",
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

describe.each(profiles)("$profile", ({ workType }) => {
  const issue = standaloneIssue(workType);
  const params = { issue: issue.id };

  it("exports only approved fields without related reads or Start date", async () => {
    const reads: string[] = [];
    const result = await call({
      issue,
      params,
      route(url): undefined {
        const path = url.pathname.split("/rest/api/3/").at(-1);
        if (!path || path === "myself" || path === "mypermissions") return;
        const fields = url.searchParams.get("fields");
        reads.push(fields === "issuetype" ? `${path}?fields=issuetype` : path);
        if (path === "issue/10042") {
          expect(url.searchParams.get("failFast")).toBe("true");
          if (fields === "issuetype") return;
          expect(fields?.split(",").sort()).toEqual([
            "description",
            "issuetype",
            "priority",
            "project",
            "security",
            "status",
            "summary",
            "updated",
          ]);
        }
      },
    });
    expect(result).toBe(`---
format: "workdown"
format_version: 1
type: "WorkItem"
source_id: "ari:cloud:jira:00000000-0000-4000-8000-000000000001:issue/10042"
title: "Verify checkout"
resource: "https://source.example.com/browse/DEMO-42"
work_type: "${workType}"
key: "DEMO-42"
work_status:
  name: "Open"
  category: "todo"
priority: "High"
updated_at: "2026-11-15T10:30:00.000Z"
generated:
  by: "workdown/1"
sources:
  - id: "ari:cloud:jira:00000000-0000-4000-8000-000000000001:issue/10042"
    resource: "https://source.example.com/browse/DEMO-42"
    title: "Verify checkout"
    last_modified: "2026-11-15T10:30:00.000Z"
---

# Verify checkout

## Description

Check guest checkout.
`);
    expect(reads.sort()).toEqual([
      "issue/10042",
      "issue/10042?fields=issuetype",
      "serverInfo",
    ]);
  });

  it.each([
    ["a secured work item", { security: { id: "10001" } }, -32005],
    ["unknown issue security", { security: undefined }, -32006],
    ["a team-managed project", { project: { simplified: true } }, -32006],
    [
      "a subtask",
      { issuetype: { ...issue.fields.issuetype, subtask: true } },
      -32021,
    ],
    ["a missing description", { description: undefined }, -32004],
  ] as const)(
    "refuses %s without disclosure",
    async (_scenario, fields, code) => {
      expect(
        await failure(
          callResult({
            issue: { ...issue, fields: { ...issue.fields, ...fields } },
            params,
          }),
        ),
      ).toMatchObject({ kind: "rpc", code });
    },
  );

  it("requires the exact Jira type name", async () => {
    expect(
      await failure(
        callResult({ issue: standaloneIssue(workType.toLowerCase()), params }),
      ),
    ).toMatchObject({ kind: "rpc", code: -32021 });
  });
});

const testIssue = standaloneIssue("Test");
const testParams = { issue: testIssue.key };

it.each([
  [1, -32021],
  [0.5, -32006],
] as const)(
  "refuses a Test at hierarchy level %s",
  async (hierarchyLevel, code) => {
    const issue = {
      ...testIssue,
      fields: {
        ...testIssue.fields,
        issuetype: { ...testIssue.fields.issuetype, hierarchyLevel },
      },
    };
    expect(
      await failure(callResult({ issue, params: testParams })),
    ).toMatchObject({
      kind: "rpc",
      code,
    });
  },
);

it("exports the same-named Jira type with a different ID", async () => {
  const issue = {
    ...testIssue,
    fields: {
      ...testIssue.fields,
      issuetype: { ...testIssue.fields.issuetype, id: "10421" },
    },
  };
  expect(await call({ issue, params: testParams })).toContain(
    'work_type: "Test"',
  );
});

it("refuses an indeterminate source identity without a partial document", async () => {
  const refused = await failure(
    callResult({
      issue: { ...testIssue, id: 10042 } as unknown as typeof epic,
      params: testParams,
    }),
  );
  expect(refused.kind).toBe("rpc");
});

const bug = standaloneIssue("Bug");
const bugParams = { issue: bug.id };

it.each([
  ["uncertain security evidence", { security: {} }, -32006],
  ["an absent project", { project: undefined }, -32006],
  ["an absent work type", { issuetype: undefined }, -32006],
  [
    "a blank type name",
    { issuetype: { ...bug.fields.issuetype, name: "" } },
    -32006,
  ],
  [
    "an absent hierarchy level",
    { issuetype: { name: "Bug", subtask: false } },
    -32006,
  ],
  [
    "an absent subtask flag",
    { issuetype: { name: "Bug", hierarchyLevel: 0 } },
    -32006,
  ],
  ["a missing priority", { priority: undefined }, -32004],
  ["an incomplete status", { status: { name: "Open" } }, -32004],
] as const)("refuses a Bug with %s", async (_scenario, fields, code) => {
  expect(
    await failure(
      callResult({
        issue: { ...bug, fields: { ...bug.fields, ...fields } } as typeof epic,
        params: bugParams,
      }),
    ),
  ).toMatchObject({ kind: "rpc", code });
});

it("refuses a Bug when Exchange is started with the Epic profile", async () => {
  const refused = await failure(
    callResult({
      method: "exchange.start",
      issue: bug,
      params: {
        ...bugParams,
        profile: "jira-epic",
        connection: "development-loopback",
      },
      route(url) {
        if (url.pathname.endsWith("/mypermissions")) {
          return Response.json({
            permissions: { ADMINISTER_PROJECTS: { havePermission: true } },
          });
        }
        return undefined;
      },
    }),
  );
  expect(refused).toMatchObject({ kind: "rpc", code: -32021 });
});

it("does not extend Exchange eligibility to standalone profiles", async () => {
  const refused = await failure(
    callResult({
      method: "exchange.start",
      issue: testIssue,
      params: {
        ...testParams,
        profile: "jira-test",
        connection: "development-loopback",
      },
    }),
  );
  expect(refused).toMatchObject({ kind: "rpc", code: -32602 });
});

it.each([401, 403, 404])(
  "does not distinguish unreadable from missing Jira work (%s)",
  async (status) => {
    expect(
      (await failure(callResult({ status, params: bugParams }))).error,
    ).toEqual({
      code: -32001,
      message: "Not permitted",
      data: {
        remediation: {
          action: "check_reference_and_access",
          message:
            "Check the local Jira issue reference and your access to it.",
        },
      },
    });
  },
);
