import { randomUUID } from "node:crypto";
import { createAuditSession, type DispatchAudit } from "@forge-ahead/rpc";
import type { WebtriggerOptions } from "@forge-ahead/rpc/webtrigger";
import type {
  CommandContext,
  Installation,
  Principal,
} from "../adapters/jira/jira";
import { webPolicy } from "../rpc/generated/web-policy";
import { persistEvent, runtimeIdentity } from "./log-events";

const reasons = new Set([
  "authenticated",
  "invalid-credentials",
  "not-admin",
  "unavailable",
  "allowed",
  "denied",
  "unknown",
  "started",
  "succeeded",
  "failed",
]);
const phases = new Set([
  "authentication",
  "authorization",
  "attempt",
  "outcome",
]);
const bounded = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 200 &&
  [...value].every((character) => character >= " " && character !== "\x7f");

type AuditPort = NonNullable<
  WebtriggerOptions<CommandContext, unknown, Installation, Principal>["audit"]
>;
type AuditEvent = Parameters<AuditPort["publish"]>[0];

const creationCommands = new Set([
  "connections.invite",
  "connections.import",
  "connections.accept",
]);

function isGenericCreationSuccess({ type, data }: AuditEvent) {
  return (
    type === "com.forge-ahead.rpc.outcome" &&
    data.reason === "succeeded" &&
    creationCommands.has(data.method ?? "")
  );
}

export const audit: AuditPort = {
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
    const identity = runtimeIdentity();
    if (
      event.specversion !== "1.0" ||
      event.source !== "urn:workdown:audit" ||
      !/^com\.forge-ahead\.rpc\./.test(event.type) ||
      !phases.has(event.type.slice("com.forge-ahead.rpc.".length)) ||
      !/^[A-Za-z0-9-]{1,200}$/.test(event.id) ||
      !bounded(event.time) ||
      !Number.isFinite(Date.parse(event.time)) ||
      !bounded(event.data.correlationId) ||
      event.data.installationId !== identity.installationId ||
      event.data.environment !== identity.environment ||
      !reasons.has(event.data.reason) ||
      (event.data.method !== undefined &&
        !Object.hasOwn(webPolicy, event.data.method)) ||
      (event.data.accountId !== undefined && !bounded(event.data.accountId))
    )
      throw new Error("Invalid audit event");
    // These successful Commands are represented by domain outcomes instead.
    if (isGenericCreationSuccess(event)) return;
    const record: AuditEvent = {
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
        ...(event.data.method ? { method: event.data.method } : {}),
        ...(event.data.accountId ? { accountId: event.data.accountId } : {}),
      },
    };
    await persistEvent("audit", record);
  },
};

/** The attempt or outcome of a Command that a peer, not an admin, initiated. */
export const peerAuditEvent = (
  phase: "attempt" | "outcome",
  method: "connections.accept" | "connections.revoke",
  correlationId: string,
  reason: "started" | "succeeded",
): AuditEvent => ({
  specversion: "1.0",
  source: audit.source,
  id: randomUUID(),
  time: new Date().toISOString(),
  type: `com.forge-ahead.rpc.${phase}`,
  data: { ...runtimeIdentity(), method, correlationId, reason },
});

export async function publishConnectionAudit(
  outcome: "invitation-created" | "completed",
  connection: { connectionId: string; direction: "incoming" | "outgoing" },
  committedAt: number,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      persistEvent("audit", {
        specversion: "1.0",
        source: audit.source,
        id: `connection-${outcome}-${connection.connectionId}`,
        type: `com.workdown.connection.${outcome}`,
        time: new Date(committedAt).toISOString(),
        data: {
          ...runtimeIdentity(),
          connectionId: connection.connectionId,
          direction: connection.direction,
        },
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(Error("Audit write unconfirmed")),
          audit.timeoutMs,
        );
      }),
    ]);
  } catch {
    // The lifecycle is already committed; an uncertain audit write cannot undo it.
    audit.onFailure("outcome");
  } finally {
    clearTimeout(timer);
  }
}

// Native resolvers verify the caller against Jira before opening this session.
export function resolverAudit(site: Installation, principal: Principal) {
  return createAuditSession(
    { ...audit, accountId: (actor) => actor.accountId },
    site,
    principal,
  );
}

// The caller passes only an account ID verified against the Forge session.
export function bridgeAudit(
  installation: Installation,
  accountId: string,
): DispatchAudit {
  const correlationId = randomUUID();
  return {
    async emit(phase, reason, method) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          audit.publish({
            specversion: "1.0",
            id: randomUUID(),
            source: audit.source,
            type: `com.forge-ahead.rpc.${phase}`,
            time: new Date().toISOString(),
            data: {
              ...audit.identity(installation),
              correlationId,
              reason,
              accountId,
              ...(method ? { method } : {}),
            },
          }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("Audit timeout")),
              audit.timeoutMs,
            );
          }),
        ]);
        return true;
      } catch {
        audit.onFailure(phase);
        return false;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
