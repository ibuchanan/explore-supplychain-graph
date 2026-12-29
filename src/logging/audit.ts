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

type AuditCallPath = NonNullable<CommandContext["callPath"]> | "peer";

export const audit: AuditPort = auditFor("web");

const siteAdminCommands = new Set(
  Object.entries(reviewedPolicy)
    .filter(
      ([, policy]) =>
        "authority" in policy && policy.authority.includes("jira:administer"),
    )
    .map(([method]) => method),
);

function humanRole({ data }: AuditEvent, callPath: AuditCallPath) {
  if (data.reason === "unavailable") return "unavailable";
  // Attempts and outcomes follow reviewed dispatch authorization.
  const admitted = ["allowed", "started", "succeeded", "failed"].includes(
    data.reason,
  );
  const requiresSiteAdmin =
    siteAdminCommands.has(data.method ?? "") ||
    (data.method === "workdown.export" && callPath === "web");
  return admitted && requiresSiteAdmin ? "site-admin" : "not-established";
}

function rpcAttribution(
  event: AuditEvent,
  callPath: AuditCallPath,
  connectionId?: string,
) {
  if (callPath === "peer" && connectionId)
    return attribution(callPath, peerActor(connectionId));
  const { accountId, reason } = event.data;
  if (callPath !== "peer" && accountId)
    return {
      ...attribution(callPath, {
        kind: "human",
        id: accountId,
        role: humanRole(event, callPath),
      }),
      accountId,
    };
  return attribution(
    callPath,
    ["invalid-credentials", "not-admin"].includes(reason)
      ? { kind: "unauthenticated", role: "not-applicable" }
      : undefined,
  );
}

const peerActor = (id: string) =>
  ({ kind: "peer-connection", id, role: "peer" }) as const;

export function auditFor(
  callPath: AuditCallPath,
  connectionId?: string,
): AuditPort {
  return {
    source: "urn:workdown:audit",
    identity: runtimeIdentity,
    // Human adapters call this only after verifying the Jira identity.
    accountId: ({ accountId }) => (callPath === "peer" ? "" : accountId),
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
          ...rpcAttribution(event, callPath, connectionId),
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

export const humanActor = (
  { principal }: CommandContext,
  role: "site-admin" | "project-admin" | "not-established" = "not-established",
): Actor | undefined =>
  principal.accountId
    ? { kind: "human", id: principal.accountId, role }
    : undefined;

function authenticationMechanism(callPath?: AuditCallPath, actor?: Actor) {
  if (actor?.kind === "system") return "not-applicable";
  if (callPath === "peer" && actor?.kind === "peer-connection")
    return "peer-connection";
  if (actor?.kind === "human") {
    if (callPath === "web") return "jira-basic";
    if (callPath === "resolver" || callPath === "action")
      return "forge-session";
  }
  return "unavailable";
}

const readOnlyCommands = new Set([
  ...resourceFreeCommands,
  "workdown.export",
  "document.get",
  "exchange.status",
  "publication.status",
  "webhooks.get",
  "bugSharing.get",
]);

function commandChange(method?: string) {
  return readOnlyCommands.has(method ?? "") ? "not-applicable" : "unavailable";
}

function attribution(callPath?: AuditCallPath, actor?: Actor) {
  return {
    ...(callPath ? { callPath } : {}),
    actor: actor ?? { kind: "unavailable", role: "unavailable" },
    networkOrigin: actor?.kind === "system" ? "not-applicable" : "unavailable",
    authenticationMechanism: authenticationMechanism(callPath, actor),
  };
}

export function publishResourceAudit(
  method: ResourceAudit["method"],
  target: ResourceAudit["target"],
  callPath?: AuditCallPath,
  actor?: Actor,
) {
  return publishDomainAudit(
    "com.workdown.resource.resolved",
    randomUUID(),
    Date.now(),
    {
      method,
      target,
      ...attribution(callPath, actor),
      changeSummary: commandChange(method),
    },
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
  actor?: Actor,
) {
  return publishResourceAudit(
    method,
    {
      kind: "peer-connection",
      location: direction === "incoming" ? "peer-source" : "peer-destination",
      connectionId,
    },
    callPath,
    callPath === "peer" ? peerActor(connectionId) : actor,
  );
}

export function publishConnectionAudit(
  outcome: "invitation-created" | "completed",
  connection: { connectionId: string; direction: "incoming" | "outgoing" },
  committedAt: number,
  callPath?: AuditCallPath,
  actor?: Actor,
) {
  const verifiedActor =
    callPath === "peer" ? peerActor(connection.connectionId) : actor;
  return publishDomainAudit(
    `com.workdown.connection.${outcome}`,
    `connection-${outcome}-${connection.connectionId}`,
    committedAt,
    {
      connectionId: connection.connectionId,
      direction: connection.direction,
      ...attribution(callPath, verifiedActor),
      changeSummary:
        outcome === "completed"
          ? "readiness-confirmed"
          : "pending-invitation-created",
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
