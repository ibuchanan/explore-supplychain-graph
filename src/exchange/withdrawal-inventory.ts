import { Filter, FilterConditions, kvs } from "@forge/kvs";
import type { Result } from "@forge-ahead/errors";
import { graphExternalId } from "../publication/publication";
import { baseKey, entity, entityName, type Stored } from "./exchange-entity";
import { retainedMetadata } from "./retained-metadata";
import { type Binding, exchangeDocumentKey } from "./retained-state";
import { classifyFailure, type IngestionFailure } from "./retry";
import {
  type ResolvedWithdrawalPosition,
  type StageStep,
  type WithdrawalPosition,
  withdrawalPositionAt,
} from "./withdrawal-stage";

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

// Keep the resolved head if lookup fails, and the next position if cleanup fails.
export async function withdrawalStageStep(
  connection: string,
  stage: "storage" | "twg",
  position: Readonly<WithdrawalPosition>,
  removeObject: (
    connector: string,
    externalId: string,
  ) => Promise<Result<void, IngestionFailure>>,
): Promise<StageStep> {
  let resolved = position;
  let next: ResolvedWithdrawalPosition | undefined;
  try {
    if (resolved.kind === "not-started")
      resolved = withdrawalPositionAt(await withdrawalHead(connection));
    if (resolved.kind === "exhausted")
      return { resolved, next: resolved, didWork: false };
    const { cursor, connectorIndex } = resolved;
    const item = await withdrawalItem(cursor);
    if (!item)
      return { resolved, didWork: false, failure: { kind: "unknown" } };
    const following = withdrawalPositionAt(item.next);
    if (stage === "storage") {
      next = following;
      await removeRetainedDestination(cursor);
      return { resolved, next, didWork: true };
    }

    const targets = Object.entries(item.graph ?? {}).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    const target = targets[connectorIndex];
    next =
      targets.length > connectorIndex + 1
        ? withdrawalPositionAt(cursor, connectorIndex + 1)
        : following;
    if (!target) return { resolved, next, didWork: false };
    const [connector, unresolved] = target;
    const deletion = await removeObject(connector, item.externalId);
    if ("error" in deletion)
      return { resolved, next, didWork: false, failure: deletion.error };
    // An acknowledged delete cannot settle an unresolved ingestion write.
    return unresolved > 0
      ? { resolved, next, didWork: true, failure: { kind: "unknown" } }
      : { resolved, next, didWork: true };
  } catch (error) {
    return {
      resolved,
      ...(next && { next }),
      didWork: false,
      failure: classifyFailure(error),
    };
  }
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
