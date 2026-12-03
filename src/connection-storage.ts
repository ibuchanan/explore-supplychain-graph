import { kvs, WhereConditions } from "@forge/kvs";
import type { Commands } from "./generated/contract";

type Summary = Commands["connections.import"]["result"];
export type ConnectionRecord = Omit<Summary, "invitationExpired"> & {
  peerEndpoint?: string;
};

const connectionPrefix = "peer-connection:v1:";
const createOnly = { keyPolicy: "FAIL_IF_EXISTS" } as const;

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
