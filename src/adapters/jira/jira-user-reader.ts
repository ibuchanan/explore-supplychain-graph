import api, { assumeTrustedRoute } from "@forge/api";
import { assertJiraRelativePath } from "./jira";

// Reads Jira as a user through the Forge runtime. Callers pass only
// business-owned Jira paths, never browser URLs or event payload paths.
export function userJiraReader(accountId?: string) {
  return async (path: string, signal: AbortSignal) => {
    assertJiraRelativePath(path);
    return (
      accountId === undefined ? api.asUser() : api.asUser(accountId)
    ).requestJira(assumeTrustedRoute(`/rest/api/3/${path}`), {
      headers: { Accept: "application/json" },
      redirect: "error",
      signal,
    });
  };
}
