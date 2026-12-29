import { randomUUID } from "node:crypto";
import type { WebtriggerOptions } from "@forge-ahead/rpc/webtrigger";
import type {
  CommandContext,
  Installation,
  Principal,
} from "../adapters/jira/jira";
import type { Commands } from "../rpc/generated/contract";
import { reviewedPolicy } from "../rpc/generated/reviewed-policy";
import { persistEvent, runtimeIdentity } from "./log-events";
import { withTimeout } from "./with-timeout";

type AuditPort = NonNullable<
  WebtriggerOptions<CommandContext, unknown, Installation, Principal>["audit"]
>;
type AuditEvent = Parameters<AuditPort["publish"]>[0];

const creationCommands = new Set([
  "connections.invite",
  "connections.import",
  "connections.accept",
]);

const resourceFreeCommands = new Set([
  "rpc.discover",
  "docs.read",
  "logs.list",
  "connections.list",
]);

function isGenericCreationSuccess({ type, data }: AuditEvent) {
  return (
    type === "com.forge-ahead.rpc.outcome" &&
    data.reason === "succeeded" &&
    creationCommands.has(data.method ?? "")
  );
}

type AuditCallPath = NonNullable<CommandContext["callPath"]> | "peer";

export const audit: AuditPort = auditFor("web");

export function auditFor(callPath: AuditCallPath): AuditPort {
  return {
    source: "urn:workdown:audit",
    identity: runtimeIdentity,
    // Only Jira-token admission currently establishes a human web caller.
    accountId: (principal) =>
      typeof principal.authorization === "string" &&
      /^Basic [A-Za-z0-9+/]+={0,2}$/.test(principal.authorization)
        ? principal.accountId
        : "",
    timeoutMs: 1000,
    onFailure: () => {},
    async publish(event) {
      if (
        event.data.method !== undefined &&
        !Object.hasOwn(reviewedPolicy, event.data.method)
      )
        throw new Error("Invalid audit event");
      // These successful Commands are represented by domain outcomes instead.
      if (isGenericCreationSuccess(event)) return;
      const record = {
        specversion: event.specversion,
        id: event.id,
        source: event.source,
        type: event.type,
        time: event.time,
        data: {
          installationId: event.data.installationId,
          environment: event.data.environment,
          callPath,
          correlationId: event.data.correlationId,
          reason: event.data.reason,
          ...(event.data.method ? { method: event.data.method } : {}),
          ...(event.data.accountId ? { accountId: event.data.accountId } : {}),
          target: {
            kind:
              event.type === "com.forge-ahead.rpc.authentication" ||
              resourceFreeCommands.has(event.data.method ?? "")
                ? "not-applicable"
                : "unresolved",
          },
        },
      };
      await persistEvent("audit", record);
    },
  };
}

/** The attempt or outcome of a Command that a peer, not an admin, initiated. */
export const peerAuditEvent = (
  phase: "attempt" | "outcome",
  method: "connections.accept" | "connections.revoke",
  correlationId: string,
): AuditEvent => {
  const envelope = {
    specversion: "1.0" as const,
    source: audit.source,
    id: randomUUID(),
    time: new Date().toISOString(),
  };
  const data = { ...runtimeIdentity(), method, correlationId };
  return phase === "attempt"
    ? {
        ...envelope,
        type: "com.forge-ahead.rpc.attempt",
        data: { ...data, reason: "started" },
      }
    : {
        ...envelope,
        type: "com.forge-ahead.rpc.outcome",
        data: { ...data, reason: "succeeded" },
      };
};

type ResourceAudit = Extract<
  Commands["logs.list"]["result"]["events"][number],
  { type: "com.workdown.resource.resolved" }
>["data"];

export function publishResourceAudit(
  method: ResourceAudit["method"],
  target: ResourceAudit["target"],
  callPath?: AuditCallPath,
) {
  return publishDomainAudit(
    "com.workdown.resource.resolved",
    randomUUID(),
    Date.now(),
    { method, target, ...(callPath ? { callPath } : {}) },
  );
}

export function publishPeerTarget(
  method:
    | "connections.import"
    | "connections.revoke"
    | "webhooks.get"
    | "webhooks.set",
  {
    connectionId,
    direction,
  }: { connectionId: string; direction: "incoming" | "outgoing" },
  callPath?: AuditCallPath,
) {
  return publishResourceAudit(
    method,
    {
      kind: "peer-connection",
      location: direction === "incoming" ? "peer-source" : "peer-destination",
      connectionId,
    },
    callPath,
  );
}

export function publishConnectionAudit(
  outcome: "invitation-created" | "completed",
  connection: { connectionId: string; direction: "incoming" | "outgoing" },
  committedAt: number,
  callPath?: AuditCallPath,
) {
  return publishDomainAudit(
    `com.workdown.connection.${outcome}`,
    `connection-${outcome}-${connection.connectionId}`,
    committedAt,
    {
      connectionId: connection.connectionId,
      direction: connection.direction,
      ...(callPath ? { callPath } : {}),
    },
  );
}

async function publishDomainAudit(
  type: string,
  id: string,
  occurredAt: number,
  data: object,
) {
  try {
    await withTimeout(
      persistEvent("audit", {
        specversion: "1.0",
        source: audit.source,
        id,
        type,
        time: new Date(occurredAt).toISOString(),
        data: { ...runtimeIdentity(), ...data },
      }),
      audit.timeoutMs,
    );
  } catch {
    // This supplementary record does not replace the required attempt gate.
    audit.onFailure("outcome");
  }
}
