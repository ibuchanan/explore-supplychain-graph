import { randomUUID } from "node:crypto";
import { err, ok, type Result } from "@forge-ahead/errors";
import {
  failureStatus,
  type IngestionFailure,
  nativeRetry,
  type RetryBody,
  scheduleStage,
  stageStatus,
  stopped,
} from "../retry";
import {
  type Binding,
  type ExchangeStore,
  exchangeDocumentKey as key,
  type RetainedDocument,
  validRetainedDocument as valid,
} from "./retained-state";
import { saveStage } from "./stage-storage";

export type SourceReceipt = (
  candidate: RetainedDocument,
  binding: Binding,
) => Promise<Result<number, string>>;
export type SourceFence = { connection: string; revision: string };
export type SourceTarget =
  { loopback: true } | { loopback: false; fence: SourceFence };
export type BugDeliveryRoute = {
  current: () => Promise<boolean>;
  schedule: (delay: number) => Promise<void>;
};
type SourceDependencies = {
  store: ExchangeStore;
  outgoingRevision?: (binding: Binding) => Promise<string | undefined>;
  now?: () => number;
  random?: () => number;
  schedule?: ((body: RetryBody, delay: number) => Promise<void>) | undefined;
};

const receiptFailureKinds = new Map<string, IngestionFailure["kind"]>([
  ["connection-unavailable", "authorization"],
  ["invalid-params", "validation"],
  ["delivery-expired", "validation"],
]);

type DeliveryOutcome =
  | {
      kind: "accepted";
      receipt: Extract<Result<number, string>, { value: number }>;
    }
  | {
      kind: "rejected";
      receipt: Extract<Result<number, string>, { error: string }>;
      failure: unknown;
    };

async function attemptDelivery(
  send: () => Promise<Result<number, string>>,
  sequence: number,
): Promise<DeliveryOutcome> {
  let receipt: Result<number, string>;
  try {
    receipt = await send();
  } catch (failure) {
    return {
      kind: "rejected",
      receipt: err("delivery-unconfirmed"),
      failure: failure ?? { kind: "unknown" },
    };
  }
  if (
    "value" in receipt &&
    Number.isSafeInteger(receipt.value) &&
    receipt.value >= sequence
  )
    return { kind: "accepted", receipt };
  if ("error" in receipt) {
    const kind = receiptFailureKinds.get(receipt.error) ?? "unknown";
    return {
      kind: "rejected",
      receipt:
        receipt.error === "connection-unavailable"
          ? receipt
          : err("delivery-unconfirmed"),
      failure: { kind },
    };
  }
  return {
    kind: "rejected",
    receipt: err("delivery-unconfirmed"),
    failure: { kind: "unknown" },
  };
}

function retainedDelivery(
  record: RetainedDocument,
  now: () => number,
): Result<number, string> | undefined {
  const { delivery, peerDelivery, updateSequenceNumber } = record;
  if (!delivery) return undefined;
  if (delivery.state === "succeeded")
    return ok(peerDelivery?.acceptedSequence ?? updateSequenceNumber);
  if (
    delivery.state === "failed" &&
    delivery.lastFailure === "authorization" &&
    peerDelivery
  )
    return err("connection-unavailable");
  if (stopped(delivery)) return err("delivery-unconfirmed");
  if (delivery.nextAttemptAt && Date.parse(delivery.nextAttemptAt) > now())
    return err("delivery-unconfirmed");
  return undefined;
}

async function deliverCandidate(
  deps: SourceDependencies,
  receive: SourceReceipt,
  record: RetainedDocument,
  binding: Binding,
  storageKey: string,
  retryCount?: number,
): Promise<Result<number, string>> {
  const {
    peerDelivery,
    delivery: previous,
    updateSequenceNumber: sequence,
  } = record;
  let fence: { connection: string; revision: string } | undefined;
  if (peerDelivery) {
    const revision = await deps.outgoingRevision?.(binding);
    if (!revision) return err("connection-unavailable");
    fence = { connection: binding.connection, revision };
  }
  const now = () => deps.now?.() ?? Date.now();
  const retained = retainedDelivery(record, now);
  if (retained) return retained;

  const attempts = Math.min(
    4,
    Math.max((previous?.attempts ?? 0) + 1, (retryCount ?? -1) + 2),
  );
  const outcome = await attemptDelivery(
    () => receive(record, binding),
    sequence,
  );
  const status =
    outcome.kind === "accepted"
      ? stageStatus("succeeded", sequence, sequence, attempts)
      : failureStatus(
          outcome.failure,
          sequence,
          previous,
          attempts,
          now(),
          deps.random?.() ?? Math.random(),
        );
  const next = { ...record, delivery: status };
  if (peerDelivery && outcome.kind === "accepted") {
    next.peerDelivery = {
      ...peerDelivery,
      acceptedSequence: outcome.receipt.value,
    };
  }
  if (!(await saveStage(deps.store, storageKey, record, next, fence)))
    return err("delivery-unconfirmed");
  await scheduleStage(deps, status, {
    connection: binding.connection,
    document: record.document,
    stage: "delivery",
    sequence,
  });
  return outcome.receipt;
}

function deliveryStatus(
  record: RetainedDocument | undefined,
  sequence: number,
) {
  const status = record?.delivery;
  return status?.sequence === sequence ? status : undefined;
}

export function createSourceWorkdown(
  deps: SourceDependencies,
  receive: SourceReceipt,
) {
  async function retainCandidate(
    storageKey: string,
    draft: { document: string; workdown: string },
    loopback: boolean,
    peer?: { fence: SourceFence },
  ): Promise<Result<RetainedDocument, string>> {
    const transportFields = loopback
      ? () => ({})
      : () => ({
          peerDelivery: {
            operationId: randomUUID(),
            startedAt: deps.now?.() ?? Date.now(),
          },
        });
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const current = await deps.store.read(storageKey);
        if (current && !valid(current)) return err("internal-error");
        if (current?.workdown === draft.workdown) return ok(current);
        const sequence = current?.updateSequenceNumber ?? 0;
        if (sequence >= Number.MAX_SAFE_INTEGER)
          return err("storage-unavailable");
        const next: RetainedDocument = {
          ...draft,
          updateSequenceNumber: sequence + 1,
          ...transportFields(),
          delivery: stageStatus(
            "pending",
            sequence + 1,
            current?.delivery?.lastSuccessfulSequence ?? null,
            0,
          ),
        };
        if (
          await deps.store.compareAndSet(
            storageKey,
            sequence,
            next,
            undefined,
            peer,
          )
        )
          return ok(next);
      }
      return err("delivery-unconfirmed");
    } catch {
      return err("storage-unavailable");
    }
  }

  async function retry(
    binding: Binding,
    document: string,
    sequence: number,
    retryCount: number,
    authorized: boolean,
  ) {
    const storageKey = key("source", binding, document);
    const record = await deps.store.read(storageKey);
    if (!record || !valid(record) || record.document !== document) return;
    const status = deliveryStatus(record, sequence);
    if (!status || stopped(status)) return;
    if (!authorized) {
      await saveStage(deps.store, storageKey, record, {
        ...record,
        delivery: stageStatus(
          "failed",
          status.sequence,
          status.lastSuccessfulSequence,
          status.attempts ?? 1,
          "authorization",
        ),
      });
      return;
    }
    const now = deps.now?.() ?? Date.now();
    if (status.nextAttemptAt && Date.parse(status.nextAttemptAt) > now)
      return nativeRetry(status, now);
    await deliverCandidate(
      { ...deps, schedule: undefined },
      receive,
      record,
      binding,
      storageKey,
      retryCount,
    );
    const latest = deliveryStatus(await deps.store.read(storageKey), sequence);
    return latest ? nativeRetry(latest, deps.now?.() ?? Date.now()) : undefined;
  }

  async function deliverPrepared(
    binding: Binding,
    storageKey: string,
    retained: RetainedDocument,
    workdown: string,
    route?: BugDeliveryRoute,
  ): Promise<Result<number, string>> {
    try {
      const candidate = (await deps.store.read(storageKey)) ?? retained;
      if (!route)
        return await deliverCandidate(
          deps,
          receive,
          candidate,
          binding,
          storageKey,
        );
      if (!(await route.current()) || candidate.workdown !== workdown)
        return err("connection-unavailable");
      const receiveCurrent: SourceReceipt = async (record, target) =>
        (await route.current())
          ? receive(record, target)
          : err("delivery-unconfirmed");
      return await deliverCandidate(
        { ...deps, schedule: (_body, delay) => route.schedule(delay) },
        receiveCurrent,
        candidate,
        binding,
        storageKey,
      );
    } catch {
      return err("delivery-unconfirmed");
    }
  }

  return {
    async deliver(
      binding: Binding,
      draft: { document: string; workdown: string },
      target: SourceTarget,
      route?: BugDeliveryRoute,
    ) {
      const storageKey = key("source", binding, draft.document);
      const retained = await retainCandidate(
        storageKey,
        draft,
        target.loopback,
        target.loopback ? undefined : { fence: target.fence },
      );
      if ("error" in retained) return retained;
      return deliverPrepared(
        binding,
        storageKey,
        retained.value,
        draft.workdown,
        route,
      );
    },
    retry,
  };
}
