import { randomBytes, randomUUID } from "node:crypto";
import { webTrigger } from "@forge/api";
import { err, ok } from "@forge-ahead/errors";
import { getLogContext } from "@forge-ahead/logging";
import {
  type CommandContext,
  type Installation,
  isSameSiteAdmin,
} from "../adapters/jira/jira";
import {
  humanActor,
  publishConnectionAudit,
  publishPeerTarget,
} from "../logging/audit";
import {
  connectionSetupLog,
  logger,
  type PeerEndpointIssue,
  type SetupDetail,
} from "../logging/logging";
import type { Commands } from "../rpc/generated/contract";
import { environmentType } from "../runtime-environment";
import {
  openConnectionCursor,
  sealConnectionCursor,
} from "./connection-cursor";
import { type ConnectionPhase, connectionPhase } from "./connection-phase";
import {
  type ConnectionRecord,
  insertConnection,
  inspectConnection,
  type Lifecycle,
  outgoingConnectionLimitReached,
  pageConnections,
  readLifecycle,
} from "./connection-storage";
import { acceptPeer } from "./handshake-outbound";
import {
  isForgeEndpoint,
  localDescriptor,
  peerEndpointHostname,
  peerEndpointIssue,
  type RuntimeBinding,
  runtimeBinding,
} from "./peer-endpoint";
import { revokePeer } from "./revocation";

const invitationLifetime = 86_400_000;

type Invitation = Commands["connections.import"]["params"]["invitation"];

/** Refuses a new invitation while the Source is at its outgoing limit. */
async function outgoingLimitRefusal() {
  try {
    if (!(await outgoingConnectionLimitReached(Date.now()))) return undefined;
  } catch {
    connectionSetupLog("invite", "failed", undefined, "storage");
    return err("storage-unavailable");
  }
  connectionSetupLog("invite", "refused", undefined, "connection-limit");
  return err("invalid-params");
}

// First matching reason wins; order puts the most actionable cause first.
function invitationRefusal(
  { source, destination, expiresAt, protocolVersion }: Invitation,
  local: RuntimeBinding,
  now: number,
) {
  if (
    source.cloudId === local.cloudId ||
    source.installationId === local.installationId
  )
    return "same-site";
  if (
    destination.cloudId !== local.cloudId ||
    destination.environmentId !== local.environmentId
  )
    return "destination-mismatch";
  const expiry = Date.parse(expiresAt);
  const canonical =
    Number.isFinite(expiry) && new Date(expiry).toISOString() === expiresAt;
  if (canonical && expiry <= now) return "expired";
  if (
    !canonical ||
    source.appId !== local.appId ||
    protocolVersion !== 1 ||
    expiry > now + invitationLifetime ||
    !isForgeEndpoint(source.peerEndpoint, source.installationId)
  )
    return "malformed";
  return undefined;
}

type SetupStage = "invite" | "import" | "accept-outbound";

function bindingFailure(detail: SetupDetail, stage?: SetupStage) {
  if (stage) connectionSetupLog(stage, "failed", undefined, "binding", detail);
  return err("connection-binding-unavailable");
}

function logPeerEndpointDiagnostic(
  endpoint: unknown,
  runtimeInstallationId: string,
  issue: PeerEndpointIssue,
) {
  try {
    if (environmentType() !== "DEVELOPMENT") return;

    const returnedHostname = peerEndpointHostname(endpoint);
    // Bypass Workdown's Operational log capture. Never emit the routing token.
    console.warn(
      JSON.stringify({
        event: "workdown.connection.peer-endpoint-diagnostic",
        requestId: getLogContext()["requestId"],
        issue,
        runtimeInstallationId,
        returnedHostname,
      }),
    );
  } catch {
    // Diagnostic logging must not affect the invitation result.
  }
}

function binding({ cloudId }: Installation, stage?: SetupStage) {
  try {
    const result = runtimeBinding(cloudId);
    return result.binding
      ? ok(result.binding)
      : bindingFailure(result.error, stage);
  } catch {
    return bindingFailure("runtime-context-unavailable", stage);
  }
}

async function authorizedBinding(context: CommandContext, stage?: SetupStage) {
  if (!(await isSameSiteAdmin(context))) {
    if (stage) connectionSetupLog(stage, "refused", undefined, "authorization");
    return err("forbidden");
  }
  return binding(context.installation, stage);
}

const unknownWithdrawalStage = {
  state: "unknown",
  lastFailure: null,
  nextAttemptAt: null,
} as const;

// Read the phase at the current time; an inconsistent phase is logged and
// falls back to the facts it carries, so the summary stays as it was.
function inspectPhase(lifecycle: Lifecycle): ConnectionPhase {
  const phase = connectionPhase(lifecycle, Date.now());
  if (phase.name === "inconsistent") {
    try {
      logger.warn(
        {
          connectionId: lifecycle.payload.record.connectionId,
          reason: phase.reason,
        },
        "workdown.connection.phase-inconsistent",
      );
    } catch {
      // Diagnostic logging must not affect the Connection summary.
    }
  }
  return phase;
}

type ReportedPhase = Commands["connections.import"]["result"]["phase"];

// An inconsistent record reports what its stored state alone implies, as the
// summary fields did before the phase was reported.
function reportedPhase(
  { state, direction, readiness, acceptanceProgress }: ConnectionRecord,
  phase: ConnectionPhase,
): ReportedPhase {
  if (phase.name !== "inconsistent") return phase.name;
  switch (state) {
    case "revoked":
      return "revoked";
    case "active":
      return readiness === "confirmed" ? "ready" : "readiness-pending";
    case "pending":
      if (phase.invitationExpired) return "invitation-expired";
      return direction === "incoming" && acceptanceProgress
        ? "acceptance-pending"
        : "invited";
  }
}

function summary(
  lifecycle: Lifecycle,
): Commands["connections.import"]["result"] {
  const phase = inspectPhase(lifecycle);
  const { record } = lifecycle.payload;
  const revocationNotification =
    "notification" in phase ? phase.notification : undefined;
  const {
    connectionId,
    direction,
    state,
    peer,
    invitationExpiresAt,
    credentialGeneration,
    acceptanceProgress,
    readiness,
  } = record;
  return {
    connectionId,
    direction,
    state,
    phase: reportedPhase(record, phase),
    invitationExpiresAt,
    peer: {
      cloudId: peer.cloudId,
      environmentId: peer.environmentId,
      ...(peer.installationId === undefined
        ? {}
        : { installationId: peer.installationId }),
    },
    ...(state === "pending"
      ? {
          invitationExpired:
            "invitationExpired" in phase && phase.invitationExpired,
        }
      : {}),
    ...(credentialGeneration === undefined ? {} : { credentialGeneration }),
    ...(state === "pending" && direction === "incoming" && acceptanceProgress
      ? { acceptanceProgress }
      : {}),
    ...(state === "active" && readiness ? { readiness } : {}),
    ...(state === "revoked" && direction === "incoming"
      ? {
          withdrawal: record.withdrawal ?? {
            storage: unknownWithdrawalStage,
            twg: unknownWithdrawalStage,
          },
        }
      : {}),
    ...(state === "revoked" && revocationNotification
      ? { revocationNotification }
      : {}),
  };
}

/** Call only after verifying the current caller is a Site Admin. */
export async function listConnectionsForVerifiedAdmin(
  params: Commands["connections.list"]["params"],
  installation: Installation,
) {
  const identity = binding(installation);
  if ("error" in identity) return err(identity.error);
  const local = JSON.stringify(identity.value);
  try {
    const continuation = params.cursor
      ? await openConnectionCursor(local, params.cursor)
      : undefined;
    if (
      params.cursor &&
      (!continuation ||
        (params.limit !== undefined && params.limit !== continuation.limit))
    )
      return err("invalid-params" as const);
    const limit = continuation?.limit ?? params.limit ?? 20;
    const page = await pageConnections(limit, continuation?.cursor);
    const next = page.nextCursor
      ? await sealConnectionCursor(local, limit, page.nextCursor)
      : undefined;
    return ok({
      connections: await Promise.all(
        page.results.map(async ({ value }) =>
          summary(await inspectConnection(value)),
        ),
      ),
      ...(next ? { nextCursor: next } : {}),
    });
  } catch {
    return err("storage-unavailable" as const);
  }
}

export const connectionCommands = {
  async revoke(
    { connectionId }: Commands["connections.revoke"]["params"],
    context: CommandContext,
  ) {
    const identity = await authorizedBinding(context);
    if ("error" in identity) return err(identity.error);
    const local = identity.value;
    if (connectionId === "development-loopback")
      return err("connection-unavailable");
    try {
      const before = await readLifecycle(connectionId);
      if (before?.payload.record.connectionId !== connectionId)
        return err("connection-unavailable");
      const revoked = await revokePeer(before, local);
      await publishPeerTarget(
        "connections.revoke",
        revoked.payload.record,
        context.callPath,
        humanActor(context, "site-admin"),
      );
      return ok(summary(revoked));
    } catch {
      return err("storage-unavailable");
    }
  },
  async accept(
    { connectionId }: Commands["connections.accept"]["params"],
    context: CommandContext,
  ) {
    const identity = await authorizedBinding(context, "accept-outbound");
    if ("error" in identity) return err(identity.error);
    const local = identity.value;
    try {
      const lifecycle = await readLifecycle(connectionId).catch(
        (error: unknown) => {
          connectionSetupLog("accept-outbound", "failed", undefined, "storage");
          throw error;
        },
      );
      const record = lifecycle?.payload.record;
      if (
        !lifecycle ||
        record?.connectionId !== connectionId ||
        record.direction !== "incoming" ||
        record.state === "revoked"
      ) {
        connectionSetupLog(
          "accept-outbound",
          "refused",
          undefined,
          "invitation",
        );
        return err("invitation-rejected");
      }
      if (record.readiness === "confirmed") {
        if (lifecycle.payload.completedAt !== undefined)
          await publishConnectionAudit(
            "completed",
            record,
            lifecycle.payload.completedAt,
          );
        connectionSetupLog(
          "ready-outbound",
          "refused",
          record.connectionId,
          "invitation",
        );
        return err("invitation-rejected");
      }
      let destination: Awaited<ReturnType<typeof localDescriptor>>;
      try {
        destination = await localDescriptor(local);
      } catch {
        connectionSetupLog(
          record.state === "active" ? "ready-outbound" : "accept-outbound",
          "failed",
          record.connectionId,
          "binding",
        );
        return err("connection-binding-unavailable");
      }
      const result = await acceptPeer(lifecycle, destination, context);
      return result.error ? err(result.error) : ok(summary(result.lifecycle));
    } catch {
      return err("storage-unavailable");
    }
  },

  async list(
    params: Commands["connections.list"]["params"],
    context: CommandContext,
  ) {
    if (!(await isSameSiteAdmin(context))) return err("forbidden");
    return listConnectionsForVerifiedAdmin(params, context.installation);
  },
  async import(
    { invitation }: Commands["connections.import"]["params"],
    context: CommandContext,
  ) {
    const identity = await authorizedBinding(context, "import");
    if ("error" in identity) return err(identity.error);
    const local = identity.value;
    const { source, connectionId, expiresAt, bootstrapSecret } = invitation;
    const refusal = invitationRefusal(invitation, local, Date.now());
    if (refusal) {
      connectionSetupLog("import", "refused", undefined, refusal);
      return err("invitation-rejected");
    }
    const record = {
      connectionId,
      direction: "incoming",
      state: "pending",
      peer: {
        cloudId: source.cloudId,
        environmentId: source.environmentId,
        installationId: source.installationId,
      },
      invitationExpiresAt: expiresAt,
      peerEndpoint: source.peerEndpoint,
      withdrawalTracked: true,
    } satisfies ConnectionRecord;
    try {
      if (!(await insertConnection(record, bootstrapSecret))) {
        connectionSetupLog("import", "refused", undefined, "already-recorded");
        return err("invitation-already-recorded");
      }
      await publishPeerTarget(
        "connections.import",
        record,
        context.callPath,
        humanActor(context, "site-admin"),
      );
      connectionSetupLog("import", "pending", record.connectionId);
      return ok(summary({ revision: "", payload: { record } }));
    } catch {
      connectionSetupLog("import", "failed", undefined, "storage");
      return err("storage-unavailable");
    }
  },
  async invite(
    { destination }: Commands["connections.invite"]["params"],
    context: CommandContext,
  ) {
    if (!(await isSameSiteAdmin(context))) {
      connectionSetupLog("invite", "refused", undefined, "authorization");
      return err("forbidden");
    }
    if (context.installation.cloudId === destination.cloudId) {
      connectionSetupLog("invite", "refused", undefined, "same-site");
      return err("invalid-params");
    }
    const identity = binding(context.installation, "invite");
    if ("error" in identity) return err(identity.error);
    const local = identity.value;
    const limitRefusal = await outgoingLimitRefusal();
    if (limitRefusal) return limitRefusal;
    let peerEndpoint: string;
    try {
      peerEndpoint = await webTrigger.getUrl("workdown-peer");
    } catch {
      return bindingFailure("peer-endpoint-lookup-failed", "invite");
    }
    const issue = peerEndpointIssue(peerEndpoint, local.installationId);
    if (issue) {
      connectionSetupLog(
        "invite",
        "failed",
        undefined,
        "binding",
        "peer-endpoint-invalid",
        undefined,
        issue,
      );
      logPeerEndpointDiagnostic(peerEndpoint, local.installationId, issue);
      return err("connection-binding-unavailable");
    }
    const bundle = {
      connectionId: randomUUID(),
      source: { ...local, peerEndpoint },
      destination,
      expiresAt: new Date(Date.now() + invitationLifetime).toISOString(),
      protocolVersion: 1,
      bootstrapSecret: randomBytes(32).toString("base64url"),
    };
    try {
      const created = await insertConnection(
        {
          connectionId: bundle.connectionId,
          state: "pending",
          direction: "outgoing",
          peer: destination,
          invitationExpiresAt: bundle.expiresAt,
        },
        bundle.bootstrapSecret,
      );
      if (!created) {
        connectionSetupLog("invite", "failed", undefined, "storage");
        return err("storage-unavailable");
      }
      await publishConnectionAudit(
        "invitation-created",
        { connectionId: bundle.connectionId, direction: "outgoing" },
        Date.now(),
        context.callPath,
        humanActor(context, "site-admin"),
      );
      connectionSetupLog("invite", "pending", bundle.connectionId);
      return ok(bundle);
    } catch {
      connectionSetupLog("invite", "failed", undefined, "storage");
      return err("storage-unavailable");
    }
  },
};
