import type { ExchangeRegistration } from "./exchange-commands";

type Dependencies = {
  registrations: (
    cloudId: string,
    document: string,
  ) => Promise<ExchangeRegistration[]>;
  republish: (registration: ExchangeRegistration) => Promise<object>;
};

// Events select work, never authorize disclosure. Only updates to the shared
// Subject itself refresh its document; included children are snapshot context.
export function createJiraEventHandler(deps: Dependencies) {
  return async (event: unknown, cloudId: string) => {
    const input = event as {
      eventType?: string;
      issue?: { id?: string };
    } | null;
    const result = { attempted: 0, failed: 0 };
    if (
      input?.eventType !== "avi:jira:updated:issue" ||
      typeof input.issue?.id !== "string" ||
      !/^\d+$/.test(input.issue.id)
    )
      return result;
    const issue = input.issue.id;
    const changed = `ari:cloud:jira:${cloudId}:issue/${issue}`;
    let registrations: ExchangeRegistration[];
    try {
      registrations = await deps.registrations(cloudId, changed);
    } catch (error) {
      return { ...result, lookupFailure: { issue, error } };
    }
    for (const registration of registrations) {
      if (registration.cloudId !== cloudId || registration.document !== changed)
        continue;
      result.attempted++;
      try {
        if ("error" in (await deps.republish(registration))) result.failed++;
      } catch {
        result.failed++;
      }
    }
    return result;
  };
}
