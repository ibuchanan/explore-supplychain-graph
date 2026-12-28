import {
  type CommandContext,
  readSourceJiraResult,
} from "../adapters/jira/jira";

type Field = {
  id: string;
  stableId?: string;
  schema?: { type: string; custom?: string };
};
type UnresolvedSelection =
  | { id?: never; error?: never; transient?: never }
  | { id?: never; error: "field-unreadable"; transient?: true }
  | { id?: never; error: "field-unresolved"; transient?: never };
type Resolution =
  UnresolvedSelection | { id: string; error?: never; transient?: never };

type CatalogPage = {
  startAt: number;
  total: number;
  isLast: boolean;
  values: Field[];
};

function decodeCatalogPage(
  body: unknown,
  offset: number,
  expectedTotal: number | undefined,
): CatalogPage | undefined {
  const page = body as CatalogPage | null;
  if (
    !page ||
    page.startAt !== offset ||
    !Number.isInteger(page.total) ||
    page.total < 0 ||
    page.total !== (expectedTotal ?? page.total) ||
    !Array.isArray(page.values) ||
    typeof page.isLast !== "boolean"
  )
    return undefined;

  const end = offset + page.values.length;
  // A final page must reach the total exactly; any other page must advance.
  const validProgress = page.isLast
    ? end === page.total
    : end > offset && end < page.total;
  return validProgress ? page : undefined;
}

function isCatalogField(field: Field | null): field is Field {
  if (!field || typeof field.id !== "string") return false;
  if (field.schema === undefined) return !field.id.startsWith("customfield_");
  return typeof field.schema?.type === "string";
}

async function catalog(
  context: CommandContext,
  project?: { id: string; fieldId: string },
): Promise<Field[] | Resolution | undefined> {
  const fields = new Map<string, Field>();
  const scope = project
    ? `&projectIds=${encodeURIComponent(project.id)}&id=${encodeURIComponent(project.fieldId)}`
    : "";
  let total: number | undefined;
  // Bound pathological or changing catalogs; never return a partial mapping.
  for (let page = 0; page < 1000; page++) {
    const response = await readSourceJiraResult(
      context,
      `field/search?expand=stableId&startAt=${fields.size}&maxResults=100${scope}`,
    );
    if (response.isErr()) return unreadable(response.error.transient);
    const data = decodeCatalogPage(response.value, fields.size, total);
    if (!data) return undefined;
    total ??= data.total;
    for (const field of data.values) {
      if (!isCatalogField(field) || fields.has(field.id)) return undefined;
      fields.set(field.id, field);
    }
    if (data.isLast) return [...fields.values()];
  }
  return undefined;
}

const startDateStableId = "sfid:jira-software:start-date";
const datePicker =
  "com.atlassian.jira.plugin.system.customfieldtypes:datepicker";
const unreadable = (transient = false): Resolution => ({
  error: "field-unreadable",
  ...(transient && { transient: true }),
});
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
    const fields = await catalog(context);
    if (!Array.isArray(fields)) return fields ?? unreadable();
    const global = selectField(fields, globalRules);
    if (!global.field) return global;
    if (typeof project !== "string" || !/^\d+$/.test(project))
      return unreadable();

    const fieldId = global.field.id;
    const projectFields = await catalog(context, { id: project, fieldId });
    if (!Array.isArray(projectFields)) return projectFields ?? unreadable();
    const applicable = selectField(projectFields, projectRules(fieldId));
    return applicable.field ? { id: fieldId } : applicable;
  } catch {
    return unreadable();
  }
}
