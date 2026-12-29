import api, { assumeTrustedRoute } from "@forge/api";
import { createAction, type ForgeActionOptions } from "@forge-ahead/rpc/forge";
import {
  assertJiraRelativePath,
  type CommandContext,
} from "../adapters/jira/jira";
import { countJiraRequest, withJiraBudget } from "../adapters/jira/jira-budget";
import { userJiraReader } from "../adapters/jira/jira-user-reader";
import { auditFor } from "../logging/audit";
import { commandObservation } from "../logging/command-observation";
import { loggedReader, options } from "./index";

type ActionOptions = ForgeActionOptions<
  CommandContext,
  CommandContext["installation"]
>;

export function bindAction(
  method: string,
  installation: ActionOptions["installation"],
  present: NonNullable<ActionOptions["present"]>,
) {
  const invoke = createAction(method, {
    ...options,
    installation,
    asUser() {
      const client = api.asUser();
      return {
        async requestJira(path, init) {
          const prefix = "/rest/api/3/";
          if (!path.startsWith(prefix))
            throw new TypeError("Unsupported Jira path");
          assertJiraRelativePath(path.slice(prefix.length));
          countJiraRequest();
          const response = await client.requestJira(assumeTrustedRoute(path), {
            method: "GET",
            redirect: "error",
            headers: { Accept: "application/json" },
            signal: init.signal ?? AbortSignal.timeout(10_000),
          });
          return response as unknown as Response;
        },
      };
    },
    wrap: loggedReader,
    context: (installation, { accountId }, callPath) => ({
      installation,
      principal: { accountId, authorization: userJiraReader() },
      callPath,
    }),
    audit: auditFor({ callPath: "action" }),
    observe: commandObservation,
    present,
  });
  return (payload: unknown, context: unknown) =>
    withJiraBudget(() => invoke(payload, context));
}
