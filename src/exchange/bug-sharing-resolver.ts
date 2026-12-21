import { randomUUID } from "node:crypto";
import api, { assumeTrustedRoute } from "@forge/api";
import Resolver from "@forge/resolver";
import { createWebDispatcher } from "@forge-ahead/rpc";
import { authenticate, installation } from "../adapters/jira/jira";
import { withJiraBudget } from "../adapters/jira/jira-budget";
import { bridgeAudit } from "../logging/audit";
import { options } from "../rpc";

const resolver = new Resolver();
const dispatcher = createWebDispatcher(options, { requireAudit: true });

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
        const verified = await authenticate(
          (path, signal) =>
            api
              .asUser()
              .requestJira(assumeTrustedRoute(`/rest/api/3/${path}`), {
                headers: { Accept: "application/json" },
                signal,
              }),
          site,
        );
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
        const result = await dispatcher.dispatch(
          { jsonrpc: "2.0", id: randomUUID(), method, params },
          { installation: site, principal: verified.principal },
          bridgeAudit(site, accountId),
        );
        return "error" in result
          ? { ok: false, code: result.error.code }
          : { ok: true, result: result.result };
      } catch {
        return { ok: false, code: -32603 };
      }
    }),
  );
}

export const handler = resolver.getDefinitions();
