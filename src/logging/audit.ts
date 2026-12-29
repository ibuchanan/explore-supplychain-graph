import { randomUUID } from "node:crypto";
import type { WebtriggerOptions } from "@forge-ahead/rpc/webtrigger";
import type {
  CommandContext,
  Installation,
  Principal,
} from "../adapters/jira/jira";
import type { Commands } from "../rpc/generated/contract";
import {
  isReadOnly,
  requiresSiteAdmin,
  verifiedRole,
} from "../rpc/command-policy";
import { reviewedPolicy } from "../rpc/generated/reviewed-policy";
import { persistEvent, runtimeIdentity } from "./log-events";
import { withTimeout } from "./with-timeout";

type AuditPort = NonNullable<
  WebtriggerOptions<
    CommandContext,
    unknown,
    Installation,
    Pick<Principal, "accountId">
  >["audit"]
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

/**
 * Who caused an audited change: a Command caller, an authenticated peer, or
 * nobody known, when a record is replayed after its original caller is gone.
 */
type PeerOrigin = { callPath: "peer"; connectionId: string };
type AuditOrigin = CommandContext | PeerOrigin | typeof replayOrigin;
type RpcOrigin = { callPath: "web" | "resolver" | "action" } | PeerOrigin;

export const peerOrigin = (connectionId: string): PeerOrigin => ({
  callPath: "peer",
  connectionId,
});

export const replayOrigin = { callPath: "replay" } as const;

export const audit: AuditPort = auditFor({ callPath: "web" });

function dispatchRole({ data }: AuditEvent, callPath: RpcOrigin["callPath"]) {
  if (data.reason === "unavailable") return "unavailable";
  // Attempts and outcomes follow reviewed dispatch authorization.
  const admitted = ["allowed", "started", "succeeded", "failed"].includes(
    data.reason,
  );
  return admitted && requiresSiteAdmin(data.method ?? "", callPath)
    ? "site-admin"
    : "not-established";
}

function rpcAttribution(event: AuditEvent, origin: RpcOrigin) {
  if (origin.callPath === "peer")
    return attribution(origin.callPath, peerActor(origin.connectionId));
  const { accountId, reason } = event.data;
  if (accountId)
    return {
      ...attribution(origin.callPath, {
        kind: "human",
        id: accountId,
        role: dispatchRole(event, origin.callPath),
      }),
      accountId,
    };
  return attribution(
    origin.callPath,
    ["invalid-credentials", "not-admin"].includes(reason)
      ? { kind: "unauthenticated", role: "not-applicable" }
      : undefined,
  );
}

const peerActor = (id: string) =>
  ({ kind: "peer-connection", id, role: "peer" }) as const;

export function auditFor(origin: RpcOrigin): AuditPort {
  return {
    source: "urn:workdown:audit",
    identity: runtimeIdentity,
    // Human adapters call this only after verifying the Jira identity.
    accountId: ({ accountId }) => (origin.callPath === "peer" ? "" : accountId),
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
          correlationId: event.data.correlationId,
          reason: event.data.reason,
          ...rpcAttribution(event, origin),
          changeSummary: commandChange(event.data.method),
          ...(event.data.method ? { method: event.data.method } : {}),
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

type Actor = NonNullable<ResourceAudit["actor"]>;

/** How each call path authenticates a human; other paths have no human. */
const humanMechanism: Partial<
  Record<AuditOrigin["callPath"], "jira-basic" | "forge-session">
> = { web: "jira-basic", resolver: "forge-session", action: "forge-session" };

function authenticationMechanism(
  callPath: AuditOrigin["callPath"],
  actor?: Actor,
) {
  switch (actor?.kind) {
    case "system":
      return "not-applicable";
    case "peer-connection":
      return callPath === "peer" ? "peer-connection" : "unavailable";
    case "human":
      return humanMechanism[callPath] ?? "unavailable";
    default:
      return "unavailable";
  }
}

const commandChange = (method?: string) =>
  isReadOnly(method) ? "not-applicable" : "unavailable";

function attribution(callPath: AuditOrigin["callPath"], actor?: Actor) {
  return {
    // Event-driven and replayed work has no caller entry point to record.
    ...(callPath !== "event" && callPath !== "replay" && { callPath }),
    actor: actor ?? { kind: "unavailable", role: "unavailable" },
    networkOrigin: actor?.kind === "system" ? "not-applicable" : "unavailable",
    authenticationMechanism: authenticationMechanism(callPath, actor),
  };
}

/** Attribute a change that `method` made, with the role its path verified. */
function originAttribution(origin: AuditOrigin, method: string) {
  if (origin.callPath === "replay") return attribution(origin.callPath);
  if (origin.callPath === "peer")
    return attribution(origin.callPath, peerActor(origin.connectionId));
  const { accountId } = origin.principal;
  return attribution(
    origin.callPath,
    accountId
      ? {
          kind: "human",
          id: accountId,
          role: verifiedRole(method, origin.callPath),
        }
      : undefined,
  );
}

export function publishResourceAudit(
  origin: AuditOrigin,
  method: ResourceAudit["method"],
  target: ResourceAudit["target"],
) {
  return publishDomainAudit(
    "com.workdown.resource.resolved",
    randomUUID(),
    Date.now(),
    {
      method,
      target,
      ...originAttribution(origin, method),
      changeSummary: commandChange(method),
    },
  );
}

export function publishPeerTarget(
  origin: AuditOrigin,
  method:
    | "connections.import"
    | "connections.revoke"
    | "webhooks.get"
    | "webhooks.set",
  {
    connectionId,
    direction,
  }: { connectionId: string; direction: "incoming" | "outgoing" },
) {
  return publishResourceAudit(origin, method, {
    kind: "peer-connection",
    location: direction === "incoming" ? "peer-source" : "peer-destination",
    connectionId,
  });
}

const connectionChange = {
  "invitation-created": {
    method: "connections.invite",
    changeSummary: "pending-invitation-created",
  },
  completed: {
    method: "connections.accept",
    changeSummary: "readiness-confirmed",
  },
} as const;

export function publishConnectionAudit(
  origin: AuditOrigin,
  outcome: keyof typeof connectionChange,
  connection: { connectionId: string; direction: "incoming" | "outgoing" },
  committedAt: number,
) {
  const { method, changeSummary } = connectionChange[outcome];
  return publishDomainAudit(
    `com.workdown.connection.${outcome}`,
    `connection-${outcome}-${connection.connectionId}`,
    committedAt,
    {
      connectionId: connection.connectionId,
      direction: connection.direction,
      ...originAttribution(origin, method),
      changeSummary,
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
