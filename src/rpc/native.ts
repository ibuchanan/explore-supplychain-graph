import { randomUUID } from "node:crypto";
import { withLogContext } from "@forge-ahead/logging";
import type { ObservationGate } from "@forge-ahead/rpc/webtrigger";
import type { CommandContext, Installation } from "../adapters/jira/jira";
import { countJiraRequest, withJiraBudget } from "../adapters/jira/jira-budget";
import { userJiraReader } from "../adapters/jira/jira-user-reader";
import { auditFor } from "../logging/audit";
import {
  commandObservation,
  logCommandRefusal,
} from "../logging/command-observation";
import { withOperationalLogs } from "../logging/logging";
import { loggedReader, options } from "./index";

const jiraPlatformPath = "/rest/api/3/";

/** Read Jira as the current Forge caller, inside the invocation's budget. */
function forgeUserJira() {
  const read = userJiraReader();
  return {
    async requestJira(path: string, init: RequestInit) {
      if (!path.startsWith(jiraPlatformPath))
        throw new TypeError("Unsupported Jira path");
      countJiraRequest();
      const response = await read(
        path.slice(jiraPlatformPath.length),
        init.signal ?? AbortSignal.timeout(10_000),
      );
      return response as unknown as Response;
    },
  };
}

/**
 * Options shared by the Forge-native entry points. Forge has already verified
 * the caller, so Commands read Jira with the caller's own session.
 */
export function nativeOptions<Path extends "resolver" | "action">(
  callPath: Path,
) {
  return {
    ...options,
    asUser: forgeUserJira,
    wrap: loggedReader,
    context: (
      installation: Installation,
      { accountId }: { accountId: string },
      path: Path,
    ): CommandContext => ({
      installation,
      principal: { accountId, authorization: userJiraReader() },
      callPath: path,
    }),
    audit: auditFor({ callPath }),
    observe: commandObservation,
  };
}

/** Give one native invocation its request ID, stored logs, and Jira budget. */
export const withCommandInvocation = <T>(
  operation: "resolver" | "scout" | "automation",
  run: () => T,
) =>
  withOperationalLogs(() =>
    withLogContext({ operation, requestId: randomUUID() }, () =>
      withJiraBudget(run),
    ),
  );

/** A native entry point's own reason to refuse a call before dispatch. */
type Refusal = { gate: ObservationGate; code: number };

export const refusal = (gate: ObservationGate, code = -32001): Refusal => ({
  gate,
  code,
});

/**
 * Run an entry point's checks before dispatch, before any Jira read, and
 * observe a refusal the way the library observes its own.
 */
export function refuseBeforeDispatch(
  callPath: "resolver" | "action",
  method: string,
  check: () => Refusal | undefined,
) {
  const startedAt = performance.now();
  const refused = check();
  if (refused)
    logCommandRefusal(callPath, method, refused.gate, startedAt, refused.code);
  return refused;
}

/** Native entry points serve only real Peer Connections. */
export const requestsLoopback = (payload: unknown) =>
  !!payload &&
  typeof payload === "object" &&
  "connection" in payload &&
  payload.connection === "development-loopback";

/** Resolver error replies, in the library's `{ error }` response shape. */
export const resolverError = {
  forbidden: { error: { code: -32001, message: "Forbidden" } },
  identityUnavailable: {
    error: { code: -32002, message: "Identity verification unavailable" },
  },
  internal: { error: { code: -32603, message: "Internal error" } },
} as const;
