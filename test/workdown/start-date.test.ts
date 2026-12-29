import * as fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { resolveStartDate } from "../../src/workdown/start-date";

const startField = {
  id: "customfield_20017",
  stableId: "sfid:jira-software:start-date",
  schema: {
    type: "date",
    custom: "com.atlassian.jira.plugin.system.customfieldtypes:datepicker",
  },
};

async function expectUnreadablePages(...pages: unknown[]) {
  const authorization = vi.fn<(path: string) => Promise<Response>>();
  for (const page of pages)
    authorization.mockResolvedValueOnce(Response.json(page));
  authorization.mockRejectedValue(new Error("Unexpected Jira request"));

  const cloudId = "00000000-0000-4000-8000-000000000001";
  const resolution = await resolveStartDate(
    {
      installation: {
        cloudId,
        apiBase: `https://api.atlassian.com/ex/jira/${cloudId}`,
      },
      principal: { accountId: "reader", authorization },
      callPath: "web",
    },
    "10000",
  );

  const requests = authorization.mock.calls.map(([path]) => {
    const url = new URL(path, "https://jira.example/");
    return {
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
    };
  });
  expect(requests).toEqual(
    pages.map((_, offset) => ({
      path: "/field/search",
      query: { expand: "stableId", startAt: String(offset), maxResults: "100" },
    })),
  );
  expect(resolution).toEqual({ error: "field-unreadable" });
}

describe("Start date catalog pagination", () => {
  it.each([
    [
      "a terminal page short of the total",
      { startAt: 0, total: 2, isLast: true, values: [startField] },
    ],
    [
      "an unexpected offset",
      { startAt: 1, total: 0, isLast: true, values: [] },
    ],
    [
      "a non-final page with no progress",
      { startAt: 0, total: 2, isLast: false, values: [] },
    ],
  ] as const)("rejects %s", async (_label, page) => {
    await expectUnreadablePages(page);
  });

  const first = { startAt: 0, total: 2, isLast: false, values: [startField] };
  it.each([
    ["a changed total", { total: 3, values: [{ id: "summary" }] }],
    ["a duplicate ID", { values: [{ ...startField, stableId: "sfid:other" }] }],
    [
      "more rows than declared",
      { values: [{ id: "summary" }, { id: "status" }] },
    ],
    ["a non-final page at the total", { isLast: false }],
  ] as const)("rejects %s after a valid first page", async (_label, change) => {
    await expectUnreadablePages(first, {
      startAt: 1,
      total: 2,
      isLast: true,
      values: [{ id: "summary" }],
      ...change,
    });
  });

  it.each([
    ["fractional total", { total: 0.5 }],
    ["negative total", { total: -1 }],
    ["non-array rows", { values: {} }],
    ["non-boolean terminal marker", { isLast: "true" }],
    ["null row", { values: [null] }],
    ["non-string field ID", { values: [{ id: 1 }] }],
    ["custom field without schema", { values: [{ id: "customfield_1" }] }],
    [
      "system field with invalid schema",
      { values: [{ id: "summary", schema: {} }] },
    ],
  ] as const)("rejects a page with %s", async (_label, change) => {
    await expectUnreadablePages({ ...first, ...change });
  });

  it("rejects duplicate IDs within a page regardless of their position", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.nat(), { minLength: 1, maxLength: 8 }),
        fc.nat(),
        async (ids, index) => {
          const fields = ids.map((id) => ({ id: `system_${id}` }));
          fields.splice(
            index % (fields.length + 1),
            0,
            fields.slice(index % fields.length)[0] as (typeof fields)[number],
          );
          await expectUnreadablePages({
            startAt: 0,
            total: fields.length,
            isLast: true,
            values: fields,
          });
        },
      ),
    );
  });
});
