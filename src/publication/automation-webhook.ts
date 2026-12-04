import { fetch } from "@forge/api";
import { kvs } from "@forge/kvs";
import { err, ok } from "@forge-ahead/errors";
import type { CommandContext } from "../adapters/jira/jira";
import { authorized } from "../peer-connection/connection-commands";
import { readLifecycle } from "../peer-connection/connection-storage";
import type { PublicationNotification } from "../exchange";
import { uuid } from "../peer-connection/peer-wire";
import type { NotificationResult } from "./publication";
import { classifyFailure } from "../retry";
import type { Commands } from "../rpc/generated/contract";
import { inputValidators } from "../rpc/generated/validators.js";

type Configuration = NonNullable<
  Commands["webhooks.set"]["params"]["configuration"]
>;
const key = (connection: string) => `automation-webhook:v1:${connection}`;
const eligible = async (connection: string) => {
  // Reject invalid storage keys without querying KVS or exposing key errors.
  if (connection.length !== 36 || !uuid.test(connection)) return false;
  const record = (await readLifecycle(connection))?.payload.record;
  return (
    record?.connectionId === connection &&
    record.state === "active" &&
    record.direction === "incoming"
  );
};

export async function notifyAutomation({
  params: { connection, loopback, document, updateSequenceNumber },
}: PublicationNotification): Promise<NotificationResult> {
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
    if (!(await authorized(context))) return err("forbidden");
    try {
      if (!(await eligible(connection))) return err("connection-unavailable");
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
    if (!(await authorized(context))) return err("forbidden");
    try {
      if (!(await eligible(connection))) return err("connection-unavailable");
      if (configuration === null) await kvs.deleteSecret(key(connection));
      else await kvs.setSecret(key(connection), configuration);
      return ok({ connection, configured: configuration !== null });
    } catch {
      return err("storage-unavailable");
    }
  },
};
