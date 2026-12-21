import {
  commitRetainedSnapshot,
  type ExchangeStore,
  type RetainedProgress,
} from "./retained-state";

export async function saveStage(
  store: ExchangeStore,
  storageKey: string,
  record: RetainedProgress,
  next: RetainedProgress,
  fence?: { connection: string; revision: string },
) {
  return commitRetainedSnapshot(
    store,
    storageKey,
    record,
    next,
    fence ? { fence } : undefined,
  );
}
