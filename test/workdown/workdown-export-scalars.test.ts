import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { call, epic } from "./workdown-export-harness";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const inlineText = fc
  .string({
    unit: fc.constantFrom(
      ...'abc XYZ09\\`*_{}[]<>()#+!|~>-"\t',
      "é",
      "中",
      "🙂",
    ),
    maxLength: 40,
  })
  .filter((text) => text.trim().length > 0);

describe("workdown.export", () => {
  describe("scalar field validation", () => {
    const blank = fc
      .array(fc.constantFrom(" ", "\t", "\r", "\n"), { maxLength: 12 })
      .map((spaces) => spaces.join(""));
    const wrongNameType = fc.oneof(
      fc.integer(),
      fc.boolean(),
      fc.constant(null),
    );
    const day = fc
      .tuple(
        fc.integer({ min: 2000, max: 2030 }),
        fc.integer({ min: 1, max: 28 }),
      )
      .map(([year, date]) => `${year}-02-${String(date).padStart(2, "0")}`);

    async function expectUnreadableScalar(field: string, value: unknown) {
      const downstream = vi.fn(() =>
        Response.json({ startAt: 0, total: 0, isLast: true, values: [] }),
      );
      const response = await call({
        issue: { ...epic, fields: { ...epic.fields, [field]: value } },
        route: (url) =>
          url.pathname.endsWith("/field/search") ? downstream() : undefined,
      });
      expect(response).toEqual({
        jsonrpc: "2.0",
        id: 1,
        error: expect.objectContaining({
          code: -32004,
          message: "Field unreadable",
        }),
      });
      expect(downstream).not.toHaveBeenCalled();
    }

    it.each([
      "status",
      "resolution",
      "priority",
      "labels",
      "created",
      "duedate",
    ])(
      "rejects an omitted %s, rather than treating it as unset",
      async (field) => expectUnreadableScalar(field, undefined),
    );

    it.each(["status", "resolution", "priority"])(
      "rejects %s supplied as a string or with a non-string name",
      async (field) => {
        await fc.assert(
          fc.asyncProperty(inlineText, wrongNameType, async (text, name) => {
            await expectUnreadableScalar(field, text);
            await expectUnreadableScalar(field, { name });
          }),
        );
      },
    );

    it("rejects malformed or blank status category keys and labels", async () => {
      await fc.assert(
        fc.asyncProperty(
          blank,
          wrongNameType,
          inlineText,
          async (empty, malformed, label) => {
            await expectUnreadableScalar("status", {
              name: "Doing",
              statusCategory: { key: empty },
            });
            await expectUnreadableScalar("status", {
              name: "Doing",
              statusCategory: { key: malformed },
            });
            await expectUnreadableScalar("labels", label);
            await expectUnreadableScalar("labels", [label, empty]);
          },
        ),
      );
    });

    it("omits explicitly unset scalars without changing the document bytes", async () => {
      const baseline = await call();
      expect(baseline.result).toBeTypeOf("string");
      await fc.assert(
        fc.asyncProperty(
          blank,
          fc.boolean(),
          fc.boolean(),
          async (empty, clearLabels, clearDates) => {
            const response = await call({
              issue: {
                ...epic,
                fields: {
                  ...epic.fields,
                  status: { name: empty },
                  resolution: { name: empty },
                  priority: { name: empty },
                  labels: clearLabels ? null : [],
                  created: clearDates ? "" : null,
                  duedate: clearDates ? null : "",
                },
              } as typeof epic,
            });
            expect(response).toEqual(baseline);
          },
        ),
      );
    });

    it("requires a timestamp for created and a calendar day for duedate", async () => {
      await fc.assert(
        fc.asyncProperty(day, async (date) => {
          await expectUnreadableScalar("created", date);
          await expectUnreadableScalar("duedate", `${date}T00:00:00.000Z`);
        }),
      );
    });

    it.each([
      ["created", 0],
      ["created", " "],
      ["created", "2026-11-15T10:30:00Z"],
      ["duedate", false],
      ["duedate", "not-a-date"],
      ["duedate", "11/15/2026"],
      ["duedate", "2025-02-29"],
    ] as const)("rejects invalid %s value %j", expectUnreadableScalar);

    it("emits a real leap day as both a timestamp and a date-only value", async () => {
      const response = await call({
        issue: {
          ...epic,
          fields: {
            ...epic.fields,
            created: "2024-02-29T23:30:00.000-01:00",
            duedate: "2024-02-29",
          },
        },
      });
      expect(response.error).toBeUndefined();
      const metadata = parse(response.result.split("---\n")[1]);
      expect(metadata.created_at).toBe("2024-03-01T00:30:00.000Z");
      expect(metadata.due_date).toBe("2024-02-29");
    });
  });
  it("resolves Start date on later catalog pages by stable identity, not name or numeric ID", async () => {
    const id = "customfield_20017";
    const response = await call({
      issue: { ...epic, fields: { ...epic.fields, [id]: "2026-11-20" } },
      catalog: [
        {
          id: "customfield_999",
          name: "Start date",
          stableId: "sfid:unrelated",
          schema: { type: "date" },
        },
        {
          id,
          name: "Localized planned start",
          stableId: "sfid:jira-software:start-date",
          schema: {
            type: "date",
            custom:
              "com.atlassian.jira.plugin.system.customfieldtypes:datepicker",
          },
        },
      ],
    });
    expect(response.result).toContain('start_date: "2026-11-20"\n');
    expect(response.result).not.toContain(id);
  });
  it("emits only the scalar disclosure allowlist with canonical values", async () => {
    const response = await call({
      issue: {
        ...epic,
        fields: {
          ...epic.fields,
          status: {
            name: "Building",
            statusCategory: { key: "indeterminate", name: "In progress" },
          },
          resolution: { name: "Fixed" },
          priority: { name: "High" },
          labels: ["zebra", "alpha", "alpha"],
          created: "2026-11-01T12:00:00.000+0100",
          duedate: "2026-12-01",
          assignee: { displayName: "PRIVATE-PERSON" },
          comments: ["PRIVATE-COMMENT"],
          customfield_666: "PRIVATE-CUSTOM",
        },
      },
    });
    expect(response.result).toContain(
      'work_status:\n  name: "Building"\n  category: "in_progress"\nresolution: "Fixed"\npriority: "High"\ntags:\n  - "alpha"\n  - "zebra"\ncreated_at: "2026-11-01T11:00:00.000Z"\n',
    );
    expect(response.result).toContain('due_date: "2026-12-01"\n');
    expect(response.result).not.toContain("PRIVATE");
  });
  it("includes the current issue key in the disclosed metadata", async () => {
    expect((await call()).result).toContain('key: "DEMO-42"\n');
  });
  it.each(["2026-02-30T10:30:00.000Z", "not-a-date"])(
    "rejects invalid source timestamp %s",
    async (updated) => {
      expect(
        (
          await call({
            issue: { ...epic, fields: { ...epic.fields, updated } },
          })
        ).error.code,
      ).toBe(-32603);
    },
  );
  it("normalizes Jira timestamp offsets to UTC", async () => {
    const response = await call({
      issue: {
        ...epic,
        fields: { ...epic.fields, updated: "2026-11-15T11:30:00.000+0100" },
      },
    });
    expect(response.result).toContain('updated_at: "2026-11-15T10:30:00.000Z"');
  });
  it.each([
    ["native ID", inlineText.map((text) => ({ ...epic, id: `x${text}` }))],
    [
      "issue key",
      fc
        .array(fc.constantFrom(" ", "\t", "\n", "\r"), { maxLength: 12 })
        .map((spaces) => ({ ...epic, key: spaces.join("") })),
    ],
    [
      "summary",
      fc
        .tuple(inlineText, fc.constantFrom("\n", "\r", "\r\n"), inlineText)
        .map((lines) => ({
          ...epic,
          fields: { ...epic.fields, summary: lines.join("") },
        })),
    ],
    [
      "source timestamp",
      fc.integer({ min: 1, max: 28 }).map((day) => ({
        ...epic,
        fields: {
          ...epic.fields,
          updated: `2026-11-${String(day).padStart(2, "0")}T10:30:00Z`,
        },
      })),
    ],
  ] as const)(
    "rejects malformed %s before searching for children",
    async (_field, issue) => {
      await fc.assert(
        fc.asyncProperty(issue, async (value) => {
          const childSearch = vi.fn(() =>
            Response.json({ isLast: true, issues: [] }),
          );
          const response = await call({
            issue: value,
            route: (url) =>
              url.pathname.endsWith("/search/jql") ? childSearch() : undefined,
          });
          expect(response).toEqual({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32603, message: "Internal error" },
          });
          expect(childSearch).not.toHaveBeenCalled();
        }),
      );
    },
  );

  it.each([-1, 1])(
    "exports identical bytes for equivalent timestamps crossing midnight (offset sign %s)",
    async (sign) => {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 2000, max: 2030 }),
          fc.integer({ min: 0, max: 11 }),
          fc.integer({ min: 0, max: 999 }),
          fc.integer({ min: 60, max: 840 }),
          fc.boolean(),
          async (year, month, milliseconds, offset, colon) => {
            const instant = Date.UTC(
              year,
              month,
              1,
              sign < 0 ? 0 : 23,
              0,
              0,
              milliseconds,
            );
            const utc = new Date(instant).toISOString();
            const local = new Date(
              instant + sign * offset * 60_000,
            ).toISOString();
            const hours = String(Math.floor(offset / 60)).padStart(2, "0");
            const minutes = String(offset % 60).padStart(2, "0");
            const updated = `${local.slice(0, -1)}${sign < 0 ? "-" : "+"}${hours}${colon ? ":" : ""}${minutes}`;
            const baseline = await call({
              issue: {
                ...epic,
                fields: { ...epic.fields, updated: utc },
              },
            });
            const shifted = await call({
              issue: {
                ...epic,
                fields: { ...epic.fields, updated },
              },
            });
            expect(shifted.error).toBeUndefined();
            expect(shifted.result).toBe(baseline.result);
            const metadata = parse(shifted.result.split("---\n")[1]);
            expect(metadata.updated_at).toBe(utc);
            expect(metadata.sources[0].last_modified).toBe(utc);
          },
        ),
      );
    },
  );

  it.each([
    [
      "non-OK response",
      () => new Response("private upstream body", { status: 503 }),
      { code: -32004, message: "Field unreadable" },
    ],
    [
      "malformed JSON",
      () => new Response("private invalid JSON"),
      { code: -32004, message: "Field unreadable" },
    ],
    [
      "missing URL",
      () => Response.json({}),
      { code: -32603, message: "Internal error" },
    ],
    [
      "invalid URL",
      () => Response.json({ baseUrl: "private invalid URL" }),
      { code: -32603, message: "Internal error" },
    ],
    [
      "non-HTTPS URL",
      () => Response.json({ baseUrl: "http://source.example.com" }),
      { code: -32603, message: "Internal error" },
    ],
  ] as const)(
    "returns no document when site metadata contains a %s",
    async (_label, serverInfo, error) => {
      const childSearch = vi.fn(() =>
        Response.json({ isLast: true, issues: [] }),
      );
      const response = await call({
        route: (url) => {
          if (url.pathname.endsWith("/serverInfo")) return serverInfo();
          if (url.pathname.endsWith("/search/jql")) return childSearch();
          return undefined;
        },
      });
      expect(response).toEqual({
        jsonrpc: "2.0",
        id: 1,
        error: expect.objectContaining(error),
      });
      expect(childSearch).not.toHaveBeenCalled();
    },
  );
});
