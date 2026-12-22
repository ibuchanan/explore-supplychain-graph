import api, { assumeTrustedRoute } from "@forge/api";

// Reads Jira as a user through the Forge runtime. Callers pass only
// business-owned Jira paths, never browser URLs or event payload paths.
export function userJiraReader(accountId?: string) {
  return (path: string, signal: AbortSignal) =>
    (accountId === undefined
      ? api.asUser()
      : api.asUser(accountId)
    ).requestJira(assumeTrustedRoute(`/rest/api/3/${path}`), {
      headers: { Accept: "application/json" },
      signal,
    });
}
