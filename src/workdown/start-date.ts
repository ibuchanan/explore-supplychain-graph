import { type CommandContext, jiraGet } from "../adapters/jira/jira";

type Field = {
  id: string;
  stableId?: string;
  schema?: { type: string; custom?: string };
};
type Resolution = {
  id?: string;
  error?: "field-unreadable" | "field-unresolved";
};

async function catalog(
  context: CommandContext,
  project?: { id: string; fieldId: string },
): Promise<Field[] | undefined> {
  const fields: Field[] = [];
  let total: number | undefined;
  // Bound pathological or changing catalogs; never return a partial mapping.
  for (let page = 0; page < 1000; page++) {
    const response = await jiraGet(
      context.installation,
      context.principal.authorization,
      `field/search?expand=stableId&startAt=${fields.length}&maxResults=100${project ? `&projectIds=${encodeURIComponent(project.id)}&id=${encodeURIComponent(project.fieldId)}` : ""}`,
    );
    if (!response.ok) return;
    const data = (await response.json()) as {
      startAt: number;
      total: number;
      isLast: boolean;
      values: Field[];
    };
    if (
      !Number.isInteger(data.total) ||
      data.total < 0 ||
      data.startAt !== fields.length ||
      !Array.isArray(data.values) ||
      typeof data.isLast !== "boolean" ||
      (total !== undefined && total !== data.total)
    )
      return;
    total = data.total;
    if (
      data.values.some(
        (field) =>
          !field ||
          typeof field.id !== "string" ||
          ((field.id.startsWith("customfield_") ||
            field.schema !== undefined) &&
            (!field.schema || typeof field.schema.type !== "string")),
      )
    )
      return;
    fields.push(...data.values);
    if (
      new Set(fields.map((field) => field.id)).size !== fields.length ||
      fields.length > total
    )
      return;
    if (data.isLast) return fields.length === total ? fields : undefined;
    if (!data.values.length || fields.length >= total) return;
  }
  return undefined;
}

const startDateStableId = "sfid:jira-software:start-date";
const datePicker =
  "com.atlassian.jira.plugin.system.customfieldtypes:datepicker";
const unreadable = () => ({ error: "field-unreadable" }) as const;
const unresolved = () => ({ error: "field-unresolved" }) as const;

type Selection = (Resolution & { field?: never }) | { field: Field };
type SelectionRules = {
  matches: (field: Field) => boolean;
  compatible: (field: Field) => boolean;
};

const lacksCustomIdentity = ({ id, stableId }: Field) =>
  id.startsWith("customfield_") &&
  (typeof stableId !== "string" || !stableId.trim());

function selectField(
  fields: Field[] | undefined,
  rules: SelectionRules,
): Selection {
  if (!fields) return unreadable();
  const matches = fields.filter(rules.matches);
  const [field] = matches;
  // Incomplete identities prevent proving absence, but do not invalidate a match.
  if (!field) return fields.some(lacksCustomIdentity) ? unreadable() : {};
  return matches.length === 1 && rules.compatible(field)
    ? { field }
    : unresolved();
}

const globalRules: SelectionRules = {
  matches: (field) => field.stableId === startDateStableId,
  compatible: (field) =>
    /^customfield_\d+$/.test(field.id) &&
    field.schema?.type === "date" &&
    field.schema.custom === datePicker,
};

function projectRules(fieldId: string): SelectionRules {
  return {
    matches: (field) => field.id === fieldId || globalRules.matches(field),
    compatible: (field) =>
      field.id === fieldId &&
      globalRules.matches(field) &&
      globalRules.compatible(field),
  };
}

export async function resolveStartDate(
  context: CommandContext,
  project: unknown,
): Promise<Resolution> {
  try {
    const global = selectField(await catalog(context), globalRules);
    if (!global.field) return global;
    if (typeof project !== "string" || !/^\d+$/.test(project))
      return unreadable();

    const fieldId = global.field.id;
    const applicable = selectField(
      await catalog(context, { id: project, fieldId }),
      projectRules(fieldId),
    );
    return applicable.field ? { id: fieldId } : applicable;
  } catch {
    return unreadable();
  }
}
