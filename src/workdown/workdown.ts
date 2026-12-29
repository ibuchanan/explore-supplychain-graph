import { err, ok, type Result } from "@forge-ahead/errors";
import {
  type CommandContext,
  readSourceJiraResult,
} from "../adapters/jira/jira";
import { checkJiraDeadline } from "../adapters/jira/jira-budget";
import { commandErrors } from "../errors/command-errors";
import { publishResourceAudit } from "../logging/audit";
import type { HandlerMap } from "../rpc/generated/contract";
import { exportRemediation } from "./export-remediation";
import { resolveStartDate } from "./start-date";
import {
  type Child,
  childLines,
  childrenTable,
  escapeMarkdown,
  readChildren,
} from "./workdown-children";
import { descriptionText } from "./workdown-description";

const quote = JSON.stringify;

type Epic = {
  id: string;
  key: string;
  fields: {
    summary: string;
    updated: string;
    issuetype: {
      id?: unknown;
      name: string;
      hierarchyLevel: number;
      subtask?: boolean;
    };
    description: unknown;
    security?: unknown;
    project?: { simplified?: unknown; id?: unknown } | null;
    status?: { name: string; statusCategory?: { key: string } } | null;
    resolution?: { name: string } | null;
    priority?: { name: string } | null;
    labels?: string[] | null;
    created?: string | null;
    duedate?: string | null;
    [key: string]: unknown;
  };
};

const jiraTimestamp =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(Z|[+-]\d{2}:?\d{2})$/;
const calendarDay = /^\d{4}-\d{2}-\d{2}$/;

const isNonblank = (value: unknown) =>
  typeof value === "string" && !!value.trim();
const hasDisplayName = (value: unknown) =>
  value !== null &&
  typeof value === "object" &&
  "name" in value &&
  typeof value.name === "string";
const isLabelList = (value: unknown) =>
  Array.isArray(value) && value.every(isNonblank);

function isCalendarDay(value: string): boolean {
  if (!calendarDay.test(value)) return false;
  const date = new Date(value);
  return (
    Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
  );
}

const isCreatedTimestamp = (value: string) =>
  jiraTimestamp.test(value) &&
  Number.isFinite(Date.parse(value)) &&
  isCalendarDay(value.slice(0, 10));

const optionalDate =
  (validate: (value: string) => boolean) => (value: unknown) =>
    typeof value === "string" && (value === "" || validate(value));

type ScalarRule = readonly [keyof Epic["fields"], (value: unknown) => boolean];

const scalarRules: readonly ScalarRule[] = [
  ["status", hasDisplayName],
  ["resolution", hasDisplayName],
  ["priority", hasDisplayName],
  ["labels", isLabelList],
  ["created", optionalDate(isCreatedTimestamp)],
  ["duedate", optionalDate(isCalendarDay)],
];

function validScalars(fields: Epic["fields"]): boolean {
  if (
    !scalarRules.every(
      ([key, validate]) => fields[key] === null || validate(fields[key]),
    )
  )
    return false;
  const category = fields.status?.statusCategory;
  return !category || isNonblank(category.key);
}

type ScalarFields = Pick<Epic["fields"], ScalarField>;
type ScalarField = "status" | "priority" | "resolution" | "labels" | "created";

function scalarFields(fields: ScalarFields): string[] {
  const result: string[] = [];
  if (fields.status?.name.trim()) {
    result.push("work_status:", `  name: ${quote(fields.status.name)}`);
    const category = (
      { new: "todo", indeterminate: "in_progress", done: "done" } as Record<
        string,
        string
      >
    )[fields.status.statusCategory?.key ?? ""];
    if (category) result.push(`  category: ${quote(category)}`);
  }
  for (const key of ["resolution", "priority"] as const) {
    if (fields[key]?.name.trim())
      result.push(`${key}: ${quote(fields[key].name)}`);
  }
  if (fields.labels?.length)
    result.push(
      "tags:",
      ...[...new Set(fields.labels)]
        .sort()
        .map((label) => `  - ${quote(label)}`),
    );
  if (fields.created)
    result.push(`created_at: ${quote(new Date(fields.created).toISOString())}`);
  return result;
}

type ReadFailure =
  "eligibility-undetermined" | "forbidden" | "field-unreadable";
type TransientRead = {
  name: ReadFailure | "children-unreadable";
  transient: true;
};
type ReadPolicy = {
  fallback: ReadFailure;
  statuses?: ReadonlyMap<number, ReadFailure>;
};

const fieldRead: ReadPolicy = { fallback: "field-unreadable" };
const subjectRead: ReadPolicy = {
  fallback: "eligibility-undetermined",
  statuses: new Map([
    [401, "forbidden"],
    [403, "forbidden"],
    [404, "forbidden"],
  ]),
};

async function readJiraJson<T>(
  context: CommandContext,
  path: string | (() => string),
  policy: ReadPolicy,
  decode: (body: unknown) => Result<T, ReadFailure>,
): Promise<Result<T, ReadFailure | TransientRead>> {
  try {
    const response = await readSourceJiraResult(
      context,
      typeof path === "string" ? path : path(),
    );
    if (response.isOk()) return decode(response.value);
    const { status, transient } = response.error;
    const failure =
      status === undefined ? undefined : policy.statuses?.get(status);
    if (failure) return err(failure);
    return err(
      transient ? { name: policy.fallback, transient: true } : policy.fallback,
    );
  } catch {
    return err(policy.fallback);
  }
}

const requiredFields = [
  "status",
  "resolution",
  "priority",
  "labels",
  "created",
  "duedate",
  "project",
] as const;

function hasSecurityId(security: unknown): boolean {
  return (
    !!security &&
    typeof security === "object" &&
    "id" in security &&
    typeof security.id === "string" &&
    /^\d+$/.test(security.id)
  );
}

type EligibilityRule = readonly [
  (fields: Epic["fields"]) => boolean,
  (
    | "profile-mismatch"
    | "issue-ineligible"
    | "eligibility-undetermined"
    | "field-unreadable"
  ),
];

// First failure wins: do not read downstream Jira data until eligibility is known.
const eligibilityRules: readonly EligibilityRule[] = [
  [(fields) => fields.issuetype.hierarchyLevel !== 1, "profile-mismatch"],
  [(fields) => hasSecurityId(fields.security), "issue-ineligible"],
  [
    (fields) => !Object.hasOwn(fields, "security") || fields.security !== null,
    "eligibility-undetermined",
  ],
  [
    (fields) => requiredFields.some((key) => !Object.hasOwn(fields, key)),
    "field-unreadable",
  ],
  // Only classic projects have observed secured-item detection.
  [
    (fields) => fields.project?.simplified !== false,
    "eligibility-undetermined",
  ],
  [(fields) => !validScalars(fields), "field-unreadable"],
];

const standaloneTypes = {
  "jira-epic": undefined,
  "jira-bug": "Bug",
  "jira-test": "Test",
  "jira-test-set": "Test Set",
  "jira-test-plan": "Test Plan",
  "jira-test-execution": "Test Execution",
} as const;

type StandaloneType = NonNullable<
  (typeof standaloneTypes)[keyof typeof standaloneTypes]
>;

function standaloneTypeFailure(
  type: Epic["fields"]["issuetype"],
  expectedName: StandaloneType,
) {
  if (!isNonblank(type?.name)) return err("eligibility-undetermined" as const);
  if (type.name !== expectedName) return err("profile-mismatch" as const);
  if (
    !Number.isInteger(type.hierarchyLevel) ||
    typeof type.subtask !== "boolean"
  )
    return err("eligibility-undetermined" as const);
  if (type.hierarchyLevel !== 0 || type.subtask)
    return err("profile-mismatch" as const);
  return undefined;
}

function isJiraId(value: unknown): value is string {
  return typeof value === "string" && /^\d+$/.test(value);
}

function checkStandalone(fields: Epic["fields"], expectedName: StandaloneType) {
  const failure = standaloneTypeFailure(fields.issuetype, expectedName);
  if (failure) return failure;
  if (hasSecurityId(fields.security)) return err("issue-ineligible" as const);
  if (fields.security !== null || fields.project?.simplified !== false)
    return err("eligibility-undetermined" as const);
  return standaloneFieldsAreReadable(fields)
    ? ok(undefined)
    : err("field-unreadable" as const);
}

function standaloneFieldsAreReadable({
  description,
  status,
  priority,
}: Epic["fields"]): boolean {
  return (
    description !== undefined &&
    (status === null ||
      (hasDisplayName(status) && isNonblank(status?.statusCategory?.key))) &&
    (priority === null || hasDisplayName(priority))
  );
}

function decodeIssue(body: unknown): Result<Epic, ReadFailure> {
  const issue = body as Epic | null;
  return issue?.fields && typeof issue.fields === "object"
    ? ok(issue)
    : err("eligibility-undetermined");
}

async function inferWorkdownProfile(issue: string, context: CommandContext) {
  const subject = await readJiraJson(
    context,
    `issue/${encodeURIComponent(issue)}?fields=issuetype&failFast=true`,
    subjectRead,
    decodeIssue,
  );
  if ("error" in subject) return err(subject.error);
  const type = subject.value.fields.issuetype;
  if (
    !isNonblank(type?.name) ||
    !Number.isInteger(type.hierarchyLevel) ||
    typeof type.subtask !== "boolean"
  )
    return err("eligibility-undetermined" as const);
  const profile = type.subtask
    ? undefined
    : profileForType(type.name, type.hierarchyLevel);
  return profile ? ok(profile) : err("profile-mismatch" as const);
}

function profileForType(name: string, level: number): Profile | undefined {
  if (level === 1 && name === "Epic") return "jira-epic";
  if (level !== 0) return undefined;
  return (
    Object.keys(standaloneTypes) as (keyof typeof standaloneTypes)[]
  ).find((key) => standaloneTypes[key] === name);
}

function decodeStartDate(
  body: unknown,
  field: string,
): Result<string | undefined, ReadFailure> {
  const fields = (body as { fields?: Record<string, unknown> } | null)?.fields;
  if (!fields || !Object.hasOwn(fields, field)) return err("field-unreadable");
  const value = fields[field];
  if (value === null || value === "") return ok(undefined);
  return typeof value === "string" && isCalendarDay(value)
    ? ok(value)
    : err("field-unreadable");
}

function readStartDate(
  context: CommandContext,
  issueId: string,
  field: string | undefined,
): Promise<Result<string | undefined, ReadFailure | TransientRead>> {
  if (!field) return Promise.resolve(ok(undefined));
  return readJiraJson(
    context,
    () => `issue/${encodeURIComponent(issueId)}?fields=${field}`,
    fieldRead,
    (body) => decodeStartDate(body, field),
  );
}

function decodeSite(body: unknown): Result<string, ReadFailure> {
  const { baseUrl } = body as { baseUrl: string };
  return ok(baseUrl);
}

function sourceFieldsAreReadable({ id, key, fields }: Epic): boolean {
  return (
    isJiraId(id) &&
    typeof key === "string" &&
    !!key.trim() &&
    typeof fields.summary === "string" &&
    !/[\r\n]/.test(fields.summary) &&
    typeof fields.updated === "string" &&
    jiraTimestamp.test(fields.updated)
  );
}

async function readEpicStartDate(context: CommandContext, issue: Epic) {
  const failedRule = eligibilityRules.find(([reject]) => reject(issue.fields));
  if (failedRule) return err(failedRule[1]);
  const mapping = await resolveStartDate(context, issue.fields.project?.id);
  return mapping.error
    ? err(
        mapping.transient
          ? { name: mapping.error, transient: true as const }
          : mapping.error,
      )
    : readStartDate(context, issue.id, mapping.id);
}

type ExportFailure = {
  name: string;
  data: { remediation: NonNullable<ReturnType<typeof exportRemediation>> };
};

type Profile = keyof typeof standaloneTypes | "jira-epic";
type ProfiledIssue = { issue: string; profile: Profile };

const issueReference = /^(?:[A-Z][A-Z0-9_]*-\d+|\d+)$/i;
const issueLink = /^https:\/\/[^/\\?#\s@]+\/browse\/([A-Z][A-Z0-9_]*-\d+)$/i;

async function resolveIssue(reference: string, context: CommandContext) {
  const value = reference.trim();
  if (issueReference.test(value)) return ok(value);
  const key = issueLink.exec(value)?.[1];
  if (!key) return err("invalid-params" as const);
  const site = await readJiraJson(context, "serverInfo", fieldRead, decodeSite);
  if (site.isErr()) return err(site.error);
  try {
    if (new URL(site.value).origin === new URL(value).origin) return ok(key);
  } catch {
    // Reject malformed origins without disclosing Jira's response.
  }
  return err("invalid-params" as const);
}

async function exportLocalIssue(reference: string, context: CommandContext) {
  const issue = await resolveIssue(reference, context);
  if (issue.isErr()) return err(issue.error);
  const profile = await inferWorkdownProfile(issue.value, context);
  if (profile.isErr()) return err(profile.error);
  return buildWorkdown(
    { issue: issue.value, profile: profile.value },
    context,
    undefined,
    (subjectId) =>
      publishResourceAudit("workdown.export", { kind: "subject", subjectId }),
  );
}

export const exportWorkdown: HandlerMap<
  CommandContext,
  string | ExportFailure
>["workdown.export"] = async (params, context) => {
  const result = await exportLocalIssue(params.issue, context);
  if (result.isOk()) return result;
  const { error } = result;
  const name = typeof error === "string" ? error : error.name;
  const code =
    name === "forbidden"
      ? -32001
      : name === "invalid-params"
        ? -32602
        : name === "internal-error"
          ? -32603
          : commandErrors[name].code;
  const remediation = exportRemediation(code, typeof error !== "string");
  return remediation ? err({ name, data: { remediation } }) : err(name);
};

async function readExportSubject(
  reference: string,
  fields: string,
  context: CommandContext,
  onSubject?: (subjectId: string) => Promise<void>,
) {
  const subject = await readJiraJson(
    context,
    () =>
      `issue/${encodeURIComponent(reference)}?fields=${fields}&failFast=true`,
    subjectRead,
    decodeIssue,
  );
  if ("error" in subject) return err(subject.error);
  const issue = subject.value;
  const sourceId = `ari:cloud:jira:${context.installation.cloudId}:issue/${issue.id}`;
  if (onSubject && isJiraId(issue.id)) await onSubject(sourceId);
  return ok({ issue, sourceId });
}

export async function generateSharedWorkdown(
  params: ProfiledIssue,
  context: CommandContext,
  requiredProjectId?: string,
) {
  const result = await buildWorkdown(params, context, requiredProjectId);
  return result.isOk()
    ? result
    : err(typeof result.error === "string" ? result.error : result.error.name);
}

async function readEligibleSubject(
  params: ProfiledIssue,
  context: CommandContext,
  requiredProjectId?: string,
  onSubject?: (subjectId: string) => Promise<void>,
) {
  if (!params.issue.trim()) return err("invalid-params");
  const standaloneType = standaloneTypes[params.profile];
  const requestedFields = standaloneType
    ? "summary,issuetype,updated,description,status,priority,project,security"
    : "summary,issuetype,updated,description,status,resolution,priority,labels,created,duedate,project,security";
  const subject = await readExportSubject(
    params.issue,
    requestedFields,
    context,
    onSubject,
  );
  if ("error" in subject) return err(subject.error);
  const { issue, sourceId } = subject.value;
  if (
    requiredProjectId !== undefined &&
    issue.fields.project?.id !== requiredProjectId
  )
    return err("issue-ineligible");
  const isStandalone = standaloneType !== undefined;
  const start = standaloneType
    ? checkStandalone(issue.fields, standaloneType)
    : await readEpicStartDate(context, issue);
  if ("error" in start) return err(start.error);
  return ok({ issue, sourceId, isStandalone, start: start.value });
}

async function readSourceMetadata(context: CommandContext, issue: Epic) {
  const site = await readJiraJson(context, "serverInfo", fieldRead, decodeSite);
  if ("error" in site) return err(site.error);
  if (!sourceFieldsAreReadable(issue)) return err("internal-error");
  const siteUrl = new URL(site.value);
  if (siteUrl.protocol !== "https:") return err("internal-error");
  const { origin } = siteUrl;
  const resource = `${origin}/browse/${encodeURIComponent(issue.key)}`;
  const updated = new Date(issue.fields.updated).toISOString();
  const sourceDate = issue.fields.updated.slice(0, 10);
  if (new Date(sourceDate).toISOString().slice(0, 10) !== sourceDate)
    return err("internal-error");
  return ok({ origin, resource, updated });
}

async function buildWorkdown(
  params: ProfiledIssue,
  context: CommandContext,
  requiredProjectId?: string,
  onSubject?: (subjectId: string) => Promise<void>,
) {
  const subject = await readEligibleSubject(
    params,
    context,
    requiredProjectId,
    onSubject,
  );
  if ("error" in subject) return err(subject.error);
  const { issue, sourceId, isStandalone, start } = subject.value;
  const metadata = await readSourceMetadata(context, issue);
  if ("error" in metadata) return err(metadata.error);
  const { origin, resource, updated } = metadata.value;
  const childrenResult = isStandalone
    ? ok([])
    : await readChildren(context, issue.id, origin).catch(() =>
        err("children-unreadable" as const),
      );
  if ("error" in childrenResult) return err(childrenResult.error);
  const children = childrenResult.value;
  const { scalars, dueDate } = disclosureFields(issue.fields, isStandalone);
  const description = descriptionText(issue.fields.description, origin);
  if ("error" in description) return err("internal-error");
  const document = renderWorkdown(
    issue,
    { sourceId, resource, updated },
    description.value,
    scalars,
    children,
    start,
    dueDate,
  );
  return checkDocumentLimits(document, isStandalone);
}

function disclosureFields(fields: Epic["fields"], isStandalone: boolean) {
  return isStandalone
    ? {
        scalars: {
          status: fields.status ?? null,
          priority: fields.priority ?? null,
        },
        dueDate: undefined,
      }
    : { scalars: fields, dueDate: fields.duedate };
}

function checkDocumentLimits(
  document: string,
  isStandalone: boolean,
): Result<
  string,
  "document-too-large" | "field-unreadable" | "children-unreadable"
> {
  if (Buffer.byteLength(document, "utf8") > 262144)
    return err("document-too-large");
  try {
    checkJiraDeadline();
  } catch {
    return err(isStandalone ? "field-unreadable" : "children-unreadable");
  }
  return ok(document);
}

function renderWorkdown(
  issue: Epic,
  {
    sourceId,
    resource,
    updated,
  }: { sourceId: string; resource: string; updated: string },
  description: string,
  scalars: ScalarFields,
  children: Child[],
  startDate: string | undefined,
  dueDate: string | null | undefined,
): string {
  const title = issue.fields.summary;
  const dates = [
    ["start_date", startDate],
    ["due_date", dueDate],
  ] as const;
  const childSections = children.length
    ? {
        frontmatter: ["children:", ...children.flatMap(childLines)],
        markdown: ["", childrenTable(children)],
      }
    : { frontmatter: [], markdown: [] };
  return [
    "---",
    'format: "workdown"',
    "format_version: 1",
    'type: "WorkItem"',
    `source_id: ${quote(sourceId)}`,
    `title: ${quote(title)}`,
    `resource: ${quote(resource)}`,
    `work_type: ${quote(issue.fields.issuetype.name)}`,
    `key: ${quote(issue.key)}`,
    ...scalarFields(scalars),
    `updated_at: ${quote(updated)}`,
    ...dates.flatMap(([field, value]) =>
      value ? [`${field}: ${quote(value)}`] : [],
    ),
    "generated:",
    '  by: "workdown/1"',
    "sources:",
    `  - id: ${quote(sourceId)}`,
    `    resource: ${quote(resource)}`,
    `    title: ${quote(title)}`,
    `    last_modified: ${quote(updated)}`,
    ...children.flatMap((child) => [
      `  - id: ${quote(child.source_id)}`,
      `    resource: ${quote(child.resource)}`,
      `    title: ${quote(child.title)}`,
    ]),
    ...childSections.frontmatter,
    "---",
    "",
    `# ${escapeMarkdown(title)}`,
    "",
    "## Description",
    "",
    description,
    ...childSections.markdown,
    "",
  ].join("\n");
}
