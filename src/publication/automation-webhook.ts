import { fetch } from "@forge/api";
import { kvs } from "@forge/kvs";
import { err, ok } from "@forge-ahead/errors";
import { type CommandContext, isSameSiteAdmin } from "../adapters/jira/jira";
import { classifyFailure } from "../exchange/retry";
import { humanActor, publishPeerTarget } from "../logging/audit";
import { logger } from "../logging/logging";
import {
  connectionPhase,
  isAccepted,
} from "../peer-connection/connection-phase";
import {
  type Lifecycle,
  readLifecycle,
} from "../peer-connection/connection-storage";
import { uuid } from "../peer-connection/peer-wire";
import type { Commands } from "../rpc/generated/contract";
import { inputValidators } from "../rpc/generated/validators.js";
import type { NotificationResult, PublicationEnvelope } from "./publication";

type Configuration = NonNullable<
  Commands["webhooks.set"]["params"]["configuration"]
>;
const key = (connection: string) => `automation-webhook:v1:${connection}`;

export async function retireAutomationCredential({
  connectionId: connection,
  direction,
  state,
}: Lifecycle["payload"]["record"]) {
  if (state !== "revoked" || direction !== "incoming") return;
  try {
    await kvs.deleteSecret(key(connection));
    logger.info(
      { connectionId: connection, outcome: "succeeded" },
      "workdown.automation.retirement",
    );
  } catch {
    logger.warn(
      { connectionId: connection, outcome: "failed" },
      "workdown.automation.retirement",
    );
  }
}
const eligible = async (connection: string) => {
  // Reject invalid storage keys without querying KVS or exposing key errors.
  if (connection.length !== 36 || !uuid.test(connection)) return false;
  const lifecycle = await readLifecycle(connection);
  if (
    lifecycle?.payload.record.connectionId !== connection ||
    lifecycle.payload.record.direction !== "incoming"
  )
    return false;
  // The Destination can prepare the webhook after acceptance, even while
  // the Source's readiness confirmation is still pending.
  return isAccepted(connectionPhase(lifecycle, Date.now()).name);
};

export async function notifyAutomation({
  params: { connection, loopback, document, updateSequenceNumber },
}: PublicationEnvelope): Promise<NotificationResult> {
  if (loopback || !(await eligible(connection))) return ok("disabled");
  const configuration = await kvs.getSecret<Configuration>(key(connection));
  if (configuration == null) return ok("disabled");
  if (!inputValidators["webhooks.set"]({ connection, configuration }))
    return err({ kind: "validation" });
  let response: Awaited<ReturnType<typeof fetch>>;
  try {
    response = await fetch(configuration.url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(4000),
      headers: {
        "Content-Type": "application/json",
        "X-Automation-Webhook-Token": configuration.webhookSecret,
      },
      body: JSON.stringify({ connection, document, updateSequenceNumber }),
    });
  } catch (error) {
    // Never propagate transport errors that may include request credentials.
    return err({ kind: classifyFailure(error).kind });
  }
  if (!response.ok) {
    const classified = classifyFailure(response);
    return err(
      classified.kind === "unknown" ? { kind: "validation" } : classified,
    );
  }
  return ok("delivered");
}

export const webhookCommands = {
  async get(
    { connection }: Commands["webhooks.get"]["params"],
    context: CommandContext,
  ) {
    if (!(await isSameSiteAdmin(context))) return err("forbidden");
    try {
      if (!(await eligible(connection))) return err("connection-unavailable");
      await publishPeerTarget(
        "webhooks.get",
        {
          connectionId: connection,
          direction: "incoming",
        },
        context.callPath,
        humanActor(context, "site-admin"),
      );
      const configuration = await kvs.getSecret<Configuration>(key(connection));
      return ok({ connection, configured: configuration != null });
    } catch {
      return err("storage-unavailable");
    }
  },
  async set(
    { connection, configuration }: Commands["webhooks.set"]["params"],
    context: CommandContext,
  ) {
    if (!(await isSameSiteAdmin(context))) return err("forbidden");
    try {
      if (!(await eligible(connection))) return err("connection-unavailable");
      await publishPeerTarget(
        "webhooks.set",
        {
          connectionId: connection,
          direction: "incoming",
        },
        context.callPath,
        humanActor(context, "site-admin"),
      );
      if (configuration === null) await kvs.deleteSecret(key(connection));
      else await kvs.setSecret(key(connection), configuration);
      return ok({ connection, configured: configuration !== null });
    } catch {
      return err("storage-unavailable");
    }
  },
};
