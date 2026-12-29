import { randomUUID } from "node:crypto";
import { err, ok, type Result } from "@forge-ahead/errors";
import { backgroundLog } from "../logging/logging";
import { sourceDeliveryDecision } from "./delivery-decisions";
import type { DeliveryFence as SourceFence } from "./delivery-receipts";
import {
  type Binding,
  type ExchangeKey,
  type ExchangeStore,
  exchangeDocumentKey as key,
  type SourceDocument,
  validRetainedDocument as valid,
} from "./retained-state";
import {
  classifyFailure,
  type IngestionFailure,
  nativeRetry,
  type RetryBody,
  scheduleStage,
} from "./retry";
import {
  fail,
  isDue,
  isStopped,
  nextAttempt,
  pending,
  stop,
  succeed,
} from "./retry-stage";
import { saveStage } from "./stage-storage";

export type SourceReceipt = (
  candidate: SourceDocument,
  binding: Binding,
) => Promise<Result<number, string>>;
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

function rejectedReceipt(
  error: string,
): Extract<DeliveryOutcome, { kind: "rejected" }> {
  return {
    kind: "rejected",
    receipt: err(
      error === "connection-unavailable" ? error : "delivery-unconfirmed",
    ),
    failure: { kind: receiptFailureKinds.get(error) ?? "unknown" },
  };
}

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
  if ("error" in receipt) return rejectedReceipt(receipt.error);
  return {
    kind: "rejected",
    receipt: err("delivery-unconfirmed"),
    failure: { kind: "unknown" },
  };
}

async function peerFence(
  deps: SourceDependencies,
  binding: Binding,
): Promise<SourceFence | undefined> {
  const revision = await deps.outgoingRevision?.(binding);
  return revision ? { connection: binding.connection, revision } : undefined;
}

async function deliverCandidate(
  deps: SourceDependencies,
  receive: SourceReceipt,
  record: SourceDocument,
  binding: Binding,
  storageKey: ExchangeKey<"source">,
  retryCount?: number,
): Promise<Result<number, string>> {
  const {
    peerDelivery,
    delivery: previous,
    updateSequenceNumber: sequence,
  } = record;
  const fence = peerDelivery ? await peerFence(deps, binding) : undefined;
  const now = () => deps.now?.() ?? Date.now();
  const decision = sourceDeliveryDecision(record, fence, now());
  if (decision.kind === "report") return decision.result;

  // The synchronous first attempt is attempt 1, so queue retry N is attempt N + 2.
  const attempts = nextAttempt(
    previous,
    retryCount === undefined ? 1 : retryCount + 2,
  );
  const outcome: DeliveryOutcome =
    decision.kind === "expired"
      ? rejectedReceipt("delivery-expired")
      : await attemptDelivery(() => receive(record, binding), sequence);
  const status =
    outcome.kind === "accepted"
      ? succeed(sequence, attempts)
      : fail(
          classifyFailure(outcome.failure),
          { sequence, previous, attempts },
          { now: now(), random: deps.random?.() ?? Math.random() },
        );
  const next = { ...record, delivery: status };
  if (peerDelivery && outcome.kind === "accepted") {
    next.peerDelivery = {
      ...peerDelivery,
      acceptedSequence: outcome.receipt.value,
    };
  }
  if (outcome.kind === "accepted")
    backgroundLog("delivery", "acknowledged", { attempt: attempts });
  if (
    !(await saveStage(deps.store, storageKey, record, next, fence, {
      stage: "delivery",
      attempt: attempts,
    }))
  )
    return err("delivery-unconfirmed");
  backgroundLog("delivery", status.state, {
    attempt: attempts,
    ...(status.lastFailure && { reason: status.lastFailure }),
  });
  await scheduleStage(deps, status, {
    connection: binding.connection,
    document: record.document,
    stage: "delivery",
    sequence,
  });
  return outcome.receipt;
}

function deliveryStatus(record: SourceDocument | undefined, sequence: number) {
  const status = record?.delivery;
  return status?.sequence === sequence ? { ...status, sequence } : undefined;
}

export function createSourceWorkdown(
  deps: SourceDependencies,
  receive: SourceReceipt,
) {
  const { store } = deps;

  const deliveryAttempt = (peer: { fence: SourceFence } | undefined) =>
    peer
      ? {
          peerDelivery: {
            operationId: randomUUID(),
            startedAt: deps.now?.() ?? Date.now(),
          },
        }
      : {};

  async function reuseCandidate(
    storageKey: ExchangeKey<"source">,
    current: SourceDocument,
    peer?: { fence: SourceFence },
  ) {
    if (
      current.delivery?.state !== "failed" ||
      current.delivery.lastFailure !== "local-authority-lost"
    )
      return ok(current);
    const restarted = {
      ...current,
      ...deliveryAttempt(peer),
      delivery: pending(
        current.updateSequenceNumber,
        current.delivery.lastSuccessfulSequence,
      ),
    };
    if (await saveStage(store, storageKey, current, restarted, peer?.fence))
      return ok(restarted);
    return undefined;
  }

  async function prepareNewCandidate(
    storageKey: ExchangeKey<"source">,
    draft: { document: string; workdown: string },
    current: SourceDocument | undefined,
    peer?: { fence: SourceFence },
  ) {
    const sequence = current?.updateSequenceNumber ?? 0;
    if (sequence >= Number.MAX_SAFE_INTEGER) return err("storage-unavailable");
    const next: SourceDocument = {
      ...draft,
      updateSequenceNumber: sequence + 1,
      ...deliveryAttempt(peer),
      delivery: pending(
        sequence + 1,
        current?.delivery?.lastSuccessfulSequence ?? null,
      ),
    };
    return (await store.compareAndSet(
      storageKey,
      sequence,
      next,
      undefined,
      peer,
    ))
      ? ok(next)
      : undefined;
  }

  async function retainCandidate(
    storageKey: ExchangeKey<"source">,
    draft: { document: string; workdown: string },
    peer?: { fence: SourceFence },
  ): Promise<Result<SourceDocument, string>> {
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const current = await store.read(storageKey);
        if (current && !valid(current)) return err("internal-error");
        const prepared =
          current?.workdown === draft.workdown
            ? await reuseCandidate(storageKey, current, peer)
            : await prepareNewCandidate(storageKey, draft, current, peer);
        if (prepared) return prepared;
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
    const record = await store.read(storageKey);
    if (!record || !valid(record) || record.document !== document) return;
    const status = deliveryStatus(record, sequence);
    if (!status || isStopped(status)) {
      backgroundLog("delivery", "skipped", {
        reason: status ? "stopped" : "stale",
      });
      return;
    }
    if (!authorized) {
      await stopUnauthorizedDelivery(storageKey, record, status);
      return;
    }
    const now = deps.now?.() ?? Date.now();
    if (!isDue(status, now)) return nativeRetry(status, now);
    return retryDelivery(storageKey, record, binding, sequence, retryCount);
  }

  async function stopUnauthorizedDelivery(
    storageKey: ExchangeKey<"source">,
    record: SourceDocument,
    status: Parameters<typeof stop>[0],
  ) {
    const stopped = await saveStage(
      store,
      storageKey,
      record,
      {
        ...record,
        delivery: { ...stop(status), lastFailure: "local-authority-lost" },
      },
      undefined,
      { stage: "delivery" },
    );
    backgroundLog("delivery", stopped ? "failed" : "skipped", {
      reason: "authorization",
    });
  }

  async function retryDelivery(
    storageKey: ExchangeKey<"source">,
    record: SourceDocument,
    binding: Binding,
    sequence: number,
    retryCount: number,
  ) {
    await deliverCandidate(
      { ...deps, schedule: undefined },
      receive,
      record,
      binding,
      storageKey,
      retryCount,
    );
    const latest = deliveryStatus(await store.read(storageKey), sequence);
    return latest ? nativeRetry(latest, deps.now?.() ?? Date.now()) : undefined;
  }

  async function deliverPrepared(
    binding: Binding,
    storageKey: ExchangeKey<"source">,
    retained: SourceDocument,
    workdown: string,
    route?: BugDeliveryRoute,
  ): Promise<Result<number, string>> {
    try {
      const candidate = (await store.read(storageKey)) ?? retained;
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
