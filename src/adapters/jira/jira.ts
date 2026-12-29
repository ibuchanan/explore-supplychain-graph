import type { operations } from "@forge-ahead/atlassian-api-types/jira-platform-3";
import { err, ok } from "@forge-ahead/errors";
import type { UserReader } from "@forge-ahead/rpc";
import { jiraSiteInstallation } from "@forge-ahead/rpc/webtrigger";
import { classifyFailure, type IngestionFailure } from "../../exchange/retry";
import { checkJiraDeadline, countJiraRequest } from "./jira-budget";

type CurrentUser =
  operations["getCurrentUser"]["responses"][200]["content"]["application/json"];
type MyPermissions =
  operations["getMyPermissions"]["responses"][200]["content"]["application/json"];
type UncheckedFields<T, K extends keyof T> = { [Field in K]?: unknown };
type Permission = NonNullable<MyPermissions["permissions"]>[string];
type PermissionResponse<K extends string> = {
  [Field in keyof Pick<MyPermissions, "permissions">]?: Partial<
    Record<K, UncheckedFields<Permission, "havePermission">>
  >;
};

export type Installation = { cloudId: string; apiBase: string };
type JiraReader = (
  path: string,
  signal: AbortSignal,
) => Promise<Pick<Response, "status" | "ok" | "json">>;
export type Principal = {
  accountId: string;
  authorization: string | JiraReader;
};
type JiraReadFailure = {
  reason: IngestionFailure["kind"] | "deadline" | "malformed-response";
  dependencyStatus?: number;
};

export type CommandContext = {
  installation: Installation;
  principal: Principal;
  callPath?: "web" | "resolver" | "action";
  onJiraReadFailure?: (
    evidence: JiraReadFailure | undefined,
    retry?: IngestionFailure,
  ) => void;
};

/** Resolve the Jira site only from Forge's trusted `installContext`. */
export function installation(context: {
  installContext?: string;
}): Installation | undefined {
  return jiraSiteInstallation(context);
}

export async function jiraGet(
  installation: Installation,
  authorization: string | JiraReader,
  path: string,
  onFailure?: CommandContext["onJiraReadFailure"],
): Promise<Pick<Response, "status" | "ok" | "json">> {
  let remaining: number;
  try {
    countJiraRequest();
    remaining = checkJiraDeadline();
  } catch (error) {
    if (onFailure) {
      const failure = classifyFailure(error);
      if (isTransient(failure)) onFailure(undefined, failure);
    }
    throw error;
  }
  const controller = new AbortController();
  const timer = setTimeout(
    () =>
      controller.abort(
        new DOMException("Jira request timed out", "TimeoutError"),
      ),
    Math.min(10_000, remaining),
  );
  const aborted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener(
      "abort",
      () => reject(controller.signal.reason),
      { once: true },
    );
  });
  let response: Awaited<ReturnType<JiraReader>> | undefined;
  try {
    // Keep the timeout active through body consumption, including SDK readers
    // that do not promptly reject when their AbortSignal is cancelled.
    response = await Promise.race([
      typeof authorization === "function"
        ? authorization(path, controller.signal)
        : fetch(`${installation.apiBase}/rest/api/3/${path}`, {
            headers: {
              Authorization: authorization,
              Accept: "application/json",
            },
            redirect: "error",
            signal: controller.signal,
          }),
      aborted,
    ]);
    if (!response.ok) {
      if (onFailure) {
        const failure = classifyFailure(response);
        reportJiraFailure(onFailure, failure.kind, response.status, failure);
      }
      return response;
    }
    const data = await Promise.race([response.json(), aborted]);
    checkJiraDeadline();
    return { status: response.status, ok: response.ok, json: async () => data };
  } catch (error) {
    if (onFailure) {
      const failure = classifyJiraReadError(error);
      reportJiraReadError(
        onFailure,
        failure,
        error,
        response,
        controller.signal,
        remaining,
      );
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function classifyJiraReadError(error: unknown): IngestionFailure {
  const failure = classifyFailure(error);
  return error instanceof TypeError && failure.kind === "unknown"
    ? { kind: "unavailable" }
    : failure;
}

function errorStatus(error: unknown): unknown {
  return error && typeof error === "object" && "status" in error
    ? error.status
    : undefined;
}

function reportJiraReadError(
  report: CommandContext["onJiraReadFailure"],
  failure: IngestionFailure,
  error: unknown,
  response: Awaited<ReturnType<JiraReader>> | undefined,
  signal: AbortSignal,
  remaining: number,
) {
  const reason =
    response && error instanceof SyntaxError
      ? "malformed-response"
      : signal.aborted && remaining <= 10_000 && failure.kind === "timeout"
        ? "deadline"
        : failure.kind;
  reportJiraFailure(
    report,
    reason,
    response?.status ?? errorStatus(error),
    failure,
  );
}

function isTransient({ kind }: IngestionFailure) {
  return (
    kind === "unavailable" || kind === "rate-limited" || kind === "timeout"
  );
}

function reportJiraFailure(
  report: CommandContext["onJiraReadFailure"],
  reason: JiraReadFailure["reason"],
  status?: unknown,
  failure?: IngestionFailure,
) {
  report?.(
    {
      reason,
      ...(typeof status === "number" &&
      Number.isInteger(status) &&
      status >= 100 &&
      status <= 599
        ? { dependencyStatus: status }
        : {}),
    },
    failure && isTransient(failure) ? failure : undefined,
  );
}

export function readSourceJira(context: CommandContext, path: string) {
  return jiraGet(
    context.installation,
    context.principal.authorization,
    path,
    context.onJiraReadFailure,
  );
}

export async function readSourceJiraResult(
  context: CommandContext,
  path: string,
) {
  try {
    const response = await readSourceJira(context, path);
    if (!response.ok)
      return err({
        status: response.status,
        transient: isTransient(classifyFailure(response)),
      });
    return ok(await response.json());
  } catch (error) {
    return err({
      status: undefined,
      transient: isTransient(classifyJiraReadError(error)),
    });
  }
}

const jiraPlatformPath = "/rest/api/3/";

export function assertJiraRelativePath(path: string): void {
  const pathname = path.split(/[?#]/, 1)[0] ?? "";
  if (
    !pathname ||
    pathname.startsWith("/") ||
    path.includes("\\") ||
    /(?:^|\/)(?:\.|%2e){2}(?:\/|$)/i.test(pathname)
  )
    throw new TypeError("Unsupported product path");
}

/**
 * Bind the reader that Command authorities such as `jira:administer` use to
 * this verified credential. Only Jira platform paths are readable.
 */
export function authorityReader(
  installation: Installation,
  authorization: string | JiraReader,
): UserReader {
  return async (path) => {
    if (!path.startsWith(jiraPlatformPath))
      throw new Error("Unsupported product path");
    const relativePath = path.slice(jiraPlatformPath.length);
    assertJiraRelativePath(relativePath);
    const response = await jiraGet(installation, authorization, relativePath);
    return {
      status: response.status,
      body: response.ok ? await response.json() : undefined,
    };
  };
}

export async function authenticate(
  authorization: string | JiraReader,
  installation: Installation,
): Promise<
  | { kind: "authenticated"; principal: Principal; reader: UserReader }
  | { kind: "unauthorized" | "forbidden" | "unavailable" }
> {
  if (
    typeof authorization === "string" &&
    !/^Basic [A-Za-z0-9+/]+={0,2}$/.test(authorization)
  )
    return { kind: "unauthorized" as const };
  const response = await jiraGet(installation, authorization, "myself");
  if (response.status === 401) return { kind: "unauthorized" as const };
  if (response.status === 403) return { kind: "forbidden" as const };
  if (!response.ok) return { kind: "unavailable" as const };
  const user = (await response.json()) as UncheckedFields<
    CurrentUser,
    "accountId" | "active" | "accountType"
  >;
  if (
    typeof user.accountId !== "string" ||
    !user.accountId ||
    user.active !== true ||
    user.accountType !== "atlassian"
  )
    return { kind: "forbidden" as const };
  return {
    kind: "authenticated" as const,
    principal: { accountId: user.accountId as string, authorization },
    reader: authorityReader(installation, authorization),
  };
}

export async function readSiteAdmin(
  authorization: string | JiraReader,
  installation: Installation,
): Promise<boolean | undefined> {
  const permissions = await jiraGet(
    installation,
    authorization,
    "mypermissions?permissions=ADMINISTER",
  );
  if (!permissions.ok) return undefined;
  const data = (await permissions.json()) as PermissionResponse<"ADMINISTER">;
  const allowed = data.permissions?.ADMINISTER?.havePermission;
  return typeof allowed === "boolean" ? allowed : undefined;
}

export async function authenticateAdmin(
  authorization: string | JiraReader,
  installation: Installation,
) {
  const identity = await authenticate(authorization, installation);
  if (identity.kind !== "authenticated") return identity;
  const siteAdmin = await readSiteAdmin(authorization, installation);
  if (siteAdmin === undefined) return { kind: "unavailable" as const };
  if (!siteAdmin) return { kind: "forbidden" as const };
  return identity;
}

export async function isSameSiteAdmin(
  context: CommandContext,
): Promise<boolean> {
  try {
    const result = await authenticateAdmin(
      context.principal.authorization,
      context.installation,
    );
    return (
      result.kind === "authenticated" &&
      result.principal.accountId === context.principal.accountId
    );
  } catch {
    return false;
  }
}

export async function isProjectAdmin(
  issue: string,
  context: CommandContext,
): Promise<boolean> {
  if (!issue.trim()) return false;
  return checkProjectAdmin(
    /^\d+$/.test(issue) ? "issueId" : "issueKey",
    issue,
    context,
  );
}

export function hasProjectAdminPermission(
  projectId: string,
  context: CommandContext,
) {
  return checkProjectAdmin("projectId", projectId, context);
}

async function checkProjectAdmin(
  field: "projectId" | "issueId" | "issueKey",
  value: string,
  context: CommandContext,
) {
  try {
    const response = await readSourceJira(
      context,
      `mypermissions?permissions=ADMINISTER_PROJECTS&${field}=${encodeURIComponent(value)}`,
    );
    if (!response.ok) return false;
    const data =
      (await response.json()) as PermissionResponse<"ADMINISTER_PROJECTS">;
    const allowed = data.permissions?.ADMINISTER_PROJECTS?.havePermission;
    if (allowed === false)
      reportJiraFailure(
        context.onJiraReadFailure,
        "authorization",
        response.status,
      );
    return allowed === true;
  } catch {
    return false;
  }
}
