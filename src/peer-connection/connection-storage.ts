import { randomUUID } from "node:crypto";
import { Filter, FilterConditions, kvs, WhereConditions } from "@forge/kvs";
import type { Commands } from "../rpc/generated/contract";

type Summary = Commands["connections.import"]["result"];
export type ConnectionRecord = Omit<Summary, "invitationExpired"> & {
  peerEndpoint?: string;
  withdrawalTracked?: boolean;
};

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
  record: ConnectionRecord | undefined,
  connection: string,
  direction: "incoming" | "outgoing",
) =>
  record?.connectionId === connection &&
  record.direction === direction &&
  record.state === "active" &&
  record.readiness === "confirmed" &&
  record.credentialGeneration === 1;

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

export const revocationWindowMs = 600_000;

export function inspectedRecord({ payload }: Lifecycle): ConnectionRecord {
  const { record, revokedAt } = payload;
  return record.revocationNotification === "pending" &&
    revokedAt !== undefined &&
    Date.now() >= revokedAt + revocationWindowMs
    ? { ...record, revocationNotification: "failed" }
    : record;
}

export async function inspectConnection(initial: ConnectionRecord) {
  const current = await lifecycle().get(initial.connectionId);
  return current ? inspectedRecord(current) : initial;
}

export const readPeerSecret = <T>(id: string, key: string) =>
  kvs.getSecret<T>(`${connectionPrefix}${id}:${key}`);
export const deletePeerSecret = (id: string, key: string) =>
  kvs.deleteSecret(`${connectionPrefix}${id}:${key}`);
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
  return (cursor ? query.cursor(cursor) : query).getMany<ConnectionRecord>();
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
