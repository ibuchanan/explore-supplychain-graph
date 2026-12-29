import {
  type Binding,
  type ExchangeStore,
  exchangeDocumentKey,
  type RetainedProgress,
  validSourceProgress,
} from "../../src/exchange/retained-state";
import type { acknowledgeGraphReplay } from "../../src/publication/publication-transitions";

type Publish<T extends Parameters<typeof acknowledgeGraphReplay>[0]> = T;

// @ts-expect-error Destination transitions do not accept Source delivery state.
export type SourceDeliveryAtDestination = Publish<{
  document: "document";
  updateSequenceNumber: 1;
  peerDelivery: { operationId: "operation"; startedAt: 0 };
}>;

export function sourceReader(record: RetainedProgress) {
  if (!validSourceProgress(record, false)) return;
  // @ts-expect-error Source progress cannot carry a published sequence.
  record.publishedSequence = 1;
}

export function roleKeys(store: ExchangeStore, binding: Binding) {
  const source = exchangeDocumentKey("source", binding, "document");
  void store.compareAndSet(source, 0, {
    document: "document",
    updateSequenceNumber: 1,
    // @ts-expect-error A Source key cannot store Destination progress.
    publishedSequence: 1,
  });
  // @ts-expect-error A plain string is not a role-typed storage key.
  void store.read("document");
}
