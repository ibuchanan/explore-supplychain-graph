import { randomUUID } from "node:crypto";
import { kvs } from "@forge/kvs";
import { err, ok } from "@forge-ahead/errors";
import {
  type CommandContext,
  hasProjectAdminPermission,
} from "../adapters/jira/jira";
import { logger } from "../logging/logging";
import {
  activePeer,
  outgoingConnectionLimit,
  pageConnections,
  readLifecycle,
} from "../peer-connection/connection-storage";
import type { Commands } from "../rpc/generated/contract";
import { enqueueRetry } from "./retry-queue";

type BugSharingRoute = {
  connectionId: string;
  accountId: string;
  revision: string;
};
const routeKey = (cloudId: string, projectId: string) =>
  `bug-sharing:v1:${cloudId}:${projectId}`;

export const readBugSharingRoute = (cloudId: string, projectId: string) =>
  kvs.get<BugSharingRoute>(routeKey(cloudId, projectId));

export const bugSharing = {
  async set(
    { projectId, connectionId }: Commands["bugSharing.set"]["params"],
    context: CommandContext,
  ) {
    if (!(await hasProjectAdminPermission(projectId, context)))
      return err("forbidden");
    const { cloudId } = context.installation;
    try {
      if (connectionId === null) {
        await kvs.delete(routeKey(cloudId, projectId));
      } else {
        const record = (await readLifecycle(connectionId))?.payload.record;
        if (!activePeer(record, connectionId, "outgoing"))
          return err("connection-unavailable");
        const revision = randomUUID();
        await kvs.set(routeKey(cloudId, projectId), {
          connectionId,
          accountId: context.principal.accountId,
          revision,
        } satisfies BugSharingRoute);
        await enqueueRetry({
          kind: "bug-sharing-backfill",
          projectId,
          revision,
        });
      }
      return ok({ projectId, connectionId });
    } catch {
      return err("storage-unavailable");
    }
  },
  async get(
    { projectId }: Commands["bugSharing.get"]["params"],
    context: CommandContext,
  ) {
    if (!(await hasProjectAdminPermission(projectId, context)))
      return err("forbidden");
    try {
      const route = await readBugSharingRoute(
        context.installation.cloudId,
        projectId,
      );
      const connections: Commands["bugSharing.get"]["result"]["connections"] =
        [];
      let cursor: string | undefined;
      do {
        const page = await pageConnections(50, cursor);
        const records = await Promise.all(
          page.results.map(
            async ({ value }) =>
              (await readLifecycle(value.connectionId))?.payload.record,
          ),
        );
        for (const record of records) {
          if (record && activePeer(record, record.connectionId, "outgoing"))
            connections.push({
              connectionId: record.connectionId,
              destinationCloudId: record.peer.cloudId,
            });
        }
        cursor = page.nextCursor;
      } while (cursor);
      // Invitation enforces the limit, but concurrent invitations can pass it
      // together. Offer the first Connectors in storage order and say so.
      if (connections.length > outgoingConnectionLimit) {
        connections.length = outgoingConnectionLimit;
        try {
          logger.warn(
            { reason: "connection-limit", limit: outgoingConnectionLimit },
            "workdown.bug-sharing",
          );
        } catch {
          // Operational logging must not affect Bug-sharing settings.
        }
      }
      return ok({
        projectId,
        connectionId: route?.connectionId ?? null,
        connections,
      });
    } catch {
      return err("storage-unavailable");
    }
  },
};
