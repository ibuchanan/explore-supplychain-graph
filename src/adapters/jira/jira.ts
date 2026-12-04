import type { operations } from "@forge-ahead/atlassian-api-types/jira-platform-3";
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
export type JiraReader = (
  path: string,
  signal: AbortSignal,
) => Promise<Pick<Response, "status" | "ok" | "json">>;
export type Principal = {
  accountId: string;
  authorization: string | JiraReader;
};
export type CommandContext = {
  installation: Installation;
  principal: Principal;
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
): Promise<Pick<Response, "status" | "ok" | "json">> {
  countJiraRequest();
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error("Jira request timed out")),
    Math.min(10_000, checkJiraDeadline()),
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
    if (!response.ok) return response;
    const data = await Promise.race([response.json(), aborted]);
    checkJiraDeadline();
    return { status: response.status, ok: response.ok, json: async () => data };
  } finally {
    clearTimeout(timer);
  }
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

export async function authenticateAdmin(
  authorization: string | JiraReader,
  installation: Installation,
) {
  const identity = await authenticate(authorization, installation);
  if (identity.kind !== "authenticated") return identity;
  const permissions = await jiraGet(
    installation,
    authorization,
    "mypermissions?permissions=ADMINISTER",
  );
  if (!permissions.ok) return { kind: "unavailable" as const };
  const data = (await permissions.json()) as PermissionResponse<"ADMINISTER">;
  const allowed = data.permissions?.ADMINISTER?.havePermission;
  if (typeof allowed !== "boolean") return { kind: "unavailable" as const };
  if (!allowed) return { kind: "forbidden" as const };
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
  try {
    const response = await jiraGet(
      context.installation,
      context.principal.authorization,
      `mypermissions?permissions=ADMINISTER_PROJECTS&${/^\d+$/.test(issue) ? "issueId" : "issueKey"}=${encodeURIComponent(issue)}`,
    );
    if (!response.ok) return false;
    const data =
      (await response.json()) as PermissionResponse<"ADMINISTER_PROJECTS">;
    return data.permissions?.ADMINISTER_PROJECTS?.havePermission === true;
  } catch {
    return false;
  }
}
