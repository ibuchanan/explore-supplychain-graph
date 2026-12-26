import { err, ok } from "@forge-ahead/errors";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { descriptionText } from "../../src/workdown/workdown-description";

const origin = "https://example.atlassian.net";
const omitted = "[unsupported content omitted]";
const doc = (...content: unknown[]) => ({ type: "doc", version: 1, content });
const node = (type: string, ...content: unknown[]) => ({ type, content });
const text = (value: string, ...marks: unknown[]) => ({
  type: "text",
  text: value,
  marks,
});
const paragraph = (...content: unknown[]) => node("paragraph", ...content);
const render = (...content: unknown[]) =>
  descriptionText(doc(...content), origin);

describe("descriptionText", () => {
  it.each([null, doc(), doc(paragraph()), doc(text(" \r\n "))])(
    "uses the empty-description fallback for %j",
    (value) => {
      expect(descriptionText(value, origin)).toEqual(
        ok("No description provided."),
      );
    },
  );

  it.each([
    ["missing document", undefined],
    ["wrong root type", { ...doc(), type: "paragraph" }],
    ["wrong version", { ...doc(), version: "1" }],
    ["non-array content", { ...doc(), content: {} }],
    ["untyped child", doc(paragraph({ type: 1 }))],
    ["invalid marks", doc({ ...text("x"), marks: {} })],
    ["null mark", doc(text("x", null))],
    [
      "malformed content after valid output",
      doc(text("valid"), { type: "paragraph", content: null }),
    ],
    [
      "malformed table row content",
      doc(node("table", { type: "tableRow", content: null })),
    ],
  ])("rejects %s without returning partial output", (_name, value) => {
    expect(descriptionText(value, origin)).toEqual(err("invalid-description"));
  });

  it("keeps mark order, preserves body breaks, and renders mentions literally", () => {
    expect(
      render(
        paragraph(
          text("x", { type: "strong" }, { type: "em" }),
          { type: "hardBreak" },
          { type: "mention", attrs: { text: "@A&B\r\n*B*" } },
          { type: "mention" },
        ),
      ),
    ).toEqual(ok(`***x***  \n@A&amp;B\n\\*B\\*${omitted}`));
    expect(
      render(node("heading", text("x", { type: "strong" }, { type: "em" }))),
    ).toEqual(ok("***x***"));
  });

  it("applies links and unsupported marks in input order without coercing types", () => {
    const link = { type: "link", attrs: { href: "/guide" } };
    const unknown = { type: ["strong"] };
    const href = `${origin}/guide`;
    expect(render(text("x", unknown, link))).toEqual(
      ok(`[x${omitted}](${href})`),
    );
    expect(render(text("x", link, unknown))).toEqual(
      ok(`[x](${href})${omitted}`),
    );
  });

  it("preserves mark iteration for sparse arrays", () => {
    const marks = new Array(1);
    expect(() => render({ ...text("x"), marks })).toThrow(TypeError);
  });

  it.each(["bulletList", "codeBlock", "table"])(
    "preserves the error for a null structural child in a %s",
    (type) => {
      const children = type === "table" ? [node("tableRow", null)] : [null];
      expect(() => render(node(type, ...children))).toThrow(TypeError);
    },
  );

  it("omits unknown types without consulting their content or prototype properties", () => {
    expect(
      render(
        { type: "toString", content: null },
        { type: "__proto__" },
        text("x", { type: "constructor" }),
        { type: "media" },
        { type: "mediaSingle" },
        { type: "mediaGroup" },
        { type: "rule" },
      ),
    ).toEqual(
      ok(
        [
          omitted,
          omitted,
          `x${omitted}`,
          "[media omitted]",
          "[media omitted]",
          "[media omitted]",
          "---",
        ].join("\n\n"),
      ),
    );
  });

  it.each([
    ["/a(b)", "[guide](https://example.atlassian.net/a%28b%29)"],
    ["mailto:help@example.org", "[guide](mailto:help@example.org)"],
    ["https://user:password@example.com", "guide"],
    ["https://example.org/a b", "guide"],
    ["https://example.org/a\u0001b", "guide"],
    ["https://[", "guide"],
    ["", "guide"],
    [123, "guide"],
  ])("renders the link destination %j", (href, expected) => {
    expect(render(text("guide", { type: "link", attrs: { href } }))).toEqual(
      ok(expected),
    );
  });

  it("preserves list numbering, indentation, nesting, and unsupported items", () => {
    const list = node(
      "orderedList",
      node(
        "listItem",
        paragraph(text("first\r\ncontinued")),
        node("bulletList", node("listItem", paragraph(text("nested")))),
      ),
      paragraph(text("not a list item")),
    );
    expect(render({ ...list, attrs: { order: 0 } })).toEqual(
      ok(`0. first\n   continued\n   \n   - nested\n1. ${omitted}`),
    );
    expect(render({ ...list, attrs: { order: "2" } })).toEqual(ok(omitted));
    expect(
      render({
        ...node("bulletList", node("listItem", paragraph(text("bullet")))),
        attrs: { order: "ignored" },
      }),
    ).toEqual(ok("- bullet"));
  });

  it("preserves quote indentation", () => {
    expect(
      render(
        node("blockquote", paragraph(text("a\r\nb")), paragraph(text("c"))),
      ),
    ).toEqual(ok("> a\n> b\n> \n> c"));
  });

  const normalized = (value: string) => value.replace(/\r\n?/g, "\n");
  const longestBacktickRun = (value: string) =>
    Math.max(0, ...[...value.matchAll(/`+/g)].map(([run]) => run.length));

  it("renders a code block with a safe backtick fence", () => {
    expect(
      render({
        ...node("codeBlock", text("````\r\nend\r\n")),
        attrs: { language: "c++" },
      }),
    ).toEqual(ok("`````c++\n````\nend\n`````"));
  });

  it("renders code block text losslessly after newline normalization", () => {
    const textWithMixedNewlinesAndBackticks = fc
      .array(
        fc.oneof(
          fc.string({ maxLength: 8 }),
          fc.constantFrom("\n", "\r", "\r\n"),
          fc.integer({ min: 1, max: 12 }).map((length) => "`".repeat(length)),
        ),
        { maxLength: 20 },
      )
      .map((parts) => parts.join(""));

    fc.assert(
      fc.property(textWithMixedNewlinesAndBackticks, (source) => {
        const rendered = render(node("codeBlock", text(source)));
        if (!("value" in rendered)) throw new Error("Code block was rejected");
        const output = rendered.value;
        const [opening = ""] = output.split("\n", 1);
        expect(opening).toMatch(/^`{3,}$/);
        expect(output.endsWith(opening)).toBe(true);
        expect(opening.length).toBeGreaterThan(
          longestBacktickRun(normalized(source)),
        );

        const body = output.slice(opening.length + 1, -opening.length);
        const normalizedSource = normalized(source);
        expect(body).toBe(
          normalizedSource.endsWith("\n")
            ? normalizedSource
            : `${normalizedSource}\n`,
        );
      }),
    );
  });

  it.each([
    ["empty", node("codeBlock"), ok("```\n\n```")],
    [
      "invalid language",
      { ...node("codeBlock", text("x")), attrs: { language: "two words" } },
      ok("```\nx\n```"),
    ],
    [
      "non-text child",
      node("codeBlock", paragraph(text("not code"))),
      ok(omitted),
    ],
  ])("renders the %s code block branch", (_name, block, expected) => {
    expect(render(block)).toEqual(expected);
  });

  const row = (...cells: unknown[]) => node("tableRow", ...cells);
  const header = (label: string) => node("tableHeader", paragraph(text(label)));
  const cell = (...blocks: unknown[]) => node("tableCell", ...blocks);

  it("distinguishes real and synthetic table headers and preserves cell layout", () => {
    const contents = cell(
      node("heading", text("a\r\nb", { type: "strong" })),
      node("rule"),
    );
    expect(render(node("table", row(header("A")), row(contents)))).toEqual(
      ok(`| A |\n| --- |\n| **a b** ${omitted} |`),
    );
    expect(
      render(node("table", row(header("A"), cell(paragraph(text("B")))))),
    ).toEqual(ok("|  |  |\n| --- | --- |\n| A | B |"));
  });

  it.each([
    ["empty", node("table")],
    ["ragged", node("table", row(header("A")), row(cell(), cell()))],
    ["wrong row type", node("table", node("paragraph", cell()))],
    ["wrong cell type", node("table", row(paragraph()))],
    ["colspan", node("table", row({ ...cell(), attrs: { colspan: 2 } }))],
    ["rowspan", node("table", row({ ...cell(), attrs: { rowspan: 2 } }))],
  ])("omits an unsupported %s table", (_name, table) => {
    expect(render(table)).toEqual(ok(omitted));
  });
});
