import { err, ok, type Result } from "@forge-ahead/errors";
import {
  type CommandContext,
  readSourceJiraResult,
} from "../adapters/jira/jira";

export const escapeMarkdown = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/[\\`*_{}[\]<>()#+!|~>-]/g, "\\$&");

export type Child = {
  source_id: string;
  title: string;
  resource: string;
  work_type: string;
  key?: string;
  work_status?: { name: string; category?: string };
  resolution?: string;
};

export function childrenTable(children: Child[]): string {
  if (!children.length) return "";
  return [
    "## Children",
    "",
    "| Work item | Type | Status | Resolution |",
    "| --- | --- | --- | --- |",
    ...children.map(
      (child) =>
        `| [${escapeMarkdown(child.key ? `${child.key}: ${child.title}` : child.title)}](${child.resource}) | ${escapeMarkdown(child.work_type)} | ${child.work_status ? escapeMarkdown(child.work_status.name) : "—"} | ${child.resolution ? escapeMarkdown(child.resolution) : "—"} |`,
    ),
  ].join("\n");
}

type Issue = {
  id: string;
  key: string;
  fields: {
    summary: string;
    issuetype: { name: string; subtask: boolean };
    parent: { id: string };
    project: { simplified: boolean };
    security: { id: string } | null;
    status: { name: string; statusCategory?: { key: string } } | null;
    resolution: { name: string } | null;
  };
};

type SearchPage = {
  issues?: unknown;
  isLast?: unknown;
  warnings?: unknown;
  nextPageToken?: unknown;
};

type Page =
  | { kind: "terminal"; rows: unknown[] }
  | { kind: "continuing"; rows: unknown[]; next: string };

function readPage(value: unknown, seen: ReadonlySet<string>): Page | undefined {
  const page = value as SearchPage | null;
  if (!page || !Array.isArray(page.issues) || typeof page.isLast !== "boolean")
    return undefined;
  if (
    page.warnings !== undefined &&
    (!Array.isArray(page.warnings) || page.warnings.length)
  )
    return undefined;
  const next = page.nextPageToken;
  if (page.isLast)
    return next == null ? { kind: "terminal", rows: page.issues } : undefined;
  if (typeof next !== "string" || !next || seen.has(next)) return undefined;
  return { kind: "continuing", rows: page.issues, next };
}

const isNumericId = (value: unknown) =>
  typeof value === "string" && /^\d+$/.test(value);
const isSingleLine = (value: unknown): value is string =>
  typeof value === "string" && !/[\r\n]/.test(value);
const isNonblankLine = (value: unknown) =>
  isSingleLine(value) && !!value.trim();
const hasDisplayName = (value: { name: unknown } | null | undefined) =>
  value === null || (typeof value === "object" && isSingleLine(value.name));

function hasChildFields(fields: Issue["fields"], parentId: string): boolean {
  if (fields.parent?.id !== parentId || fields.project?.simplified !== false)
    return false;
  return fields.issuetype?.subtask === false;
}

type ChildRow =
  | { kind: "secured" }
  | { kind: "invalid" }
  | { kind: "eligible"; issue: Issue };

function classifyChild(value: unknown, parentId: string): ChildRow {
  const issue = value as Issue | null;
  const fields = issue?.fields;
  const security = fields?.security;
  if (security && typeof security === "object" && isNumericId(security.id))
    return { kind: "secured" };
  if (
    !issue ||
    !fields ||
    !Object.hasOwn(fields, "security") ||
    security !== null
  )
    return { kind: "invalid" };
  if (!hasChildFields(fields, parentId) || !isNumericId(issue.id))
    return { kind: "invalid" };
  if (![fields.issuetype.name, issue.key, fields.summary].every(isNonblankLine))
    return { kind: "invalid" };
  if (![fields.status, fields.resolution].every(hasDisplayName))
    return { kind: "invalid" };
  const category = fields.status?.statusCategory;
  if (category != null && !isNonblankLine(category.key)) {
    return { kind: "invalid" };
  }
  return { kind: "eligible", issue };
}

const statusCategories: Record<string, string> = {
  new: "todo",
  indeterminate: "in_progress",
  done: "done",
};

function toChild(issue: Issue, cloudId: string, origin: string): Child {
  const { summary, issuetype, status, resolution } = issue.fields;
  const category = statusCategories[status?.statusCategory?.key ?? ""];
  return {
    source_id: `ari:cloud:jira:${cloudId}:issue/${issue.id}`,
    title: summary,
    resource: `${origin}/browse/${encodeURIComponent(issue.key)}`,
    work_type: issuetype.name,
    key: issue.key,
    ...(status?.name.trim()
      ? {
          work_status: { name: status.name, ...(category ? { category } : {}) },
        }
      : {}),
    ...(resolution?.name.trim() ? { resolution: resolution.name } : {}),
  };
}

const transientChildren = {
  name: "children-unreadable",
  transient: true,
} as const;

// A failed response or invalid envelope ends pagination.
async function* searchChildPages(
  context: CommandContext,
  parentId: string,
): AsyncGenerator<
  Result<unknown[], "children-unreadable" | typeof transientChildren>
> {
  const query = new URLSearchParams({
    jql: `parent = ${parentId}`,
    fields: "summary,issuetype,status,resolution,parent,project,security",
    maxResults: "100",
    failFast: "true",
  });
  const tokens = new Set<string>();
  for (;;) {
    const response = await readSourceJiraResult(context, `search/jql?${query}`);
    if (response.isErr()) {
      yield err(
        response.error.transient ? transientChildren : "children-unreadable",
      );
      return;
    }
    const page = readPage(response.value, tokens);
    yield page ? ok(page.rows) : err("children-unreadable");
    if (page?.kind !== "continuing") return;
    tokens.add(page.next);
    query.set("nextPageToken", page.next);
  }
}

const childLimit = 100;

export async function readChildren(
  context: CommandContext,
  parentId: string,
  origin: string,
): Promise<
  Result<
    Child[],
    "children-unreadable" | "too-many-children" | typeof transientChildren
  >
> {
  // Reserve the parent's ID without counting it as an exported child.
  const issues = new Map<string, Issue | null>([[parentId, null]]);
  for await (const page of searchChildPages(context, parentId)) {
    if (page.isErr()) return err(page.error);
    for (const value of page.value) {
      const row = classifyChild(value, parentId);
      if (row.kind === "secured") continue;
      if (row.kind === "invalid" || issues.has(row.issue.id))
        return err("children-unreadable");
      if (issues.size > childLimit) return err("too-many-children");
      issues.set(row.issue.id, row.issue);
    }
  }
  const children = [...issues.values()]
    .filter((issue) => issue !== null)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((issue) => toChild(issue, context.installation.cloudId, origin));
  return ok(children);
}

export function childLines(child: Child): string[] {
  return [
    `  - source_id: ${JSON.stringify(child.source_id)}`,
    `    title: ${JSON.stringify(child.title)}`,
    `    resource: ${JSON.stringify(child.resource)}`,
    `    work_type: ${JSON.stringify(child.work_type)}`,
    ...(child.key ? [`    key: ${JSON.stringify(child.key)}`] : []),
    ...(child.work_status
      ? [
          "    work_status:",
          `      name: ${JSON.stringify(child.work_status.name)}`,
          ...(child.work_status.category
            ? [`      category: ${JSON.stringify(child.work_status.category)}`]
            : []),
        ]
      : []),
    ...(child.resolution
      ? [`    resolution: ${JSON.stringify(child.resolution)}`]
      : []),
  ];
}
