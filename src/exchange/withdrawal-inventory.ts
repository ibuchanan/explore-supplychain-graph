import { Filter, FilterConditions, kvs } from "@forge/kvs";
import { err, ok, type Result } from "@forge-ahead/errors";
import { graphExternalId } from "../publication/publication";
import { baseKey, entity, entityName, type Stored } from "./exchange-entity";
import { retainedMetadata } from "./retained-metadata";
import { type Binding, exchangeDocumentKey } from "./retained-state";
import type { IngestionFailure } from "./retry";

export type InventoryItem = {
  next: string | null;
  externalId: string;
  graph?: Record<string, number>;
};
export const itemKey = (base: string) => `withdrawal-item:${base}`;
const headKey = (connection: string) => `withdrawal-head:${connection}`;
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

export async function addToWithdrawalInventory(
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
