import { err, ok, type Result } from "@forge-ahead/errors";
import { escapeMarkdown } from "./workdown-children";

type Node = {
  type: string;
  version?: number;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  content?: Node[];
};
type Mark = NonNullable<Node["marks"]>[number];
type RenderMode = { heading: boolean; cell: boolean };
type NodeRenderer = (node: Node, mode: RenderMode) => string;
type MarkRenderer = (
  text: string,
  mark: Mark,
  heading: boolean,
  origin: string,
) => string;
const bodyMode: RenderMode = { heading: false, cell: false };
const cellMode: RenderMode = { heading: false, cell: true };
const omitted = "[unsupported content omitted]";
const normalize = (text: string) => text.replace(/\r\n?/g, "\n");
const literal = (text: string) => escapeMarkdown(normalize(text));

function destination(value: unknown, origin: string): string | undefined {
  if (
    typeof value !== "string" ||
    !value ||
    /\s/.test(value) ||
    [...value].some(
      (character) =>
        character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    )
  )
    return;
  try {
    const url = new URL(value, origin);
    if (
      !["https:", "http:", "mailto:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return;
    return url.href.replace(
      /[()<>`\\|]/g,
      (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
    );
  } catch {
    return;
  }
}

const media = "[media omitted]";
const omit = () => omitted;
const singleLine = (text: string) => text.replace(/\n/g, " ");
const inMode = (text: string, { heading, cell }: RenderMode) =>
  heading || cell ? singleLine(text) : text;
const backtickFence = (text: string, minimum: number) =>
  "`".repeat(
    Math.max(
      minimum - 1,
      ...[...text.matchAll(/`+/g)].map(([run]) => run.length),
    ) + 1,
  );

function codeSpan(text: string): string {
  const fence = backtickFence(text, 1);
  const pad =
    /^`|`$/.test(text) || (/^ .* $/s.test(text) && !!text.trim()) ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

const validMarks = (marks: Node["marks"]) =>
  marks === undefined ||
  (Array.isArray(marks) && !marks.some((mark) => mark == null));

const markRenderers = new Map<string, MarkRenderer>([
  ["code", (text) => text], // Code spans are formed before applying marks.
  ["strong", (text, _mark, heading) => (heading ? text : `**${text}**`)],
  ["em", (text) => `*${text}*`],
  [
    "link",
    (text, mark, _heading, origin) => {
      const href = destination(mark.attrs?.["href"], origin);
      return href && text.trim() ? `[${text}](${href})` : text;
    },
  ],
]);
const unsupportedMark: MarkRenderer = (text) => text + omitted;

export function descriptionText(
  value: unknown,
  origin: string,
): Result<string, "invalid-description"> {
  if (value === null) return ok("No description provided.");
  const doc = value as Node;
  if (doc?.type !== "doc" || doc.version !== 1 || !Array.isArray(doc.content))
    return err("invalid-description");
  let malformed = false;
  const invalid = () => {
    malformed = true;
    return "";
  };
  const content = (node: Node): Node[] => {
    if (
      node == null ||
      (node.content !== undefined && !Array.isArray(node.content))
    ) {
      invalid();
      return [];
    }
    return node.content ?? [];
  };
  const render = (node: Node, mode = bodyMode): string => {
    if (malformed) return "";
    if (!node || typeof node.type !== "string") return invalid();
    return (nodeRenderers.get(node.type) ?? omit)(node, mode);
  };
  const blocks = (nodes: Node[]) =>
    nodes
      .map((node) => render(node))
      .filter(Boolean)
      .join("\n\n");
  const children = (node: Node, mode: RenderMode) =>
    content(node)
      .map((child) => render(child, mode))
      .join("");

  const renderList = (node: Node, prefixAt: (index: number) => string) =>
    content(node)
      .map((item, index) => {
        const prefix = prefixAt(index);
        const lines = (item.type === "listItem" ? render(item) : omitted).split(
          "\n",
        );
        return lines
          .map((line, i) => `${i ? " ".repeat(prefix.length) : prefix}${line}`)
          .join("\n");
      })
      .join("\n");

  const nodeRenderers = new Map<string, NodeRenderer>([
    [
      "text",
      (node, mode) => {
        const { heading, cell } = mode;
        if (typeof node.text !== "string" || !validMarks(node.marks))
          return invalid();
        const marks = node.marks ?? [];
        const code = marks.some((mark) => mark.type === "code");
        if (!node.text.trim() && (heading || !code))
          return inMode(normalize(node.text), mode);
        let text = inMode(
          code ? normalize(node.text) : literal(node.text),
          mode,
        );
        if (code) text = codeSpan(cell ? text.replace(/\|/g, "\\|") : text);
        for (const mark of marks) {
          const apply = markRenderers.get(mark.type) ?? unsupportedMark;
          text = apply(text, mark, heading, origin);
        }
        return text;
      },
    ],
    [
      "hardBreak",
      (_node, { heading, cell }) => (heading || cell ? " " : "  \n"),
    ],
    [
      "mention",
      (node, mode) => {
        const text = node.attrs?.["text"];
        return typeof text === "string" ? inMode(literal(text), mode) : omitted;
      },
    ],
    ["paragraph", children],
    [
      "heading",
      (node, { cell }) => {
        const text = children(node, { heading: true, cell }).trim();
        return text ? `**${text}**` : "";
      },
    ],
    [
      "blockquote",
      (node) =>
        blocks(content(node))
          .split("\n")
          .map((line) => `> ${line}`)
          .join("\n"),
    ],
    ["listItem", (node) => blocks(content(node))],
    ["bulletList", (node) => renderList(node, () => "- ")],
    [
      "orderedList",
      (node) => {
        const start = node.attrs?.["order"] ?? 1;
        if (!Number.isSafeInteger(start) || Number(start) < 0) return omitted;
        return renderList(node, (index) => `${Number(start) + index}. `);
      },
    ],
    [
      "codeBlock",
      (node) => {
        if (
          content(node).some(
            (child) => child.type !== "text" || typeof child.text !== "string",
          )
        )
          return omitted;
        const text = normalize(
          content(node)
            .map((child) => child.text)
            .join(""),
        );
        const fence = backtickFence(text, 3);
        const language = node.attrs?.["language"];
        const info =
          typeof language === "string" && /^[a-zA-Z0-9_+-]+$/.test(language)
            ? language
            : "";
        return `${fence}${info}\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
      },
    ],
    [
      "table",
      (node) => {
        const rows = content(node);
        const width = rows[0] ? content(rows[0]).length : 0;
        if (
          !width ||
          rows.some(
            (row) =>
              row.type !== "tableRow" ||
              content(row).length !== width ||
              content(row).some(
                (cell) =>
                  !["tableHeader", "tableCell"].includes(cell.type) ||
                  (cell.attrs?.["colspan"] ?? 1) !== 1 ||
                  (cell.attrs?.["rowspan"] ?? 1) !== 1,
              ),
          )
        )
          return omitted;
        const lines = rows.map(
          (row) =>
            `| ${content(row)
              .map((cell) =>
                content(cell)
                  .map((child) => {
                    if (!["paragraph", "heading"].includes(child.type))
                      return omitted;
                    return render(child, cellMode);
                  })
                  .join(" ")
                  .replace(/\n/g, " "),
              )
              .join(" | ")} |`,
        );
        const [first, ...rest] = lines;
        const separator = `| ${Array(width).fill("---").join(" | ")} |`;
        const hasHeader = content(rows[0] as Node).every(
          (cell) => cell.type === "tableHeader",
        );
        const withHeader = hasHeader
          ? [first, separator, ...rest]
          : [`| ${Array(width).fill("").join(" | ")} |`, separator, ...lines];
        return withHeader.join("\n");
      },
    ],
    ["rule", () => "---"],
    ["media", () => media],
    ["mediaSingle", () => media],
    ["mediaGroup", () => media],
  ]);
  const text = blocks(doc.content).trim();
  return malformed
    ? err("invalid-description")
    : ok(text || "No description provided.");
}
