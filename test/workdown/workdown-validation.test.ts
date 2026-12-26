import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { validateFrontmatter } from "../../src/generated/frontmatter.js";
import { validateWorkdown } from "../../src/workdown/workdown-validation";

const source = {
  id: "1000",
  title: "Parent issue",
  resource: "https://example.atlassian.net/browse/TEST-1",
};
const child = {
  source_id: "1001",
  title: "Child issue",
  resource: "https://example.atlassian.net/browse/TEST-2",
  work_type: "Story",
};
const withChild = {
  children: [child],
  sources: [
    source,
    { id: child.source_id, title: child.title, resource: child.resource },
  ],
};
const childrenTable = [
  "## Children",
  "",
  "| Work item | Type | Status | Resolution |",
  "| --- | --- | --- | --- |",
  "| [Child issue](https://example.atlassian.net/browse/TEST-2) | Story | — | — |",
].join("\n");

function document({
  metadata = {},
  description = "Description text.",
  trailing = "",
}: {
  metadata?: Record<string, unknown>;
  description?: string;
  trailing?: string;
} = {}): string {
  const frontmatter = stringify(
    {
      format: "workdown",
      format_version: 1,
      type: "WorkItem",
      source_id: source.id,
      title: source.title,
      resource: source.resource,
      work_type: "Task",
      generated: { by: "workdown/1" },
      sources: [source],
      ...metadata,
    },
    { defaultStringType: "QUOTE_DOUBLE", defaultKeyType: "PLAIN" },
  );
  return `---\n${frontmatter}---\n\n# ${source.title}\n\n## Description\n\n${description}\n${trailing}`;
}

it("validates parsed frontmatter and guarantees a primary source", () => {
  const data: unknown = parse(document().split("---\n")[1] ?? "");
  if (!validateFrontmatter(data)) throw Error("Expected valid frontmatter");
  const primaryId: string = data.sources[0].id;
  expect(primaryId).toBe(source.id);
  expect(validateFrontmatter({ ...data, sources: [] })).toBe(false);
});

describe("validateWorkdown", () => {
  it.each([
    ["CRLF line endings", (text: string) => text.replace(/\n/g, "\r\n")],
    ["missing final newline", (text: string) => text.trimEnd()],
    ["extra final newline", (text: string) => `${text}\n`],
    [
      "unsupported format version",
      (text: string) => text.replace("format_version: 1", "format_version: 2"),
    ],
    [
      "null title",
      (text: string) => text.replace('title: "Parent issue"', "title: null"),
    ],
    [
      "missing work type",
      (text: string) => text.replace('work_type: "Task"\n', ""),
    ],
    [
      "null priority",
      (text: string) =>
        text.replace("generated:", "priority: null\ngenerated:"),
    ],
    [
      "YAML alias",
      (text: string) => text.replace('type: "WorkItem"', "type: *missing"),
    ],
    [
      "extra YAML document",
      (text: string) => text.replace("generated:", "---\n---\ngenerated:"),
    ],
    [
      "missing closing delimiter",
      (text: string) => text.replace("\n---\n", "\n"),
    ],
    [
      "body title mismatch",
      (text: string) => text.replace("# Parent issue", "# Other issue"),
    ],
    [
      "unquoted YAML value",
      (text: string) =>
        text.replace('title: "Parent issue"', "title: Parent issue"),
    ],
    [
      "YAML anchor",
      (text: string) =>
        text.replace('title: "Parent issue"', 'title: &title "Parent issue"'),
    ],
    [
      "explicit YAML tag",
      (text: string) =>
        text.replace('title: "Parent issue"', 'title: !!str "Parent issue"'),
    ],
    [
      "duplicate YAML key",
      (text: string) =>
        text.replace(
          'title: "Parent issue"',
          'title: "Parent issue"\ntitle: "Parent issue"',
        ),
    ],
  ] as const)("rejects %s", (_label, change) => {
    expect(validateWorkdown(change(document()))).toBe(false);
  });

  it("accepts single-quoted values and requires unique, sorted tags", () => {
    const valid = document({ metadata: { tags: ["alpha", "beta"] } });
    expect(
      validateWorkdown(
        valid.replace('title: "Parent issue"', "title: 'Parent issue'"),
      ),
    ).toBe(true);
    expect(
      validateWorkdown(document({ metadata: { tags: ["beta", "alpha"] } })),
    ).toBe(false);
    expect(
      validateWorkdown(document({ metadata: { tags: ["alpha", "alpha"] } })),
    ).toBe(false);
  });
  it("ignores a Children heading inside a generated fence but recognizes one after it", () => {
    const indent = fc.integer({ min: 0, max: 3 });
    fc.assert(
      fc.property(
        fc.constantFrom("`", "~"),
        fc.integer({ min: 3, max: 12 }),
        fc.integer({ min: 0, max: 5 }),
        indent,
        indent,
        (character, length, extra, openingIndent, closingIndent) => {
          const opening = `${" ".repeat(openingIndent)}${character.repeat(length)}markdown`;
          const closing = `${" ".repeat(closingIndent)}${character.repeat(length + extra)} \t`;
          const description = `${opening}\n## Children\t\n${closing}\nExample ends here.`;
          const trailing = `\n${childrenTable}\n`;
          expect(validateWorkdown(document({ description }))).toBe(true);
          expect(validateWorkdown(document({ description, trailing }))).toBe(
            false,
          );
          expect(
            validateWorkdown(
              document({ metadata: withChild, description, trailing }),
            ),
          ).toBe(true);
        },
      ),
    );
  });

  it.each([
    ["different fence character", "~~~~"],
    ["shorter closing run", "```"],
    ["trailing text on the closing marker", "````markdown"],
    ["four spaces of indentation", "    ````"],
    ["no closing marker", "still in the example"],
  ])("does not close a fence with %s", (_label, candidate) => {
    const description = `\`\`\`\`markdown\n${candidate}\n## Children\nExample text.`;
    expect(validateWorkdown(document({ description }))).toBe(true);
    expect(
      validateWorkdown(
        document({
          metadata: withChild,
          description,
          trailing: `\n${childrenTable}\n`,
        }),
      ),
    ).toBe(false);
  });

  it.each(["## Children ", "## Children\t"])(
    "recognizes a heading with trailing whitespace: %j",
    (heading) => {
      expect(
        validateWorkdown(
          document({ description: `Example text.\n\n${heading}` }),
        ),
      ).toBe(false);
    },
  );

  it("does not open a fence with four spaces of indentation", () => {
    expect(
      validateWorkdown(document({ description: "    ~~~\n## Children" })),
    ).toBe(false);
  });

  it("accepts canonical dates and rejects alternate spellings of the same dates", () => {
    fc.assert(
      fc.property(
        fc.date({
          min: new Date("2000-01-01"),
          max: new Date("2099-12-31"),
          noInvalidDate: true,
        }),
        (date) => {
          const timestamp = date.toISOString();
          const day = timestamp.slice(0, 10);
          const metadata = {
            created_at: timestamp,
            updated_at: timestamp,
            start_date: day,
            due_date: day,
            sources: [{ ...source, last_modified: timestamp }],
          };
          expect(validateWorkdown(document({ metadata }))).toBe(true);
          expect(
            validateWorkdown(
              document({
                metadata: { ...metadata, start_date: `${day}T00:00:00.000Z` },
              }),
            ),
          ).toBe(false);
          expect(
            validateWorkdown(
              document({
                metadata: {
                  ...metadata,
                  created_at: timestamp.replace(/Z$/, "+00:00"),
                },
              }),
            ),
          ).toBe(false);
        },
      ),
    );
  });

  it.each([
    ["start_date", "2025-02-29"],
    ["due_date", "2024-04-31"],
    ["updated_at", "2026-02-30T10:30:00.000Z"],
    ["created_at", "2025-02-29T12:00:00.000Z"],
    ["created_at", "2024-02-29T24:00:00.000Z"],
  ])(
    "rejects %s with a shape-valid but noncanonical value %s",
    (field, value) => {
      expect(validateWorkdown(document({ metadata: { [field]: value } }))).toBe(
        false,
      );
    },
  );

  it("accepts leap day and requires the primary source timestamp to match updated_at", () => {
    const timestamp = "2024-02-29T12:00:00.000Z";
    const updated = { start_date: "2024-02-29", updated_at: timestamp };
    const withSourceTimestamp = (last_modified: string) => ({
      ...updated,
      sources: [{ ...source, last_modified }],
    });
    expect(
      validateWorkdown(document({ metadata: withSourceTimestamp(timestamp) })),
    ).toBe(true);
    expect(validateWorkdown(document({ metadata: updated }))).toBe(false);
    expect(
      validateWorkdown(
        document({ metadata: withSourceTimestamp("2024-02-29T12:00:00.001Z") }),
      ),
    ).toBe(false);
    expect(
      validateWorkdown(
        document({
          metadata: { sources: [{ ...source, last_modified: timestamp }] },
        }),
      ),
    ).toBe(false);
  });
});
