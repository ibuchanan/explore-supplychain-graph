import { Filter, FilterConditions, kvs } from "@forge/kvs";
import { baseKey, entity, entityName, type Stored } from "./exchange-entity";
import { addToWithdrawalInventory } from "./withdrawal-inventory";

export type DeliveryFence = { connection: string; revision: string };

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
export function fenceTransaction(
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
export function addReceipt(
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
