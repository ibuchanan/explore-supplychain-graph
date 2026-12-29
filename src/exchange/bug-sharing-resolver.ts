import Resolver from "@forge/resolver";
import { authenticate, installation } from "../adapters/jira/jira";
import { withJiraBudget } from "../adapters/jira/jira-budget";
import { userJiraReader } from "../adapters/jira/jira-user-reader";
import { resolverAudit } from "../logging/audit";
import { invokeCommand } from "../rpc";

export function createBugSharingResolver(invoke: typeof invokeCommand) {
  const resolver = new Resolver();
  for (const method of ["bugSharing.get", "bugSharing.set"] as const) {
    resolver.define(method, ({ context, payload }) =>
      withJiraBudget(async () => {
        try {
          const site = installation({
            installContext: context["installContext"],
          });
          const accountId: unknown = context["accountId"];
          const projectId: unknown = context["extension"]?.project?.id;
          if (
            !site ||
            site.cloudId !== context["cloudId"] ||
            typeof accountId !== "string" ||
            !accountId ||
            typeof projectId !== "string"
          )
            return { ok: false, code: -32001 };
          const verified = await authenticate(userJiraReader(), site);
          if (
            verified.kind !== "authenticated" ||
            verified.principal.accountId !== accountId
          )
            return {
              ok: false,
              code: verified.kind === "unavailable" ? -32603 : -32001,
            };
          const params =
            method === "bugSharing.get"
              ? { projectId }
              : { projectId, connectionId: payload?.connectionId };
          const { principal, reader } = verified;
          const result = await invoke(
            method,
            params,
            { installation: site, principal },
            resolverAudit(site, principal),
            { reader, callPath: "resolver" },
          );
          return result.isOk()
            ? { ok: true, result: result.value }
            : { ok: false, code: result.error.code };
        } catch {
          return { ok: false, code: -32603 };
        }
      }),
    );
  }
  return resolver.getDefinitions();
}

export const handler = createBugSharingResolver(invokeCommand);
