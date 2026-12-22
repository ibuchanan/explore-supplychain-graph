import type { Principal } from "./jira";
import { userJiraReader } from "./jira-user-reader";

export function eventPrincipal(accountId: string): Principal {
  if (!accountId.trim()) throw new Error("Missing sharing principal");
  return {
    accountId,
    // Paths originate only in our Jira readers, never directly in event payloads.
    authorization: userJiraReader(accountId),
  };
}
