import { afterEach, expect, it, vi } from "vitest";
import { call, cloudId, epic } from "./workdown-export-harness";

const env = "WORKDOWN_XRAY_TEST_TYPE_IDS";
const typeId = "10420";
const params = { profile: "jira-test", issue: "DEMO-42" };
const testIssue = {
  ...epic,
  fields: {
    ...epic.fields,
    summary: "Verify checkout",
    issuetype: { id: typeId, name: "Test", hierarchyLevel: 0, subtask: false },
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
    assignee: { displayName: "Excluded person" },
    attachment: [{ filename: "excluded-file" }],
    customfield_15000: "excluded requirement",
  },
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("exports only approved Test fields without a type pin or related reads", async () => {
  vi.stubEnv(env, undefined);
  const reads: string[] = [];
  const response = await call({
    issue: testIssue,
    params,
    route(url): undefined {
      const path = url.pathname.split("/rest/api/3/").at(-1) ?? "";
      if (path === "myself" || path === "mypermissions") return;
      reads.push(path);
      if (path === "issue/DEMO-42") {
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
      }
    },
  });
  expect(response.result).toBe(`---
format: "workdown"
format_version: 1
type: "WorkItem"
source_id: "ari:cloud:jira:00000000-0000-4000-8000-000000000001:issue/10042"
title: "Verify checkout"
resource: "https://source.example.com/browse/DEMO-42"
work_type: "Test"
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
  expect(reads.sort()).toEqual(["issue/DEMO-42", "serverInfo"]);
});

it("refuses an indeterminate source identity without a partial document", async () => {
  vi.stubEnv(env, JSON.stringify({ [cloudId]: typeId }));
  const response = await call({
    issue: { ...testIssue, id: 10042 } as unknown as typeof epic,
    params,
  });
  expect(response).toHaveProperty("error");
  expect(response).not.toHaveProperty("result");
});

it("exports a same-named type with a different ID even if a legacy pin remains", async () => {
  vi.stubEnv(env, JSON.stringify({ [cloudId]: typeId }));
  const issue = {
    ...testIssue,
    fields: {
      ...testIssue.fields,
      issuetype: { ...testIssue.fields.issuetype, id: "10421" },
    },
  };
  const response = await call({ issue, params });
  expect(response.result).toContain('work_type: "Test"');
});

it.each([
  [
    "a type with the wrong name",
    { issuetype: { ...testIssue.fields.issuetype, name: "test" } },
    -32002,
  ],
  [
    "a nonstandard type",
    { issuetype: { ...testIssue.fields.issuetype, hierarchyLevel: 1 } },
    -32002,
  ],
  [
    "a subtask",
    { issuetype: { ...testIssue.fields.issuetype, subtask: true } },
    -32002,
  ],
  [
    "unknown type hierarchy",
    { issuetype: { ...testIssue.fields.issuetype, hierarchyLevel: 0.5 } },
    -32006,
  ],
  ["a secured Test", { security: { id: "10001" } }, -32005],
  ["unknown issue security", { security: undefined }, -32006],
  ["a team-managed Test", { project: { simplified: true } }, -32006],
  ["an incomplete field read", { description: undefined }, -32004],
] as const)("refuses %s without disclosure", async (_case, fields, code) => {
  vi.stubEnv(env, JSON.stringify({ [cloudId]: typeId }));
  const response = await call({
    issue: { ...testIssue, fields: { ...testIssue.fields, ...fields } },
    params,
  });
  expect(response).toMatchObject({ error: { code } });
  expect(response).not.toHaveProperty("result");
});

it.each([401, 403, 404])(
  "refuses unavailable work identically (%s)",
  async (status) => {
    vi.stubEnv(env, JSON.stringify({ [cloudId]: typeId }));
    expect(await call({ status, params })).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: expect.objectContaining({ code: -32001, message: "Forbidden" }),
    });
  },
);

it("does not extend Exchange eligibility to the Test profile", async () => {
  const response = await call({
    method: "exchange.start",
    params: { ...params, connection: "development-loopback" },
  });
  expect(response).toMatchObject({ error: { code: -32602 } });
  expect(response).not.toHaveProperty("result");
});
