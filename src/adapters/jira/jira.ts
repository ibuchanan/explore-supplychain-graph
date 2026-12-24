import type { operations } from "@forge-ahead/atlassian-api-types/jira-platform-3";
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
/** Jira global `ADMINISTER`; `unknown` when the permission read failed. */
type SiteAdminStatus = boolean | "unknown";
export type Principal = {
  accountId: string;
  authorization: string | JiraReader;
  /** Resolved at web admission only; absent elsewhere and never trusted as admin. */
  siteAdmin?: SiteAdminStatus;
};
export type CommandContext = {
  installation: Installation;
  principal: Principal;
  onTransientJiraRead?: (failure: IngestionFailure) => void;
};

export function installation(context: {
  installContext?: string;
}): Installation | undefined {
  const match =
    /^ari:cloud:jira::site\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(
      context.installContext ?? "",
    );
  const cloudId = match?.[1];
  return cloudId
    ? { cloudId, apiBase: `https://api.atlassian.com/ex/jira/${cloudId}` }
    : undefined;
}

export async function jiraGet(
  installation: Installation,
  authorization: string | JiraReader,
  path: string,
  onTransient?: CommandContext["onTransientJiraRead"],
): Promise<Pick<Response, "status" | "ok" | "json">> {
  let remaining: number;
  try {
    countJiraRequest();
    remaining = checkJiraDeadline();
  } catch (error) {
    if (onTransient) reportTransient(onTransient, classifyFailure(error));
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
  try {
    // Keep the timeout active through body consumption, including SDK readers
    // that do not promptly reject when their AbortSignal is cancelled.
    const response = await Promise.race([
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
      if (onTransient) reportTransient(onTransient, classifyFailure(response));
      return response;
    }
    const data = await Promise.race([response.json(), aborted]);
    checkJiraDeadline();
    return { status: response.status, ok: response.ok, json: async () => data };
  } catch (error) {
    if (onTransient) {
      const failure = classifyFailure(error);
      reportTransient(
        onTransient,
        error instanceof TypeError && failure.kind === "unknown"
          ? { kind: "unavailable" }
          : failure,
      );
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function reportTransient(
  report: NonNullable<CommandContext["onTransientJiraRead"]>,
  failure: IngestionFailure,
) {
  if (
    failure.kind === "unavailable" ||
    failure.kind === "rate-limited" ||
    failure.kind === "timeout"
  )
    report(failure);
}

export function readSourceJira(context: CommandContext, path: string) {
  return jiraGet(
    context.installation,
    context.principal.authorization,
    path,
    context.onTransientJiraRead,
  );
}

export async function authenticate(
  authorization: string | JiraReader,
  installation: Installation,
): Promise<
  | { kind: "authenticated"; principal: Principal }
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
  };
}

async function readSiteAdmin(
  authorization: string | JiraReader,
  installation: Installation,
): Promise<SiteAdminStatus> {
  const permissions = await jiraGet(
    installation,
    authorization,
    "mypermissions?permissions=ADMINISTER",
  );
  if (!permissions.ok) return "unknown";
  const data = (await permissions.json()) as PermissionResponse<"ADMINISTER">;
  const allowed = data.permissions?.ADMINISTER?.havePermission;
  return typeof allowed === "boolean" ? allowed : "unknown";
}

/**
 * Admit any active Jira user, carrying Site Admin status for synchronous
 * Command authorization. A failed status read degrades to `unknown` so
 * Commands that need no admin stay available.
 */
export async function authenticateWebCaller(
  authorization: string | JiraReader,
  installation: Installation,
) {
  const identity = await authenticate(authorization, installation);
  if (identity.kind !== "authenticated") return identity;
  let siteAdmin: SiteAdminStatus;
  try {
    siteAdmin = await readSiteAdmin(authorization, installation);
  } catch {
    siteAdmin = "unknown";
  }
  return {
    kind: "authenticated" as const,
    principal: { ...identity.principal, siteAdmin },
  };
}

export async function authenticateAdmin(
  authorization: string | JiraReader,
  installation: Installation,
) {
  const identity = await authenticate(authorization, installation);
  if (identity.kind !== "authenticated") return identity;
  const siteAdmin = await readSiteAdmin(authorization, installation);
  if (siteAdmin === "unknown") return { kind: "unavailable" as const };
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
    return data.permissions?.ADMINISTER_PROJECTS?.havePermission === true;
  } catch {
    return false;
  }
}
