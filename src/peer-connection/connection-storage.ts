import { randomUUID } from "node:crypto";
import { Filter, FilterConditions, kvs, WhereConditions } from "@forge/kvs";
import type { Commands } from "../rpc/generated/contract";
import {
  connectionPhase,
  holdsOutgoingConnectionSlot,
} from "./connection-phase";

type Summary = Commands["connections.import"]["result"];
export type ConnectionRecord = Omit<Summary, "invitationExpired" | "phase"> & {
  peerEndpoint?: string;
  withdrawalTracked?: boolean;
};

type ConnectionSnapshot = Pick<
  ConnectionRecord,
  "connectionId" | "direction" | "peer" | "invitationExpiresAt"
>;

const connectionPrefix = "peer-connection:v1:";
const createOnly = { keyPolicy: "FAIL_IF_EXISTS" } as const;

type Receipt = { operationId: string; digest: string; committedAt: number };
type Phase = {
  operationId: string;
  startedAt: number;
  sends: number;
  digest: string;
};
export type Lifecycle = {
  revision: string;
  payload: {
    record: ConnectionRecord;
    accept?: Phase;
    ready?: Phase;
    accepted?: Receipt;
    readied?: Receipt;
    completedAt?: number;
    refused?: boolean;
    revokedAt?: number;
    revocation?: Pick<Phase, "operationId" | "sends">;
    revocationReceipt?: Receipt;
    withdrawalProgress?: Partial<
      Record<
        "storage" | "twg",
        {
          cursor?: string | null;
          connectorIndex?: number;
          attempts: number;
          didWork?: boolean;
          failure?: NonNullable<Summary["withdrawal"]>["twg"];
        }
      >
    >;
  };
};
export const activePeer = (
  lifecycle: Lifecycle | undefined,
  connection: string,
  direction: "incoming" | "outgoing",
  now: number,
): lifecycle is Lifecycle =>
  lifecycle !== undefined &&
  lifecycle.payload.record.connectionId === connection &&
  lifecycle.payload.record.direction === direction &&
  connectionPhase(lifecycle, now).name === "ready";

const lifecycle = () => kvs.entity<Lifecycle>("peer-lifecycle");

export async function readLifecycle(
  connectionId: string,
): Promise<Lifecycle | undefined> {
  const current = await lifecycle().get(connectionId);
  if (current) return current;
  const record = await kvs.get<ConnectionRecord>(
    `${connectionPrefix}${connectionId}`,
  );
  return record && { revision: "", payload: { record } };
}

export async function writeLifecycle(
  before: Lifecycle,
  payload: Lifecycle["payload"],
) {
  const { connectionId } = before.payload.record;
  const revision = randomUUID();
  const conditions = new Filter<Lifecycle>().and(
    "revision",
    before.revision
      ? FilterConditions.equalTo(before.revision)
      : FilterConditions.notExists(),
  );
  try {
    await kvs
      .transact()
      .set(
        connectionId,
        { revision, payload },
        { entityName: "peer-lifecycle", conditions },
      )
      .execute();
    return { revision, payload };
  } catch (error) {
    if ((await lifecycle().get(connectionId))?.revision === revision)
      return { revision, payload };
    throw error;
  }
}

/** The lifecycle behind a listed record; the plain record if none exists yet. */
export async function inspectConnection(
  initial: ConnectionSnapshot,
): Promise<Lifecycle> {
  const current = await lifecycle().get(initial.connectionId);
  if (current) return current;
  // Older plain records can carry state; preserve it for inspection.
  const storedState = "state" in initial ? initial.state : undefined;
  const state =
    storedState === "active" || storedState === "revoked"
      ? storedState
      : "pending";
  return { revision: "", payload: { record: { ...initial, state } } };
}

export const readPeerSecret = <T>(id: string, key: string) =>
  kvs.getSecret<T>(`${connectionPrefix}${id}:${key}`);
export const deletePeerSecret = (id: string, key: string) =>
  kvs.deleteSecret(`${connectionPrefix}${id}:${key}`);
export async function removeBootstrap(id: string) {
  try {
    await deletePeerSecret(id, "bootstrap");
  } catch {
    /* Explicit application expiry and storage TTL still bound use. */
  }
}

export async function storePeerSecret<
  T extends string | { request: string; response: string },
>(id: string, key: string, value: T, seconds?: number) {
  const storageKey = `${connectionPrefix}${id}:${key}`;
  try {
    await kvs.setSecret(storageKey, value, {
      ...createOnly,
      ...(seconds ? { ttl: { unit: "SECONDS", value: seconds } } : {}),
    });
    return value;
  } catch (error) {
    const existing = await kvs.getSecret<T>(storageKey);
    if (existing !== undefined) return existing;
    throw error;
  }
}

export async function claimPeerNonce(id: string, nonce: string) {
  await kvs.set(`peer-nonce:v1:${id}:${nonce}`, true, {
    ...createOnly,
    ttl: { unit: "SECONDS", value: 601 },
  });
}

export async function pageConnections(limit: number, cursor?: string) {
  const query = kvs
    .query()
    .where("key", WhereConditions.beginsWith(connectionPrefix))
    .limit(limit);
  return (cursor ? query.cursor(cursor) : query).getMany<ConnectionSnapshot>();
}

export async function* connectionPages(limit: number) {
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await pageConnections(limit, cursor);
    yield page.results;
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor))
      throw Object.assign(new Error("Repeated registry cursor"), {
        kind: "validation",
      });
    if (cursor) seen.add(cursor);
  } while (cursor);
}

/**
 * The most outgoing Peer Connections a site may hold at once. Bug sharing
 * offers every active one as a Connector choice, and that list is bounded.
 * See ADR 0004.
 */
export const outgoingConnectionLimit = 10;

/**
 * Whether the site already holds `outgoingConnectionLimit` outgoing Peer
 * Connections that are active or can still become active: an expired pending
 * invitation can no longer be accepted, so it does not count. Concurrent
 * invitations can each pass this check, so it bounds rather than guarantees.
 */
export async function outgoingConnectionLimitReached(now: number) {
  let held = 0;
  for await (const rows of connectionPages(50)) {
    const lifecycles = await Promise.all(
      rows.map(({ value }) => inspectConnection(value)),
    );
    for (const lifecycle of lifecycles) {
      if (holdsOutgoingConnectionSlot(lifecycle, now)) held++;
    }
    if (held >= outgoingConnectionLimit) return true;
  }
  return false;
}

export async function insertConnection(
  record: ConnectionRecord,
  secret: string,
) {
  const key = `${connectionPrefix}${record.connectionId}`;
  if (await kvs.get(key)) return false;
  try {
    // Claim this ID without ever overwriting another invocation's credential.
    // A stranded claim is not a Connection and expires; do not delete after an
    // uncertain write, since the accompanying record may already be durable.
    await kvs.setSecret(`${key}:bootstrap`, secret, {
      ...createOnly,
      ttl: {
        unit: "SECONDS",
        value: Math.max(
          1,
          Math.ceil(
            (Date.parse(record.invitationExpiresAt) - Date.now()) / 1000,
          ),
        ),
      },
    });
    await kvs.set(key, record, createOnly);
    return true;
  } catch (error) {
    if (await kvs.get(key)) return false;
    throw error;
  }
}
