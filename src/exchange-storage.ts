import { createHash, randomUUID } from "node:crypto";
import { Filter, FilterConditions, kvs } from "@forge/kvs";
import type { ExchangeStore, RetainedDocument } from "./exchange";
import { graphExternalId } from "./publication/publication";

export type DeliveryFence = { connection: string; revision: string };

type InventoryItem = {
  next: string | null;
  externalId: string;
  graph?: Record<string, number>;
};
const headKey = (connection: string) => `withdrawal-head:${connection}`;
const itemKey = (base: string) => `withdrawal-item:${base}`;
export const withdrawalHead = async (connection: string) =>
  ((await entity().get(headKey(connection)))?.payload as string | undefined) ??
  null;
export const withdrawalItem = async (base: string) =>
  (await entity().get(itemKey(base)))?.payload as InventoryItem | undefined;

// Journal a write before dispatch. Only a positive acknowledgment resolves it.
// Completion can run after revocation, but never changes the lifecycle or content.
export async function recordGraphWrite(
  key: string,
  connector: string,
  fence?: DeliveryFence,
) {
  const base = baseKey(key);
  for (let attempt = 0; attempt < 3; attempt++) {
    const stored = await entity().get(itemKey(base));
    if (!stored) throw { kind: "unknown" };
    const item = stored.payload as InventoryItem;
    const count = Object.hasOwn(item.graph ?? {}, connector)
      ? (item.graph?.[connector] ?? 0)
      : 0;
    const revision = randomUUID();
    const tx = kvs.transact();
    if (fence) fenceTransaction(tx, fence);
    try {
      await tx
        .set<Stored>(
          itemKey(base),
          {
            version: revision,
            payload: {
              ...item,
              graph: {
                ...item.graph,
                [connector]: fence ? count + 1 : Math.max(0, count - 1),
              },
            },
          },
          {
            entityName,
            conditions: new Filter<Stored>().and(
              "version",
              FilterConditions.equalTo(stored.version),
            ),
          },
        )
        .execute();
      return;
    } catch (error) {
      const latest = await entity().get(itemKey(base));
      if (latest?.version === revision) return;
      // Never replay an ambiguous decrement: that could resolve another write.
      if (!fence || latest?.version === stored.version || attempt === 2)
        throw error;
    }
  }
}

export async function removeRetainedDestination(base: string) {
  const transaction = kvs.transact().delete(base, { entityName });
  for (let i = 0; i < 4; i++)
    transaction.delete(`${base}:${i}`, { entityName });
  await transaction.execute();
}

async function addToWithdrawalInventory(
  transaction: ReturnType<typeof kvs.transact>,
  connection: string,
  base: string,
  document: string,
) {
  if (await withdrawalItem(base)) return;
  const head = await entity().get(headKey(connection));
  transaction.set<Stored>(
    itemKey(base),
    {
      version: "1",
      payload: {
        next: head?.payload ?? null,
        externalId: graphExternalId(connection, document),
      },
    },
    {
      entityName,
      conditions: new Filter<Stored>().and(
        "version",
        FilterConditions.notExists(),
      ),
    },
  );
  transaction.set<Stored>(
    headKey(connection),
    { version: base, payload: base },
    {
      entityName,
      conditions: new Filter<Stored>().and(
        "version",
        head
          ? FilterConditions.equalTo(head.version)
          : FilterConditions.notExists(),
      ),
    },
  );
}
export type PeerDeliveryReceipt = {
  digest: string;
  sequence: number;
  expiresAt: number;
};
const receiptKey = (connection: string, operation: string) =>
  `peer-delivery:v1:${connection}:${operation}`;
export const readDeliveryReceipt = (connection: string, operation: string) =>
  entity()
    .get(receiptKey(connection, operation))
    .then((value) => value?.payload as PeerDeliveryReceipt | undefined);
function fenceTransaction(
  tx: ReturnType<typeof kvs.transact>,
  fence: DeliveryFence,
) {
  return tx.check(fence.connection, {
    entityName: "peer-lifecycle",
    conditions: new Filter<{ revision: string }>().and(
      "revision",
      FilterConditions.equalTo(fence.revision),
    ),
  });
}
function addReceipt(
  tx: ReturnType<typeof kvs.transact>,
  fence: DeliveryFence,
  operation: string,
  receipt: PeerDeliveryReceipt,
) {
  return tx.set<Stored>(
    receiptKey(fence.connection, operation),
    { version: "1", payload: receipt },
    {
      entityName,
      conditions: new Filter<Stored>().and(
        "version",
        FilterConditions.notExists(),
      ),
    },
    { ttl: { unit: "SECONDS", value: 87_000 } },
  );
}
export async function saveDeliveryReceipt(
  fence: DeliveryFence,
  operation: string,
  receipt: PeerDeliveryReceipt,
  key: string,
  revision: string,
  document: string,
) {
  const tx = fenceTransaction(kvs.transact(), fence);
  const base = baseKey(key);
  await addToWithdrawalInventory(tx, fence.connection, base, document);
  await addReceipt(tx, fence, operation, receipt)
    .check(baseKey(key), {
      entityName,
      conditions: new Filter<Stored>().and(
        "revision",
        FilterConditions.equalTo(revision),
      ),
    })
    .execute();
}

type Stored = {
  version: string;
  publication?: string;
  revision?: string;
  payload: unknown;
};
const publicationVersion = (sequence?: number, pending?: boolean) =>
  JSON.stringify([sequence ?? null, pending ?? null]);
const entityName = "exchange-document";
const baseKey = (key: string) => createHash("sha256").update(key).digest("hex");
const entity = () => kvs.entity<Stored>(entityName);

// One conditional transaction commits the version and all four bounded chunks.
// Re-read the version to fence chunk reads against a concurrent replacement.
export const exchangeStore: ExchangeStore = {
  async read(key) {
    const base = baseKey(key);
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await entity().get(base);
      if (!before) return undefined;
      const chunks = await Promise.all(
        [0, 1, 2, 3].map((i) => entity().get(`${base}:${i}`)),
      );
      const after = await entity().get(base);
      if (
        after?.version !== before.version ||
        after?.publication !== before.publication ||
        after?.revision !== before.revision
      )
        continue;
      if (
        chunks.some(
          (chunk) =>
            !chunk ||
            chunk.version !== before.version ||
            typeof chunk.payload !== "string",
        )
      )
        throw new Error("Inconsistent retained document");
      const updateSequenceNumber = Number(before.version);
      if (
        !Number.isSafeInteger(updateSequenceNumber) ||
        updateSequenceNumber < 1 ||
        !before.payload ||
        typeof before.payload !== "object" ||
        !("document" in before.payload) ||
        typeof before.payload.document !== "string"
      )
        throw new Error("Invalid retained metadata");
      const publishedSequence =
        "publishedSequence" in before.payload
          ? before.payload.publishedSequence
          : undefined;
      const notificationPending =
        "notificationPending" in before.payload
          ? before.payload.notificationPending
          : undefined;
      if (
        (publishedSequence !== undefined &&
          (typeof publishedSequence !== "number" ||
            !Number.isSafeInteger(publishedSequence) ||
            publishedSequence < 1 ||
            publishedSequence > updateSequenceNumber)) ||
        (notificationPending !== undefined &&
          typeof notificationPending !== "boolean") ||
        (notificationPending === true && publishedSequence === undefined) ||
        before.publication !==
          (publishedSequence === undefined && notificationPending === undefined
            ? undefined
            : publicationVersion(
                publishedSequence as number | undefined,
                notificationPending as boolean | undefined,
              ))
      )
        throw new Error("Invalid publication metadata");
      return {
        document: before.payload.document,
        updateSequenceNumber,
        ...("publishedSequence" in before.payload
          ? { publishedSequence: before.payload.publishedSequence as number }
          : {}),
        ...("notificationPending" in before.payload
          ? {
              notificationPending: before.payload
                .notificationPending as boolean,
            }
          : {}),
        ...(before.revision ? { revision: before.revision } : {}),
        ...Object.fromEntries(
          ["delivery", "ingestion", "notification", "peerDelivery"]
            .filter((name) => name in (before.payload as object))
            .map((name) => [
              name,
              (before.payload as Record<string, unknown>)[name],
            ]),
        ),
        workdown: Buffer.concat(
          chunks.map((chunk) =>
            Buffer.from(chunk?.payload as string, "base64"),
          ),
        ).toString("utf8"),
      };
    }
    throw new Error("Concurrent read unavailable");
  },
  async compareAndSet(
    key,
    previous,
    value: RetainedDocument,
    publication,
    peer,
  ) {
    const base = baseKey(key);
    const version = String(value.updateSequenceNumber);
    const conditions = new Filter<Stored>().and(
      "version",
      previous === 0
        ? FilterConditions.notExists()
        : FilterConditions.equalTo(String(previous)),
    );
    if (publication)
      conditions.and(
        "publication",
        publication.sequence === undefined && publication.pending === undefined
          ? FilterConditions.notExists()
          : FilterConditions.equalTo(
              publicationVersion(publication.sequence, publication.pending),
            ),
      );
    if (publication)
      conditions.and(
        "revision",
        publication.revision === undefined
          ? FilterConditions.notExists()
          : FilterConditions.equalTo(publication.revision),
      );
    const revision = randomUUID();
    const {
      workdown: _workdown,
      updateSequenceNumber: _sequence,
      revision: _revision,
      ...metadata
    } = value;
    const transaction = kvs.transact().set(
      base,
      {
        version,
        revision,
        ...(value.publishedSequence === undefined &&
        value.notificationPending === undefined
          ? {}
          : {
              publication: publicationVersion(
                value.publishedSequence,
                value.notificationPending,
              ),
            }),
        payload: metadata,
      },
      { entityName, conditions },
    );
    if (peer) {
      fenceTransaction(transaction, peer.fence);
      if (peer.operationId && peer.receipt) {
        addReceipt(transaction, peer.fence, peer.operationId, peer.receipt);
        await addToWithdrawalInventory(
          transaction,
          peer.fence.connection,
          base,
          value.document,
        );
      }
    }
    const bytes = Buffer.from(value.workdown, "utf8");
    if (bytes.length > 262144)
      throw new Error("Document exceeds storage bound");
    for (let i = 0; i < 4; i++)
      transaction.set(
        `${base}:${i}`,
        {
          version,
          payload: bytes
            .subarray(i * 65536, (i + 1) * 65536)
            .toString("base64"),
        },
        { entityName },
      );
    try {
      await transaction.execute();
      return true;
    } catch (error) {
      // A timeout may have committed. Confirm through retained state, never
      // classify arbitrary SDK failures as conditional conflicts.
      const current = await this.read(key);
      if (
        current &&
        (current.updateSequenceNumber > previous ||
          (publication &&
            (current.publishedSequence !== publication.sequence ||
              current.notificationPending !== publication.pending ||
              current.revision !== publication.revision)))
      )
        return false;
      throw error;
    }
  },
};
