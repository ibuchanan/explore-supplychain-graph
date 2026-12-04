import type { ExchangeStore, RetainedDocument } from "../exchange";

export async function saveStage(
  store: ExchangeStore,
  storageKey: string,
  record: RetainedDocument,
  next: RetainedDocument,
  fence?: { connection: string; revision: string },
) {
  return store.compareAndSet(
    storageKey,
    record.updateSequenceNumber,
    next,
    {
      sequence: record.publishedSequence,
      pending: record.notificationPending,
      revision: record.revision,
    },
    ...(fence ? [{ fence }] : []),
  );
}
