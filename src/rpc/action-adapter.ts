import { randomUUID } from "node:crypto";
import api, { assumeTrustedRoute } from "@forge/api";
import { withLogContext } from "@forge-ahead/logging";
import { createAction, type ForgeActionOptions } from "@forge-ahead/rpc/forge";
import {
  assertJiraRelativePath,
  type CommandContext,
} from "../adapters/jira/jira";
import { countJiraRequest, withJiraBudget } from "../adapters/jira/jira-budget";
import { userJiraReader } from "../adapters/jira/jira-user-reader";
import { audit } from "../logging/audit";
import { logCommandObservation } from "../logging/command-observation";
import { withOperationalLogs } from "../logging/logging";
import { loggedReader, options } from "./index";

type ActionOptions = ForgeActionOptions<
  CommandContext,
  CommandContext["installation"]
>;

export function bindAction(
  method: string,
  operation: "scout" | "automation",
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
    audit: {
      ...audit,
      publish: (event) => audit.publish(event),
      accountId: ({ accountId }) => accountId,
    },
    observe: { observers: [logCommandObservation] },
    present,
  });
  return (payload: unknown, context: unknown) =>
    withOperationalLogs(() =>
      withLogContext({ operation, requestId: randomUUID() }, () =>
        withJiraBudget(() => invoke(payload, context)),
      ),
    );
}
