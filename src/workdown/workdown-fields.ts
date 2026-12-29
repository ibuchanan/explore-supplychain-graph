import type { Frontmatter } from "../generated/frontmatter";

type WorkStatus = NonNullable<Frontmatter["work_status"]>;

const statusCategories: Partial<Record<string, WorkStatus["category"]>> = {
  new: "todo",
  indeterminate: "in_progress",
  done: "done",
};

export const isJiraId = (value: unknown): value is string =>
  typeof value === "string" && /^\d+$/.test(value);

export const hasDisplayName = (value: unknown): value is { name: string } =>
  value !== null &&
  typeof value === "object" &&
  "name" in value &&
  typeof value.name === "string";

export function toWorkStatus(
  status?: { name: string; statusCategory?: { key: string } } | null,
): WorkStatus | undefined {
  if (!status?.name.trim()) return undefined;
  const key = status.statusCategory?.key ?? "";
  const category = Object.hasOwn(statusCategories, key)
    ? statusCategories[key]
    : undefined;
  return { name: status.name, ...(category ? { category } : {}) };
}

export function workStatusLines(
  status: WorkStatus | undefined,
  indent = "",
): string[] {
  if (!status) return [];
  return [
    `${indent}work_status:`,
    `${indent}  name: ${JSON.stringify(status.name)}`,
    ...(status.category
      ? [`${indent}  category: ${JSON.stringify(status.category)}`]
      : []),
  ];
}
