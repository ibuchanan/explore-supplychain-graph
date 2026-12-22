import { afterEach, expect, it, vi } from "vitest";
import { call, epic } from "./workdown-export-harness";

const params = { profile: "jira-bug", issue: "10042" };
const bug = {
  ...epic,
  fields: {
    ...epic.fields,
    summary: "Fix checkout",
    issuetype: { name: "Bug", hierarchyLevel: 0, subtask: false },
    description: {
      type: "doc",
      version: 1,
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "Checkout fails for guest users." }],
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
    assignee: { displayName: "Not in the export" },
  },
};

afterEach(() => vi.unstubAllGlobals());

it("exports only the approved Bug fields without reading related items or Start date", async () => {
  const reads: string[] = [];
  const response = await call({
    issue: bug,
    params,
    route(url): undefined {
      const path = url.pathname.split("/rest/api/3/").at(-1) ?? "";
      if (path === "myself" || path === "mypermissions") return;
      reads.push(path);
      if (path === "issue/10042") {
        expect(url.searchParams.get("fields")?.split(",").sort()).toEqual([
          "description",
          "issuetype",
          "priority",
          "project",
          "security",
          "status",
          "summary",
          "updated",
        ]);
        expect(url.searchParams.get("failFast")).toBe("true");
      }
      return undefined;
    },
  });
  expect(response.result).toBe(`---
format: "workdown"
format_version: 1
type: "WorkItem"
source_id: "ari:cloud:jira:00000000-0000-4000-8000-000000000001:issue/10042"
title: "Fix checkout"
resource: "https://source.example.com/browse/DEMO-42"
work_type: "Bug"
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
    title: "Fix checkout"
    last_modified: "2026-11-15T10:30:00.000Z"
---

# Fix checkout

## Description

Checkout fails for guest users.
`);
  expect(reads.sort()).toEqual(["issue/10042", "serverInfo"]);
});

it.each([
  ["secured work item", { security: { id: "10001" } }, -32005],
  ["absent security evidence", { security: undefined }, -32006],
  ["uncertain security evidence", { security: {} }, -32006],
  ["team-managed project", { project: { simplified: true } }, -32006],
  ["absent project", { project: undefined }, -32006],
  ["absent work type", { issuetype: undefined }, -32006],
  ["absent hierarchy level", { issuetype: { name: "Bug" } }, -32006],
  [
    "subtask called Bug",
    { issuetype: { name: "Bug", hierarchyLevel: -1, subtask: true } },
    -32002,
  ],
  [
    "inconsistent Bug type",
    { issuetype: { name: "Bug", hierarchyLevel: 0, subtask: true } },
    -32002,
  ],
  [
    "Xray Test",
    { issuetype: { name: "Test", hierarchyLevel: 0, subtask: false } },
    -32002,
  ],
  ["missing description", { description: undefined }, -32004],
  ["missing priority", { priority: undefined }, -32004],
  ["incomplete status", { status: { name: "Open" } }, -32004],
] as const)(
  "refuses %s without returning a partial document",
  async (_case, fields, code) => {
    const response = await call({
      issue: { ...bug, fields: { ...bug.fields, ...fields } } as typeof epic,
      params,
    });
    expect(response).toMatchObject({ error: { code } });
    expect(response).not.toHaveProperty("result");
  },
);

it("rejects Bug even when the caller uses the Epic export profile", async () => {
  expect(await call({ issue: bug })).toMatchObject({
    error: { code: -32002, message: "Profile mismatch" },
  });
});

it.each([
  ["jira-bug", -32602],
  ["jira-epic", -32002],
] as const)(
  "keeps Bug out of Exchange when requested with %s",
  async (profile, code) => {
    const response = await call({
      method: "exchange.start",
      issue: bug,
      params: { ...params, profile, connection: "development-loopback" },
      route(url) {
        if (url.pathname.endsWith("/mypermissions"))
          return Response.json({
            permissions: { ADMINISTER_PROJECTS: { havePermission: true } },
          });
        return undefined;
      },
    });
    expect(response).toMatchObject({ error: { code } });
    expect(response).not.toHaveProperty("result");
  },
);

it.each([401, 403, 404])(
  "does not distinguish unreadable from missing Jira work (%s)",
  async (status) => {
    expect(await call({ status, params })).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: {
        code: -32001,
        message: "Forbidden",
        data: {
          remediation: {
            action: "check_reference_and_access",
            message:
              "Check the local Jira issue reference and your access to it.",
          },
        },
      },
    });
  },
);
