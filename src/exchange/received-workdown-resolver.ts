import Resolver from "@forge/resolver";
import { authenticate, installation } from "../adapters/jira/jira";
import { withJiraBudget } from "../adapters/jira/jira-budget";
import { userJiraReader } from "../adapters/jira/jira-user-reader";
import { resolverAudit } from "../logging/audit";
import { invokeCommand } from "../rpc";
import type { Commands } from "../rpc/generated/contract";
import { inputValidators } from "../rpc/generated/validators.js";
import { readWorkdown } from "../workdown/workdown-validation";

const method = "document.get";

export function createReceivedWorkdownResolver(invoke: typeof invokeCommand) {
  const resolver = new Resolver();
  resolver.define("readReceivedBug", ({ context, payload }) =>
    withJiraBudget(async () => {
      try {
        const site = installation(context);
        const { cloudId, accountId } = context;
        if (
          !site ||
          site.cloudId !== cloudId ||
          typeof accountId !== "string" ||
          !accountId ||
          !inputValidators[method](payload) ||
          payload.connection === "development-loopback"
        )
          return { state: "unavailable" } as const;

        const verified = await authenticate(userJiraReader(), site);
        if (verified.kind === "unavailable") return { state: "retry" } as const;
        if (
          verified.kind !== "authenticated" ||
          verified.principal.accountId !== accountId
        )
          return { state: "unavailable" } as const;

        const { principal } = verified;
        const result = await invoke(
          method,
          payload,
          { installation: site, principal },
          resolverAudit(site, principal),
          { callPath: "resolver" },
        );
        if (!result.isOk()) {
          if (result.error.code === -32013) return { state: "empty" } as const;
          if (result.error.code === -32012 || result.error.code === -32603)
            return { state: "retry" } as const;
          return { state: "unavailable" } as const;
        }
        const retained = result.value as Commands[typeof method]["result"];
        const parsed = readWorkdown(retained.workdown);
        if (parsed?.metadata.work_type !== "Bug")
          return { state: "unavailable" } as const;

        const { title, resource, key, work_status, priority, updated_at } =
          parsed.metadata;
        const source = new URL(resource);
        return {
          state: "ready",
          ...retained,
          title,
          sourceUrl:
            source.protocol === "https:" && !source.username && !source.password
              ? source.href
              : undefined,
          key,
          status: work_status?.name,
          priority,
          updatedAt: updated_at,
          description: parsed.body
            .slice(
              parsed.body.indexOf("\n## Description\n\n") +
                "\n## Description\n\n".length,
            )
            .trim(),
        } as const;
      } catch {
        return { state: "retry" } as const;
      }
    }),
  );
  return resolver.getDefinitions();
}

export const handler = createReceivedWorkdownResolver(invokeCommand);
