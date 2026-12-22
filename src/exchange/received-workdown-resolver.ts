import api, { route } from "@forge/api";
import Resolver from "@forge/resolver";
import { authenticate, installation } from "../adapters/jira/jira";
import { withJiraBudget } from "../adapters/jira/jira-budget";
import { exchange } from "../rpc";
import { inputValidators } from "../rpc/generated/validators.js";
import { readWorkdown } from "../workdown/workdown-validation";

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
        !inputValidators["document.get"](payload) ||
        payload.connection === "development-loopback"
      )
        return { state: "unavailable" } as const;

      const verified = await authenticate(
        (_path, signal) =>
          api.asUser().requestJira(route`/rest/api/3/myself`, { signal }),
        site,
      );
      if (verified.kind === "unavailable") return { state: "retry" } as const;
      if (
        verified.kind !== "authenticated" ||
        verified.principal.accountId !== accountId
      )
        return { state: "unavailable" } as const;

      const result = await exchange.get(payload, {
        installation: site,
        principal: verified.principal,
      });
      if ("error" in result) {
        if (result.error === "document-unavailable")
          return { state: "empty" } as const;
        if (
          result.error === "storage-unavailable" ||
          result.error === "internal-error"
        )
          return { state: "retry" } as const;
        return { state: "unavailable" } as const;
      }
      const parsed = readWorkdown(result.value.workdown);
      if (parsed?.metadata.work_type !== "Bug")
        return { state: "unavailable" } as const;

      const { title, resource, key, work_status, priority, updated_at } =
        parsed.metadata;
      const source = new URL(resource);
      return {
        state: "ready",
        ...result.value,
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

export const handler = resolver.getDefinitions();
