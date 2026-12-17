import { randomUUID } from "node:crypto";
import { err, ok, type Result } from "@forge-ahead/errors";
import { parse } from "yaml";
import type { CommandContext } from "./adapters/jira/jira";
import { saveStage } from "./exchange/stage-storage";
import {
  advanceDestination,
  type PublicationDependencies,
  retainedCandidate,
  retryDestination,
} from "./publication/destination";
import {
  failureStatus,
  type IngestionFailure,
  nativeRetry,
  type RetryBody,
  type RetryEvent,
  type Stage,
  scheduleStage,
  stageStatus,
  stopped,
  toInvocationRetry,
} from "./retry";
import type { Commands, RetryStageStatus } from "./rpc/generated/contract";
import {
  validateDocumentId,
  validateRetryStageStatus,
} from "./rpc/generated/validators.js";
import { validateWorkdown } from "./workdown/workdown-validation";

export type StageStatus = RetryStageStatus;
export type RetainedProgress = {
  delivery?: StageStatus;
  peerDelivery?: {
    operationId: string;
    startedAt: number;
    acceptedSequence?: number;
  };
  ingestion?: StageStatus;
  notification?: StageStatus;
  revision?: string;
  document: string;
  updateSequenceNumber: number;
  publishedSequence?: number;
  graphProjection?: { connector: string; sequence: number };
  notificationPending?: boolean;
};
export type RetainedDocument = RetainedProgress & { workdown: string };
export type ExchangeStore = {
  read(key: string): Promise<RetainedDocument | undefined>;
  readProgress(key: string): Promise<RetainedProgress | undefined>;
  // Workdown is required for a version change; same-version writes leave it intact.
  compareAndSet(
    key: string,
    previous: number,
    value: RetainedProgress & { workdown?: string },
    publication?: {
      sequence?: number | undefined;
      pending?: boolean | undefined;
      revision?: string | undefined;
    },
    peer?: {
      fence: { connection: string; revision: string };
      operationId?: string;
      receipt?: { digest: string; sequence: number; expiresAt: number };
    },
  ): Promise<boolean>;
};
export type Binding = { cloudId: string; connection: string };
export type PublicationNotification = {
  jsonrpc: "2.0";
  method: "publication.published";
  params: {
    connection: string;
    loopback: boolean;
    document: string;
    updateSequenceNumber: number;
  };
};
type Receipt = (
  candidate: RetainedDocument,
  binding: Binding,
) => Promise<Result<number, string>>;
export type ExchangeRegistration = Binding & {
  document: string;
  accountId: string;
};
type Dependencies = PublicationDependencies & {
  remember?: (registration: ExchangeRegistration) => Promise<void>;
  store: ExchangeStore;
  environment: () => string;
  generate: (
    params: Commands["workdown.export"]["params"],
    context: CommandContext,
  ) => Promise<Result<string, string>>;
  isProjectAdmin: (issue: string, context: CommandContext) => Promise<boolean>;
  deliver?: Receipt;
  canReadIncoming?: (binding: Binding) => Promise<boolean>;
  outgoingRevision?: (binding: Binding) => Promise<string | undefined>;
  incomingRevision?: (binding: Binding) => Promise<string | undefined>;
  sendPeer?: Receipt;
};
const active = (environment: string, connection: string) =>
  environment === "DEVELOPMENT" && connection === "development-loopback";
const key = (role: string, binding: Binding, document: string) =>
  JSON.stringify([binding.cloudId, binding.connection, role, document]);

export { key as exchangeDocumentKey };

const identity = (workdown: string): string =>
  (
    parse(workdown.slice(4, workdown.indexOf("\n---\n", 4))) as {
      source_id: string;
    }
  ).source_id;

export { valid as validRetainedDocument };

const exportableWorkdown = (workdown: string) =>
  validateWorkdown(workdown) && Buffer.byteLength(workdown, "utf8") <= 262144;

function validProgress(record: RetainedProgress): boolean {
  return (
    typeof record === "object" &&
    record !== null &&
    validateDocumentId(record.document) &&
    [record.delivery, record.ingestion, record.notification].every(
      (status) =>
        status === undefined ||
        (validateRetryStageStatus(status) &&
          (status.nextAttemptAt === null ||
            (Number.isFinite(Date.parse(status.nextAttemptAt)) &&
              new Date(status.nextAttemptAt).toISOString() ===
                status.nextAttemptAt)) &&
          (status.sequence === null ||
            status.sequence <= record.updateSequenceNumber) &&
          (status.lastSuccessfulSequence === null ||
            status.lastSuccessfulSequence <=
              (status.sequence ?? record.updateSequenceNumber))),
    ) &&
    Number.isSafeInteger(record.updateSequenceNumber) &&
    record.updateSequenceNumber >= 1 &&
    (record.publishedSequence === undefined ||
      (Number.isSafeInteger(record.publishedSequence) &&
        record.publishedSequence >= 1 &&
        record.publishedSequence <= record.updateSequenceNumber)) &&
    (record.notificationPending === undefined ||
      typeof record.notificationPending === "boolean") &&
    (!record.notificationPending || record.publishedSequence !== undefined)
  );
}

function valid(record: RetainedDocument): boolean {
  return (
    validProgress(record) &&
    exportableWorkdown(record.workdown) &&
    identity(record.workdown) === record.document
  );
}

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
  deps: Dependencies,
  receive: Receipt,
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
const retryStages = new Set(["delivery", "ingestion", "notification"]);

function readRetryBody(value: unknown): RetryBody | undefined {
  const body = value as Partial<RetryBody> | null;
  if (!body || typeof body !== "object") return undefined;
  const { connection, document, sequence, stage } = body;
  if (typeof connection !== "string" || typeof document !== "string")
    return undefined;
  if (!retryStages.has(String(stage))) return undefined;
  if (
    typeof sequence !== "number" ||
    !Number.isSafeInteger(sequence) ||
    sequence < 1
  )
    return undefined;
  return { connection, document, sequence, stage: stage as Stage };
}

function deliveryStatus(
  record: RetainedDocument | undefined,
  sequence: number,
) {
  const status = record?.delivery;
  return status?.sequence === sequence ? status : undefined;
}

type LoopbackDecision =
  | { kind: "reject"; error: "internal-error" | "invalid-params" }
  | { kind: "acknowledge"; sequence: number }
  | { kind: "publish"; record: RetainedDocument }
  | { kind: "retain" };

function loopbackDecision(
  candidate: RetainedDocument,
  current: RetainedDocument | undefined,
): LoopbackDecision {
  if (!current) return { kind: "retain" };
  if (!valid(current)) return { kind: "reject", error: "internal-error" };
  const sequence = current.updateSequenceNumber;
  if (sequence < candidate.updateSequenceNumber) return { kind: "retain" };
  if (sequence > candidate.updateSequenceNumber)
    return { kind: "acknowledge", sequence };
  return current.workdown === candidate.workdown
    ? { kind: "publish", record: current }
    : { kind: "reject", error: "invalid-params" };
}

// Internal receipt seam: binding is trusted adapter context, never a public RPC
// parameter. Only the authenticated source Command can invoke loopback receipt.
export function createLoopbackReceiver(
  store: ExchangeStore,
  environment: () => string,
  publication: PublicationDependencies = {},
): Receipt {
  async function publish(
    record: RetainedDocument,
    binding: Binding,
    storageKey: string,
  ) {
    try {
      await advanceDestination(store, publication, record, binding, storageKey);
    } catch {
      publication.reportPublication?.("acknowledgment-storage", "exception");
    }
  }
  return async (candidate, binding) => {
    if (!active(environment(), binding.connection))
      return err("connection-unavailable");
    if (
      !valid(candidate) ||
      !candidate.document.startsWith(`ari:cloud:jira:${binding.cloudId}:issue/`)
    )
      return err("invalid-params");
    const storageKey = key("destination", binding, candidate.document);
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const current = await store.read(storageKey);
        const decision = loopbackDecision(candidate, current);
        switch (decision.kind) {
          case "reject":
            return err(decision.error);
          case "acknowledge":
            return ok(decision.sequence);
          case "publish":
            await publish(decision.record, binding, storageKey);
            return ok(decision.record.updateSequenceNumber);
          case "retain":
            break;
        }
        const retained = retainedCandidate(candidate, current);
        const saved = await store.compareAndSet(
          storageKey,
          current?.updateSequenceNumber ?? 0,
          retained,
          {
            sequence: current?.publishedSequence,
            pending: current?.notificationPending,
            revision: current?.revision,
          },
        );
        if (!saved) continue;
        await publish(
          (await store.read(storageKey)) ?? retained,
          binding,
          storageKey,
        );
        return ok(candidate.updateSequenceNumber);
      }
      return err("delivery-unconfirmed");
    } catch {
      return err("storage-unavailable");
    }
  };
}

export function createExchangeCommands(deps: Dependencies) {
  const loopbackReceive =
    deps.deliver ?? createLoopbackReceiver(deps.store, deps.environment, deps);
  const receive: Receipt = (record, binding) =>
    active(deps.environment(), binding.connection)
      ? loopbackReceive(record, binding)
      : (deps.sendPeer?.(record, binding) ??
        Promise.resolve(err("connection-unavailable")));
  const outgoing = async (binding: Binding) =>
    active(deps.environment(), binding.connection) ||
    (binding.connection !== "development-loopback" &&
      (await deps.outgoingRevision?.(binding)));
  const authenticated = (context: CommandContext) =>
    !!context.principal.accountId && !!context.principal.authorization;
  type SourceFence = { connection: string; revision: string };

  async function admitSource(
    binding: Binding,
  ): Promise<Result<SourceFence | undefined, string>> {
    try {
      const admission = await outgoing(binding);
      if (!admission) return err("connection-unavailable");
      return ok(
        typeof admission === "string"
          ? { connection: binding.connection, revision: admission }
          : undefined,
      );
    } catch {
      return err("storage-unavailable");
    }
  }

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

  async function retrySourceDelivery(
    record: RetainedDocument,
    binding: Binding,
    storageKey: string,
    sequence: number,
    retryCount: number,
    authorized: boolean,
  ) {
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

  async function readRetryRecord(
    storageKey: string,
    document: string,
    stage: "ingestion" | "notification",
  ) {
    if (stage === "notification") {
      const progress = await deps.store.readProgress(storageKey);
      return progress?.document === document && validProgress(progress)
        ? progress
        : undefined;
    }
    const record = await deps.store.read(storageKey);
    return record?.document === document && valid(record) ? record : undefined;
  }

  async function readDestination<T extends RetainedProgress>(
    params: Commands["document.get"]["params"],
    context: CommandContext,
    read: (key: string) => Promise<T | undefined>,
    validate: (record: T) => boolean,
  ) {
    if (!authenticated(context)) return err("forbidden");
    const binding = {
      cloudId: context.installation.cloudId,
      connection: params.connection,
    };
    const loopback = active(deps.environment(), params.connection);
    const available = () => loopback || deps.canReadIncoming?.(binding);
    try {
      if (!(await available())) return err("connection-unavailable");
      const record = await read(key("destination", binding, params.document));
      if (!loopback && !(await available()))
        return err("connection-unavailable");
      if (!record) return err("document-unavailable");
      if (!validate(record) || record.document !== params.document)
        return err("internal-error");
      return ok({ record, loopback });
    } catch {
      return err("storage-unavailable");
    }
  }
  return {
    async start(
      params: Commands["exchange.start"]["params"],
      context: CommandContext,
    ) {
      if (!authenticated(context)) return err("forbidden");
      if (!(await deps.isProjectAdmin(params.issue, context)))
        return err("forbidden");
      const loopback = active(deps.environment(), params.connection);
      const binding = {
        cloudId: context.installation.cloudId,
        connection: params.connection,
      };
      const admission = await admitSource(binding);
      if ("error" in admission) return admission;
      const fence = admission.value;
      const generated = await deps.generate(params, context);
      if ("error" in generated) return generated;
      if (!exportableWorkdown(generated.value)) return err("internal-error");
      const document = identity(generated.value);
      if (
        !new RegExp(
          `^ari:cloud:jira:${context.installation.cloudId}:issue/[0-9]+$`,
        ).test(document)
      )
        return err("internal-error");
      try {
        if (fence && (await outgoing(binding)) !== fence.revision)
          return err("connection-unavailable");
        if (typeof context.principal.authorization === "string")
          await deps.remember?.({
            ...binding,
            document,
            accountId: context.principal.accountId,
          });
      } catch {
        return err("storage-unavailable");
      }
      const storageKey = key("source", binding, document);
      const retained = await retainCandidate(
        storageKey,
        { document, workdown: generated.value },
        loopback,
        fence ? { fence } : undefined,
      );
      if ("error" in retained) return retained;
      let delivered: Result<number, string>;
      try {
        const candidate = (await deps.store.read(storageKey)) ?? retained.value;
        delivered = await deliverCandidate(
          deps,
          receive,
          candidate,
          binding,
          storageKey,
        );
      } catch {
        return err("delivery-unconfirmed");
      }
      if ("error" in delivered) return delivered;
      return ok({
        connection: params.connection,
        loopback,
        document,
        updateSequenceNumber: delivered.value,
      });
    },
    async consumePeerPublication(event: RetryEvent, cloudId: string) {
      const body = event.body as Partial<RetryBody> | null;
      if (
        !body ||
        (body.stage !== "ingestion" && body.stage !== "notification") ||
        typeof body.connection !== "string" ||
        body.connection === "development-loopback" ||
        typeof body.document !== "string" ||
        !Number.isSafeInteger(body.sequence)
      )
        return;
      const { connection, document, sequence, stage } = body;
      const binding = { connection, cloudId };
      const revision = await deps.incomingRevision?.(binding);
      if (!revision) return;
      const storageKey = key("destination", binding, document);
      const record = await readRetryRecord(storageKey, document, stage);
      if (!record) return;
      return toInvocationRetry(
        await retryDestination(deps.store, deps, record, binding, storageKey, {
          stage,
          sequence: sequence as number,
          retryCount: event.retryContext?.retryCount ?? 0,
          access: {
            fence: { connection, revision },
            stillCurrent: async () =>
              (await deps.incomingRevision?.(binding)) === revision,
          },
        }),
      );
    },
    async consume(event: RetryEvent, context: CommandContext) {
      const retry = readRetryBody(event.body);
      if (!retry) return;
      const { connection, document, sequence, stage } = retry;
      const binding = { cloudId: context.installation.cloudId, connection };
      const source = stage === "delivery";
      const available = source
        ? await outgoing(binding)
        : active(deps.environment(), connection);
      if (!available) return;
      const subject = new RegExp(
        `^ari:cloud:jira:${binding.cloudId}:issue/([0-9]+)$`,
      ).exec(document)?.[1];
      if (!subject || !authenticated(context)) return;
      const authorized = await deps.isProjectAdmin(subject, context);
      const storageKey = key(
        source ? "source" : "destination",
        binding,
        document,
      );
      const retryCount = event.retryContext?.retryCount ?? 0;
      if (stage === "delivery") {
        const record = await deps.store.read(storageKey);
        if (!record || !valid(record) || record.document !== document) return;
        return retrySourceDelivery(
          record,
          binding,
          storageKey,
          sequence,
          retryCount,
          authorized,
        );
      }
      const record = await readRetryRecord(storageKey, document, stage);
      if (!record) return;
      return toInvocationRetry(
        await retryDestination(deps.store, deps, record, binding, storageKey, {
          stage,
          sequence,
          retryCount,
          access: { authorized },
        }),
      );
    },
    async sourceStatus(
      params: Commands["exchange.status"]["params"],
      context: CommandContext,
    ) {
      if (!authenticated(context)) return err("forbidden");
      const subject = new RegExp(
        `^ari:cloud:jira:${context.installation.cloudId}:issue/([0-9]+)$`,
      ).exec(params.document)?.[1];
      if (!subject || !(await deps.isProjectAdmin(subject, context)))
        return err("forbidden");
      const loopback = active(deps.environment(), params.connection);
      try {
        if (
          !(await outgoing({
            cloudId: context.installation.cloudId,
            connection: params.connection,
          }))
        )
          return err("connection-unavailable");
        const record = await deps.store.readProgress(
          key(
            "source",
            {
              cloudId: context.installation.cloudId,
              connection: params.connection,
            },
            params.document,
          ),
        );
        if (!record) return err("document-unavailable");
        if (!validProgress(record) || record.document !== params.document)
          return err("internal-error");
        return ok({
          ...params,
          loopback,
          preparedSequence: record.updateSequenceNumber,
          delivery: record.delivery ?? {
            state: "unknown" as const,
            sequence: record.updateSequenceNumber,
            lastSuccessfulSequence: null,
            attempts: null,
            lastFailure: null,
            nextAttemptAt: null,
          },
        });
      } catch {
        return err("storage-unavailable");
      }
    },
    async status(
      params: Commands["publication.status"]["params"],
      context: CommandContext,
    ) {
      const result = await readDestination(
        params,
        context,
        (key) => deps.store.readProgress(key),
        validProgress,
      );
      if ("error" in result)
        return result.error === "internal-error"
          ? err("storage-unavailable")
          : result;
      const { record, loopback } = result.value;
      return ok({
        connection: params.connection,
        loopback,
        document: record.document,
        retainedSequence: record.updateSequenceNumber,
        publishedSequence: record.publishedSequence ?? null,
        ingestion:
          record.ingestion ??
          stageStatus(
            "unknown",
            record.updateSequenceNumber,
            record.publishedSequence ?? null,
            null,
          ),
        notification:
          record.notification ??
          stageStatus("unknown", record.publishedSequence ?? null, null, null),
      });
    },
    async get(
      params: Commands["document.get"]["params"],
      context: CommandContext,
    ) {
      const result = await readDestination(
        params,
        context,
        (key) => deps.store.read(key),
        valid,
      );
      if ("error" in result) return result;
      const { document, updateSequenceNumber, workdown } = result.value.record;
      return ok({
        connection: params.connection,
        loopback: result.value.loopback,
        document,
        updateSequenceNumber,
        workdown,
      });
    },
  };
}
