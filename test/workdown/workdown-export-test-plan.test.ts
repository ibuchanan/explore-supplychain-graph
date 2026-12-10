import { afterEach, expect, it, vi } from "vitest";
import { call, cloudId, epic } from "./workdown-export-harness";

const env = "WORKDOWN_XRAY_TEST_PLAN_TYPE_IDS";
const typeId = "10440";
const pin = JSON.stringify({ [cloudId]: typeId });
const params = { profile: "jira-test-plan", issue: "10042" };
const testPlan = {
  ...epic,
  fields: {
    ...epic.fields,
    summary: "Checkout release coverage",
    issuetype: {
      id: typeId,
      name: "Test Plan",
      hierarchyLevel: 0,
      subtask: false,
    },
    description: {
      type: "doc",
      version: 1,
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "Verify checkout before release." }],
        },
      ],
    },
    status: { name: "Open", statusCategory: { key: "new" } },
    priority: { name: "High" },
    assignee: { displayName: "Excluded person" },
    duedate: "2027-01-15",
    subtasks: [{ key: "DEMO-50" }],
    customfield_15000: ["DEMO-51"],
    customfield_15001: ["DEMO-52"],
  },
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("exports only the approved Test Plan fields without traversing related work", async () => {
  vi.stubEnv(env, pin);
  const reads: string[] = [];
  const response = await call({
    issue: testPlan,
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
      }
    },
  });
  expect(response.result, JSON.stringify(response.error)).toBe(`---
format: "workdown"
format_version: 1
type: "WorkItem"
source_id: "ari:cloud:jira:00000000-0000-4000-8000-000000000001:issue/10042"
title: "Checkout release coverage"
resource: "https://source.example.com/browse/DEMO-42"
work_type: "Test Plan"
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
    title: "Checkout release coverage"
    last_modified: "2026-11-15T10:30:00.000Z"
---

# Checkout release coverage

## Description

Verify checkout before release.
`);
  expect(reads.sort()).toEqual(["issue/10042", "serverInfo"]);
});

it.each([
  ["only the existing Xray profile pins", undefined],
  ["malformed Test Plan configuration", "{"],
  ["a Test Plan pin for another site", '{"other-site":"10440"}'],
])("fails closed with %s", async (_scenario, config) => {
  vi.stubEnv("WORKDOWN_XRAY_TEST_TYPE_IDS", pin);
  vi.stubEnv("WORKDOWN_XRAY_TEST_SET_TYPE_IDS", pin);
  vi.stubEnv(env, config);
  expect(await call({ issue: testPlan, params })).toEqual({
    jsonrpc: "2.0",
    id: 1,
    error: { code: -32006, message: "Eligibility undetermined" },
  });
});

it.each([
  [
    "a same-named type with a different ID",
    { issuetype: { ...testPlan.fields.issuetype, id: "10441" } },
    -32002,
  ],
  [
    "a subtask",
    { issuetype: { ...testPlan.fields.issuetype, subtask: true } },
    -32002,
  ],
  ["a secured Test Plan", { security: { id: "10001" } }, -32005],
  ["unknown issue security", { security: undefined }, -32006],
  ["a team-managed Test Plan", { project: { simplified: true } }, -32006],
  ["an incomplete field read", { description: undefined }, -32004],
] as const)(
  "refuses %s without disclosure",
  async (_scenario, fields, code) => {
    vi.stubEnv(env, pin);
    const response = await call({
      issue: { ...testPlan, fields: { ...testPlan.fields, ...fields } },
      params,
    });
    expect(response).toMatchObject({ error: { code } });
    expect(response).not.toHaveProperty("result");
  },
);

it.each([403, 404])(
  "refuses unavailable work identically (%s)",
  async (status) => {
    vi.stubEnv(env, pin);
    expect(await call({ status, params })).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32001, message: "Forbidden" },
    });
  },
);

it("does not extend Exchange eligibility to the Test Plan profile", async () => {
  const response = await call({
    method: "exchange.start",
    params: { ...params, connection: "development-loopback" },
  });
  expect(response).toMatchObject({ error: { code: -32602 } });
  expect(response).not.toHaveProperty("result");
});
