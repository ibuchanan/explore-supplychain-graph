import { randomUUID } from "node:crypto";
import { Filter, FilterConditions, kvs } from "@forge/kvs";
import { type DeliveryFence, fenceTransaction } from "./delivery-receipts";
import { baseKey, entity, entityName, type Stored } from "./exchange-entity";
import { type InventoryItem, itemKey } from "./withdrawal-inventory";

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

// A begin journals a write before dispatch and only while the delivery fence
// holds. Only a positive acknowledgment completes it; completion can run after
// revocation, so it never checks the fence or changes lifecycle or content.
export type GraphWrite =
  | { operation: "begin"; fence: DeliveryFence; retainedRevision?: string }
  | { operation: "complete"; fence?: never };

export async function recordGraphWrite(
  key: string,
  connector: string,
  write: GraphWrite,
) {
  const inventoryKey = itemKey(baseKey(key));
  const policy = graphWritePolicy[write.operation];
  for (let remaining = policy.attempts; remaining > 0; remaining--) {
    const stored = await entity().get(inventoryKey);
    if (!stored) throw { kind: "unknown" };
    const item = stored.payload as InventoryItem;
    const graph = adjustGraphCount(item.graph, connector, policy.adjust);
    const revision = randomUUID();
    const tx = kvs.transact();
    if (write.operation === "begin") {
      fenceTransaction(tx, write.fence);
      checkRetainedRevision(tx, key, write.retainedRevision);
    }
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
