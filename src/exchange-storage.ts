import { createHash, randomUUID } from "node:crypto";
import { Filter, FilterConditions, kvs } from "@forge/kvs";
import { err, ok, type Result } from "@forge-ahead/errors";
import {
  type Binding,
  type ExchangeStore,
  exchangeDocumentKey,
  type RetainedDocument,
} from "./exchange/retained-state";
import { graphExternalId } from "./publication/publication";
import type { IngestionFailure } from "./retry";

export type DeliveryFence = { connection: string; revision: string };

type InventoryItem = {
  next: string | null;
  externalId: string;
  graph?: Record<string, number>;
};
const headKey = (connection: string) => `withdrawal-head:${connection}`;
const itemKey = (base: string) => `withdrawal-item:${base}`;
const withdrawalHead = async (connection: string) =>
  ((await entity().get(headKey(connection)))?.payload as string | undefined) ??
  null;
const withdrawalItem = async (base: string) =>
  (await entity().get(itemKey(base)))?.payload as InventoryItem | undefined;

export async function nextReplayDocument(binding: Binding, cursor?: string) {
  const base = cursor ?? (await withdrawalHead(binding.connection));
  if (!base) return;
  const item = await withdrawalItem(base);
  if (!item) return;
  const row = await entity().get(base);
  const record = row && retainedMetadata(row);
  return {
    next: item.next,
    document:
      record &&
      baseKey(exchangeDocumentKey("destination", binding, record.document)) ===
        base
        ? record.document
        : undefined,
  };
}

const graphWritePolicy = {
  begin: { attempts: 3, adjust: (count: number) => count + 1 },
  // Never replay an ambiguous decrement: that could resolve another write.
  complete: { attempts: 1, adjust: (count: number) => Math.max(0, count - 1) },
};

function adjustGraphCount(
  graph: InventoryItem["graph"],
  connector: string,
  adjust: (count: number) => number,
): NonNullable<InventoryItem["graph"]> {
  const counts = graph ?? {};
  const count = Object.hasOwn(counts, connector) ? (counts[connector] ?? 0) : 0;
  return { ...graph, [connector]: adjust(count) };
}

function checkRetainedRevision(
  tx: ReturnType<typeof kvs.transact>,
  key: string,
  revision?: string,
) {
  if (revision !== undefined)
    tx.check(baseKey(key), {
      entityName,
      conditions: new Filter<Stored>().and(
        "revision",
        FilterConditions.equalTo(revision),
      ),
    });
}

// Journal a write before dispatch. Only a positive acknowledgment resolves it.
// Completion can run after revocation, but never changes the lifecycle or content.
export async function recordGraphWrite(
  key: string,
  connector: string,
  fence?: DeliveryFence,
  retainedRevision?: string,
) {
  const inventoryKey = itemKey(baseKey(key));
  const policy = graphWritePolicy[fence ? "begin" : "complete"];
  for (let remaining = policy.attempts; remaining > 0; remaining--) {
    const stored = await entity().get(inventoryKey);
    if (!stored) throw { kind: "unknown" };
    const item = stored.payload as InventoryItem;
    const graph = adjustGraphCount(item.graph, connector, policy.adjust);
    const revision = randomUUID();
    const tx = kvs.transact();
    if (fence) fenceTransaction(tx, fence);
    checkRetainedRevision(tx, key, retainedRevision);
    try {
      await tx
        .set<Stored>(
          inventoryKey,
          {
            version: revision,
            payload: { ...item, graph },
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
      const latest = await entity().get(inventoryKey);
      if (latest?.version === revision) return;
      if (remaining === 1 || latest?.version === stored.version) throw error;
    }
  }
}

async function removeRetainedDestination(base: string) {
  const transaction = kvs.transact().delete(base, { entityName });
  for (let i = 0; i < 4; i++)
    transaction.delete(`${base}:${i}`, { entityName });
  await transaction.execute();
}

type WithdrawalPosition = { cursor: string | null; connectorIndex: number };
type WithdrawalTarget = {
  next: WithdrawalPosition;
  clean(): Promise<{
    outcome: Result<void, IngestionFailure>;
    didWork: boolean;
  }>;
};

// A checkpoint starts at the inventory head only once. Keep the resolved cursor
// even if reading or cleaning the target fails and the worker must retry.
export async function nextWithdrawalTarget(
  connection: string,
  stage: "storage" | "twg",
  checkpoint: { cursor?: string | null; connectorIndex?: number },
  removeObject: (
    connector: string,
    externalId: string,
  ) => Promise<Result<void, IngestionFailure>>,
): Promise<Result<WithdrawalTarget | null, IngestionFailure>> {
  if (checkpoint.cursor === undefined)
    checkpoint.cursor = await withdrawalHead(connection);
  const cursor = checkpoint.cursor;
  if (cursor === null) return ok(null);
  const item = await withdrawalItem(cursor);
  if (!item) return err({ kind: "unknown" });
  const next = { cursor: item.next, connectorIndex: 0 };
  if (stage === "storage")
    return ok({
      next,
      async clean() {
        await removeRetainedDestination(cursor);
        return { outcome: ok(undefined), didWork: true };
      },
    });

  const targets = Object.entries(item.graph ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const index = checkpoint.connectorIndex ?? 0;
  const target = targets[index];
  return ok({
    next:
      targets.length > index + 1 ? { cursor, connectorIndex: index + 1 } : next,
    async clean() {
      if (!target) return { outcome: ok(undefined), didWork: false };
      const [connector, unresolved] = target;
      const deletion = await removeObject(connector, item.externalId);
      if ("error" in deletion) return { outcome: deletion, didWork: false };
      // An acknowledged delete cannot settle an unresolved ingestion write.
      return {
        outcome: unresolved > 0 ? err({ kind: "unknown" }) : deletion,
        didWork: true,
      };
    },
  });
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
type PeerDeliveryReceipt = {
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
const storedPublication = (sequence?: number, pending?: boolean) =>
  sequence === undefined && pending === undefined
    ? undefined
    : publicationVersion(sequence, pending);
const entityName = "exchange-document";
const baseKey = (key: string) => createHash("sha256").update(key).digest("hex");
const entity = () => kvs.entity<Stored>(entityName);

const snapshotFields = ["version", "publication", "revision"] as const;
const optionalMetadata = [
  "publishedSequence",
  "graphProjection",
  "notificationPending",
  "delivery",
  "ingestion",
  "notification",
  "peerDelivery",
] as const;

function decodeChunks(
  chunks: (Stored | undefined)[],
  version: string,
): Buffer[] {
  return chunks.map((chunk) => {
    if (
      !chunk ||
      chunk.version !== version ||
      typeof chunk.payload !== "string"
    )
      throw new Error("Inconsistent retained document");
    return Buffer.from(chunk.payload, "base64");
  });
}

function retainedMetadata(row: Stored): Omit<RetainedDocument, "workdown"> {
  const updateSequenceNumber = Number(row.version);
  const { payload } = row;
  if (
    !Number.isSafeInteger(updateSequenceNumber) ||
    updateSequenceNumber < 1 ||
    !payload ||
    typeof payload !== "object" ||
    !("document" in payload) ||
    typeof payload.document !== "string"
  )
    throw new Error("Invalid retained metadata");
  const fields = payload as Record<string, unknown>;
  const { publishedSequence, notificationPending } = fields;
  const validSequence =
    publishedSequence === undefined ||
    (typeof publishedSequence === "number" &&
      Number.isSafeInteger(publishedSequence) &&
      publishedSequence >= 1 &&
      publishedSequence <= updateSequenceNumber);
  const validPending =
    notificationPending === undefined ||
    typeof notificationPending === "boolean";
  if (
    !validSequence ||
    !validPending ||
    (notificationPending === true && publishedSequence === undefined)
  )
    throw new Error("Invalid publication metadata");
  const expectedPublication = storedPublication(
    publishedSequence,
    notificationPending,
  );
  if (row.publication !== expectedPublication)
    throw new Error("Invalid publication metadata");
  return {
    document: payload.document,
    updateSequenceNumber,
    ...(row.revision ? { revision: row.revision } : {}),
    ...Object.fromEntries(
      optionalMetadata
        .filter((name) => name in payload)
        .map((name) => [name, fields[name]]),
    ),
  };
}

type PublicationGuard = NonNullable<
  Parameters<ExchangeStore["compareAndSet"]>[3]
>;

const matchStored = (value: string | undefined) =>
  value === undefined
    ? FilterConditions.notExists()
    : FilterConditions.equalTo(value);

function writeConditions(previous: number, guard?: PublicationGuard) {
  const version = new Filter<Stored>().and(
    "version",
    matchStored(previous === 0 ? undefined : String(previous)),
  );
  if (!guard) return version;
  const expected = [
    ["publication", storedPublication(guard.sequence, guard.pending)],
    ["revision", guard.revision],
  ] as const;
  return expected.reduce(
    (conditions, [field, value]) => conditions.and(field, matchStored(value)),
    version,
  );
}

function writeWasSuperseded(
  current: Omit<RetainedDocument, "workdown">,
  previous: number,
  guard?: PublicationGuard,
) {
  if (current.updateSequenceNumber > previous) return true;
  if (!guard) return false;
  return (
    current.publishedSequence !== guard.sequence ||
    current.notificationPending !== guard.pending ||
    current.revision !== guard.revision
  );
}

function encodeChunks(workdown: string | undefined) {
  if (workdown === undefined)
    throw new Error("Version change requires Workdown");
  const bytes = Buffer.from(workdown, "utf8");
  if (bytes.length > 262144) throw new Error("Document exceeds storage bound");
  return [0, 1, 2, 3].map((i) =>
    bytes.subarray(i * 65536, (i + 1) * 65536).toString("base64"),
  );
}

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
      if (!snapshotFields.every((name) => after?.[name] === before[name]))
        continue;
      const bytes = decodeChunks(chunks, before.version);
      return {
        ...retainedMetadata(before),
        workdown: Buffer.concat(bytes).toString("utf8"),
      };
    }
    throw new Error("Concurrent read unavailable");
  },
  async readProgress(key) {
    const row = await entity().get(baseKey(key));
    return row && retainedMetadata(row);
  },
  async compareAndSet(key, previous, value, publication, peer) {
    const base = baseKey(key);
    const version = String(value.updateSequenceNumber);
    const conditions = writeConditions(previous, publication);
    const stored = storedPublication(
      value.publishedSequence,
      value.notificationPending,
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
        ...(stored === undefined ? {} : { publication: stored }),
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
    // The same version means the same bytes: progress leaves the chunks alone.
    const chunks =
      previous === value.updateSequenceNumber
        ? []
        : encodeChunks(value.workdown);
    for (const [i, payload] of chunks.entries())
      transaction.set(`${base}:${i}`, { version, payload }, { entityName });
    try {
      await transaction.execute();
      return true;
    } catch (error) {
      // A timeout may have committed. Confirm through retained state, never
      // classify arbitrary SDK failures as conditional conflicts.
      const current = await this.readProgress(key);
      if (current && writeWasSuperseded(current, previous, publication))
        return false;
      throw error;
    }
  },
};
