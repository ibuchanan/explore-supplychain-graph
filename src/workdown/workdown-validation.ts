import { isAlias, isMap, isScalar, parseDocument, visit } from "yaml";
import { validateFrontmatter } from "../generated/frontmatter.js";
import { type Child, childrenTable, escapeMarkdown } from "./workdown-children";

type Source = {
  id: string;
  resource: string;
  title: string;
  last_modified?: string;
};
type Frontmatter = Pick<Child, "source_id" | "resource" | "title"> & {
  created_at?: string;
  updated_at?: string;
  start_date?: string;
  due_date?: string;
  tags?: string[];
  sources: [Source, ...Source[]];
  children?: Child[];
  parent?: Child;
};

function splitDocument(text: unknown) {
  if (typeof text !== "string" || !text.startsWith("---\n")) return;
  if (text.includes("\r") || !text.endsWith("\n") || text.endsWith("\n\n"))
    return;
  const end = text.indexOf("\n---\n", 4);
  if (end < 0) return;
  return { yaml: text.slice(4, end), body: text.slice(end + 5) };
}

function hasSupportedYamlNodes(doc: ReturnType<typeof parseDocument>): boolean {
  let safe = true;
  visit(doc, {
    Node(key, node) {
      if (isAlias(node) || node.anchor || node.tag) {
        safe = false;
        return visit.BREAK;
      }
      if (!isScalar(node)) return;
      const quoted =
        node.type === "QUOTE_DOUBLE" || node.type === "QUOTE_SINGLE";
      safe =
        typeof node.value === "string"
          ? key === "key" || quoted
          : Number.isInteger(node.value);
      return safe ? undefined : visit.BREAK;
    },
  });
  return safe;
}

function readFrontmatter(yaml: string): Frontmatter | undefined {
  const doc = parseDocument(yaml, { uniqueKeys: true, schema: "core" });
  if (doc.errors.length || doc.warnings.length || !isMap(doc.contents)) return;
  if (!hasSupportedYamlNodes(doc)) return;
  const data: unknown = doc.toJS({ maxAliasCount: 0 });
  return validateFrontmatter(data) ? (data as Frontmatter) : undefined;
}

const dateFields = [
  ["created_at", "timestamp"],
  ["updated_at", "timestamp"],
  ["start_date", "day"],
  ["due_date", "day"],
] as const;

function isCanonicalDate(
  value: string | undefined,
  form: "timestamp" | "day",
): boolean {
  if (value === undefined) return true;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return false;
  const iso = date.toISOString();
  return (form === "day" ? iso.slice(0, 10) : iso) === value;
}

function datesMatch(data: Frontmatter): boolean {
  return (
    dateFields.every(([key, form]) => isCanonicalDate(data[key], form)) &&
    data.sources.every(({ last_modified }) =>
      isCanonicalDate(last_modified, "timestamp"),
    )
  );
}

function matchesSource(
  item: Pick<Child, "source_id" | "resource" | "title">,
  source: Source,
): boolean {
  return (
    item.source_id === source.id &&
    item.resource === source.resource &&
    item.title === source.title
  );
}

function sourcesMatch(data: Frontmatter): boolean {
  const [primary, ...sources] = data.sources;
  if (
    !matchesSource(data, primary) ||
    primary.last_modified !== data.updated_at
  )
    return false;
  const children = data.children ?? [];
  if (sources.length !== children.length) return false;
  const ids = new Set([
    data.source_id,
    ...children.map(({ source_id }) => source_id),
  ]);
  if (ids.size !== children.length + 1) return false;
  if (data.parent && ids.has(data.parent.source_id)) return false;
  return sources.every((source, index) => {
    const child = children[index];
    return (
      child !== undefined &&
      matchesSource(child, source) &&
      !("last_modified" in source)
    );
  });
}

function childrenHeadings(body: string): number[] {
  const sections: number[] = [];
  let fence = "";
  let offset = 0;
  for (const line of body.split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    const run = marker?.[1];
    if (run) {
      if (!fence) fence = run;
      // A prefix match checks both the fence character and minimum length.
      else if (run.startsWith(fence) && !marker?.[2]?.trim()) fence = "";
    } else if (!fence && /^## Children\s*$/.test(line)) {
      sections.push(offset);
    }
    offset += line.length + 1;
  }
  return sections;
}

function bodyMatches(body: string, title: string, children: Child[]): boolean {
  if (!body.startsWith(`\n# ${escapeMarkdown(title)}\n\n## Description\n\n`))
    return false;
  const sections = childrenHeadings(body);
  if (!children.length) return sections.length === 0;
  return (
    sections.length === 1 &&
    body.slice(sections[0]) === `${childrenTable(children)}\n`
  );
}

function tagsMatch(tags: string[] = []): boolean {
  const unique = new Set(tags);
  return (
    unique.size === tags.length &&
    [...unique].sort().every((tag, index) => tag === tags[index])
  );
}

export function validateWorkdown(text: unknown): boolean {
  const parts = splitDocument(text);
  if (!parts) return false;
  try {
    const data = readFrontmatter(parts.yaml);
    return (
      data !== undefined &&
      datesMatch(data) &&
      tagsMatch(data.tags) &&
      sourcesMatch(data) &&
      bodyMatches(parts.body, data.title, data.children ?? [])
    );
  } catch {
    return false;
  }
}
