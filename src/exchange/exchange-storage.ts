import { randomUUID } from "node:crypto";
import { Filter, FilterConditions, kvs } from "@forge/kvs";
import { addReceipt, fenceTransaction } from "./delivery-receipts";
import { baseKey, entity, entityName, type Stored } from "./exchange-entity";
import {
  decodeChunks,
  encodeChunks,
  retainedMetadata,
  storedPublication,
} from "./retained-metadata";
import type {
  ExchangeKey,
  ExchangeRole,
  ExchangeStore,
  ProgressFor,
  RetainedDocument,
} from "./retained-state";
import { addToWithdrawalInventory } from "./withdrawal-inventory";

const snapshotFields = ["version", "publication", "revision"] as const;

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

// The storage boundary: only writes typed by this key's role produced the row.
const progressFor = <Role extends ExchangeRole>(
  row: Stored,
  _key: ExchangeKey<Role>,
) => retainedMetadata(row) as ProgressFor<Role>;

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
        ...progressFor(before, key),
        workdown: Buffer.concat(bytes).toString("utf8"),
      };
    }
    throw new Error("Concurrent read unavailable");
  },
  async readProgress(key) {
    const row = await entity().get(baseKey(key));
    return row && progressFor(row, key);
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
      if (current?.revision === revision) return true;
      if (current && writeWasSuperseded(current, previous, publication))
        return false;
      throw error;
    }
  },
};
