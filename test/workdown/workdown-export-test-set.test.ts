import { afterEach, expect, it, vi } from "vitest";
import { call, cloudId, epic } from "./workdown-export-harness";

const env = "WORKDOWN_XRAY_TEST_SET_TYPE_IDS";
const typeId = "10430";
const params = { profile: "jira-test-set", issue: "10042" };
const testSet = {
  ...epic,
  fields: {
    ...epic.fields,
    summary: "Checkout coverage",
    issuetype: {
      id: typeId,
      name: "Test Set",
      hierarchyLevel: 0,
      subtask: false,
    },
    description: {
      type: "doc",
      version: 1,
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "Group checkout checks." }],
        },
      ],
    },
    status: { name: "Open", statusCategory: { key: "new" } },
    priority: { name: "High" },
    assignee: { displayName: "Excluded person" },
    attachment: [{ filename: "excluded-file" }],
    customfield_15000: ["EXCLUDED-123"],
  },
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("exports only the approved Test Set fields without reading member Tests", async () => {
  vi.stubEnv(env, JSON.stringify({ [cloudId]: typeId }));
  const reads: string[] = [];
  const response = await call({
    issue: testSet,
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
title: "Checkout coverage"
resource: "https://source.example.com/browse/DEMO-42"
work_type: "Test Set"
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
    title: "Checkout coverage"
    last_modified: "2026-11-15T10:30:00.000Z"
---

# Checkout coverage

## Description

Group checkout checks.
`);
  expect(reads.sort()).toEqual(["issue/10042", "serverInfo"]);
});

it.each([
  ["only the Xray Test pin", undefined],
  ["malformed Test Set configuration", "{"],
  [
    "a Test Set pin for another site",
    '{"00000000-0000-4000-8000-000000000002":"10430"}',
  ],
])("fails closed with %s", async (_case, config) => {
  vi.stubEnv(
    "WORKDOWN_XRAY_TEST_TYPE_IDS",
    JSON.stringify({ [cloudId]: typeId }),
  );
  vi.stubEnv(env, config);
  expect(await call({ issue: testSet, params })).toEqual({
    jsonrpc: "2.0",
    id: 1,
    error: { code: -32006, message: "Eligibility undetermined" },
  });
});

it.each([
  [
    "a same-named type with a different ID",
    { issuetype: { ...testSet.fields.issuetype, id: "10431" } },
    -32002,
  ],
  [
    "a subtask",
    { issuetype: { ...testSet.fields.issuetype, subtask: true } },
    -32002,
  ],
  ["a secured Test Set", { security: { id: "10001" } }, -32005],
  ["unknown issue security", { security: undefined }, -32006],
  ["a team-managed Test Set", { project: { simplified: true } }, -32006],
  ["an incomplete field read", { description: undefined }, -32004],
] as const)("refuses %s without disclosure", async (_case, fields, code) => {
  vi.stubEnv(env, JSON.stringify({ [cloudId]: typeId }));
  const response = await call({
    issue: { ...testSet, fields: { ...testSet.fields, ...fields } },
    params,
  });
  expect(response).toMatchObject({ error: { code } });
  expect(response).not.toHaveProperty("result");
});

it.each([403, 404])(
  "refuses unavailable work identically (%s)",
  async (status) => {
    vi.stubEnv(env, JSON.stringify({ [cloudId]: typeId }));
    expect(await call({ status, params })).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32001, message: "Forbidden" },
    });
  },
);

it("does not extend Exchange eligibility to the Test Set profile", async () => {
  const response = await call({
    method: "exchange.start",
    params: { ...params, connection: "development-loopback" },
  });
  expect(response).toMatchObject({ error: { code: -32602 } });
  expect(response).not.toHaveProperty("result");
});
