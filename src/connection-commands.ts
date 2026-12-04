import { randomBytes, randomUUID } from "node:crypto";
import { getAppContext, webTrigger } from "@forge/api";
import { err, ok } from "@forge-ahead/errors";
import {
  openConnectionCursor,
  sealConnectionCursor,
} from "./connection-cursor";
import {
  type ConnectionRecord,
  insertConnection,
  inspectConnection,
  pageConnections,
  readLifecycle,
} from "./connection-storage";
import type { Commands } from "./generated/contract";
import { authenticateAdmin, type CommandContext } from "./jira";
import {
  acceptPeer,
  isForgeEndpoint,
  localDescriptor,
  revokePeer,
} from "./peer-handshake";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const invitationLifetime = 86_400_000;

function binding(context: CommandContext) {
  const runtime = getAppContext();
  const local = {
    appId: runtime.appAri.appId,
    installationId: runtime.installationAri.installationId,
    environmentId: runtime.environmentAri.environmentId,
    cloudId: context.installation.cloudId,
  };
  if (
    !Object.values(local).every((id) => typeof id === "string" && uuid.test(id))
  )
    throw new Error("Unavailable installation identity");
  if (
    runtime.installation &&
    (runtime.installation.ari.installationId !== local.installationId ||
      !runtime.installation.contexts.some(
        ({ cloudId }) => cloudId === local.cloudId,
      ))
  )
    throw new Error("Conflicting installation identity");
  return local;
}

export async function authorized(context: CommandContext): Promise<boolean> {
  try {
    const result = await authenticateAdmin(
      context.principal.authorization,
      context.installation,
    );
    return (
      result.kind === "authenticated" &&
      result.principal.accountId === context.principal.accountId
    );
  } catch {
    return false;
  }
}

const unknownWithdrawalStage = {
  state: "unknown",
  lastFailure: null,
  nextAttemptAt: null,
} as const;

function summary(
  record: ConnectionRecord,
): Commands["connections.import"]["result"] {
  const {
    connectionId,
    direction,
    state,
    peer,
    invitationExpiresAt,
    credentialGeneration,
    acceptanceProgress,
    readiness,
    revocationNotification,
  } = record;
  return {
    connectionId,
    direction,
    state,
    invitationExpiresAt,
    peer: {
      cloudId: peer.cloudId,
      environmentId: peer.environmentId,
      ...(peer.installationId === undefined
        ? {}
        : { installationId: peer.installationId }),
    },
    ...(state === "pending"
      ? { invitationExpired: Date.now() >= Date.parse(invitationExpiresAt) }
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

export const connectionCommands = {
  async revoke(
    { connectionId }: Commands["connections.revoke"]["params"],
    context: CommandContext,
  ) {
    if (!(await authorized(context))) return err("forbidden");
    let local: ReturnType<typeof binding>;
    try {
      local = binding(context);
    } catch {
      return err("connection-binding-unavailable");
    }
    if (connectionId === "development-loopback")
      return err("connection-unavailable");
    try {
      const before = await readLifecycle(connectionId);
      if (before?.payload.record.connectionId !== connectionId)
        return err("connection-unavailable");
      return ok(summary(await revokePeer(before, local)));
    } catch {
      return err("storage-unavailable");
    }
  },
  async accept(
    { connectionId }: Commands["connections.accept"]["params"],
    context: CommandContext,
  ) {
    if (!(await authorized(context))) return err("forbidden");
    let local: ReturnType<typeof binding>;
    try {
      local = binding(context);
    } catch {
      return err("connection-binding-unavailable");
    }
    try {
      const lifecycle = await readLifecycle(connectionId);
      const record = lifecycle?.payload.record;
      if (
        record?.connectionId !== connectionId ||
        record.direction !== "incoming" ||
        record.state === "revoked" ||
        record.readiness === "confirmed"
      )
        return err("invitation-rejected");
      let destination: Awaited<ReturnType<typeof localDescriptor>>;
      try {
        destination = await localDescriptor(local);
      } catch {
        return err("connection-binding-unavailable");
      }
      if (!lifecycle) return err("invitation-rejected");
      const result = await acceptPeer(lifecycle, destination);
      return result.error ? err(result.error) : ok(summary(result.record));
    } catch {
      return err("storage-unavailable");
    }
  },

  async list(
    params: Commands["connections.list"]["params"],
    context: CommandContext,
  ) {
    if (!(await authorized(context))) return err("forbidden");
    let local: string;
    try {
      local = JSON.stringify(binding(context));
    } catch {
      return err("connection-binding-unavailable");
    }
    try {
      const continuation = params.cursor
        ? await openConnectionCursor(local, params.cursor)
        : undefined;
      if (
        params.cursor &&
        (!continuation ||
          (params.limit !== undefined && params.limit !== continuation.limit))
      )
        return err("invalid-params");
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
      return err("storage-unavailable");
    }
  },
  async import(
    { invitation }: Commands["connections.import"]["params"],
    context: CommandContext,
  ) {
    if (!(await authorized(context))) return err("forbidden");
    let local: ReturnType<typeof binding>;
    try {
      local = binding(context);
    } catch {
      return err("connection-binding-unavailable");
    }
    const {
      source,
      destination,
      connectionId,
      expiresAt,
      protocolVersion,
      bootstrapSecret,
    } = invitation;
    const now = Date.now();
    const expiry = Date.parse(expiresAt);
    if (
      destination.cloudId !== local.cloudId ||
      destination.environmentId !== local.environmentId ||
      source.cloudId === local.cloudId ||
      source.installationId === local.installationId ||
      source.appId !== local.appId ||
      protocolVersion !== 1 ||
      !Number.isFinite(expiry) ||
      new Date(expiry).toISOString() !== expiresAt ||
      expiry <= now ||
      expiry > now + invitationLifetime ||
      !isForgeEndpoint(source.peerEndpoint, source.installationId)
    )
      return err("invitation-rejected");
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
      return (await insertConnection(record, bootstrapSecret))
        ? ok(summary(record))
        : err("invitation-already-recorded");
    } catch {
      return err("storage-unavailable");
    }
  },
  async invite(
    { destination }: Commands["connections.invite"]["params"],
    context: CommandContext,
  ) {
    if (!(await authorized(context))) return err("forbidden");
    if (context.installation.cloudId === destination.cloudId)
      return err("invalid-params");
    let source: Commands["connections.invite"]["result"]["source"];
    try {
      const local = binding(context);
      const peerEndpoint = await webTrigger.getUrl("workdown-peer");
      if (!isForgeEndpoint(peerEndpoint, local.installationId))
        return err("connection-binding-unavailable");
      source = { ...local, peerEndpoint };
    } catch {
      return err("connection-binding-unavailable");
    }
    const bundle = {
      connectionId: randomUUID(),
      source,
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
      return created ? ok(bundle) : err("storage-unavailable");
    } catch {
      return err("storage-unavailable");
    }
  },
};
