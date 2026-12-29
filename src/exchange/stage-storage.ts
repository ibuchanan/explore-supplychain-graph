import { backgroundLog } from "../logging/logging";
import type { DeliveryFence } from "./delivery-receipts";
import type { Stage } from "./retry";
import {
  commitRetainedSnapshot,
  type ExchangeKey,
  type ExchangeRole,
  type ExchangeStore,
  type ProgressFor,
} from "./retained-state";

export async function saveStage<Role extends ExchangeRole>(
  store: ExchangeStore,
  storageKey: ExchangeKey<Role>,
  record: ProgressFor<Role>,
  next: ProgressFor<Role>,
  fence?: DeliveryFence,
  diagnostic?: {
    stage: Stage;
    attempt?: number;
  },
) {
  try {
    const saved = await commitRetainedSnapshot(
      store,
      storageKey,
      record,
      next,
      fence ? { fence } : undefined,
    );
    if (!saved && diagnostic) {
      const { stage, ...fields } = diagnostic;
      backgroundLog(stage, "storage-conflict", fields);
    }
    return saved;
  } catch (error) {
    if (diagnostic) {
      const { stage, ...fields } = diagnostic;
      backgroundLog(stage, "storage-failed", fields);
    }
    throw error;
  }
}
