import { err, ok, type Result } from "@forge-ahead/errors";
import type { CommandContext } from "../adapters/jira/jira";
import { publishResourceAudit } from "../logging/audit";
import { backgroundLog } from "../logging/logging";
import {
  advanceDestination,
  type PublicationDependencies,
  retainedCandidate,
  retryDestination,
} from "../publication/destination";
import type { Commands, RetryStageStatus } from "../rpc/generated/contract";
import { readRetainedPhase } from "./retained-phase";
import {
  type Binding,
  commitRetainedSnapshot,
  type ExchangeStore,
  exportableWorkdown,
  workdownIdentity as identity,
  exchangeDocumentKey as key,
  type RetainedDocument,
  type RetainedProgress,
  readRetainedDocument,
  readRetainedProgress,
  validRetainedDocument as valid,
} from "./retained-state";
import {
  type RetryBody,
  type RetryEvent,
  type Stage,
  stageStatus,
  toInvocationRetry,
} from "./retry";
import {
  type BugDeliveryRoute,
  createSourceWorkdown,
  type SourceFence,
  type SourceReceipt,
  type SourceTarget,
} from "./source-workdown";

export type {
  ExchangeStore,
  RetainedDocument,
} from "./retained-state";
export type StageStatus = RetryStageStatus;
export type { Binding } from "./retained-state";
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
  generateBug?: (
    issue: string,
    projectId: string,
    context: CommandContext,
  ) => Promise<Result<string, string>>;
  isProjectAdmin: (issue: string, context: CommandContext) => Promise<boolean>;
  deliver?: SourceReceipt;
  canReadIncoming?: (binding: Binding) => Promise<boolean>;
  outgoingRevision?: (binding: Binding) => Promise<string | undefined>;
  incomingRevision?: (binding: Binding) => Promise<string | undefined>;
  sendPeer?: SourceReceipt;
};
const active = (environment: string, connection: string) =>
  environment === "DEVELOPMENT" && connection === "development-loopback";

export { key as exchangeDocumentKey };

const targetLocation = <T extends "peer-source" | "peer-destination">(
  loopback: boolean,
  peer: T,
) => (loopback ? ("local-loopback" as const) : peer);

function sourceStatusView(
  phase: ReturnType<typeof readRetainedPhase>,
  matchingDocument: boolean,
) {
  if (!matchingDocument || !("preparedSequence" in phase)) return undefined;
  const { preparedSequence, delivery } = phase;
  return {
    preparedSequence,
    delivery: delivery ?? stageStatus("unknown", preparedSequence, null, null),
  };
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
): SourceReceipt {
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
        const saved = await commitRetainedSnapshot(
          store,
          storageKey,
          current,
          retained,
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
  const receive: SourceReceipt = (record, binding) =>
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
  const source = createSourceWorkdown(deps, receive);

  async function admitSource(
    binding: Binding,
  ): Promise<Result<SourceTarget, string>> {
    try {
      const admission = await outgoing(binding);
      if (!admission) return err("connection-unavailable");
      return ok(
        typeof admission === "string"
          ? {
              loopback: false,
              fence: { connection: binding.connection, revision: admission },
            }
          : { loopback: true },
      );
    } catch {
      return err("storage-unavailable");
    }
  }

  async function readRetryRecord(
    storageKey: string,
    document: string,
    stage: "ingestion" | "notification",
  ) {
    return stage === "notification"
      ? readRetainedProgress(deps.store, storageKey, document)
      : readRetainedDocument(deps.store, storageKey, document);
  }

  async function readDestination<T extends RetainedProgress, View>(
    params: Commands["document.get"]["params"],
    context: CommandContext,
    read: (key: string) => Promise<T | undefined>,
    project: (record: T, loopback: boolean) => View | undefined,
    method: "document.get" | "publication.status",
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
      if (record.document !== params.document) return err("internal-error");
      const view = project(record, loopback);
      if (view === undefined) return err("internal-error");
      await publishResourceAudit(method, {
        kind: "retained-document",
        location: targetLocation(loopback, "peer-source"),
        connectionId: binding.connection,
        documentId: record.document,
      });
      return ok({ view, loopback });
    } catch {
      return err("storage-unavailable");
    }
  }
  async function confirmSourceFence(binding: Binding, fence: SourceFence) {
    try {
      return (await outgoing(binding)) === fence.revision
        ? ok(undefined)
        : err("connection-unavailable");
    } catch {
      return err("storage-unavailable");
    }
  }

  async function rememberSource(
    binding: Binding,
    document: string,
    context: CommandContext,
    fence: SourceFence | undefined,
  ) {
    try {
      if (fence) {
        const confirmed = await confirmSourceFence(binding, fence);
        if ("error" in confirmed) return confirmed;
      }
      if (typeof context.principal.authorization === "string")
        await deps.remember?.({
          ...binding,
          document,
          accountId: context.principal.accountId,
        });
      return ok(undefined);
    } catch {
      return err("storage-unavailable");
    }
  }

  async function prepareSource(
    issue: string,
    connection: string,
    context: CommandContext,
  ) {
    if (!authenticated(context)) return err("forbidden");
    if (!(await deps.isProjectAdmin(issue, context))) return err("forbidden");
    const binding = { cloudId: context.installation.cloudId, connection };
    const admission = await admitSource(binding);
    if ("error" in admission) return admission;
    return ok({ binding, target: admission.value });
  }

  function sourceDraft(workdown: string, binding: Binding) {
    if (!exportableWorkdown(workdown)) return err("internal-error");
    const document = identity(workdown);
    if (
      !new RegExp(`^ari:cloud:jira:${binding.cloudId}:issue/[0-9]+$`).test(
        document,
      )
    )
      return err("internal-error");
    return ok({ document, workdown });
  }

  return {
    async start(
      params: Commands["workdown.export"]["params"] & { connection: string },
      context: CommandContext,
    ) {
      const prepared = await prepareSource(
        params.issue,
        params.connection,
        context,
      );
      if ("error" in prepared) return prepared;
      const { binding, target } = prepared.value;
      if (params.profile !== "jira-epic") return err("invalid-params");
      const generated = await deps.generate(params, context);
      if ("error" in generated) return generated;
      const draft = sourceDraft(generated.value, binding);
      if ("error" in draft) return draft;
      const { document } = draft.value;
      const remembered = await rememberSource(
        binding,
        document,
        context,
        target.loopback ? undefined : target.fence,
      );
      if ("error" in remembered) return remembered;
      await publishResourceAudit("exchange.start", {
        kind: "exchange",
        location: targetLocation(target.loopback, "peer-destination"),
        connectionId: binding.connection,
        subjectId: document,
      });
      const delivered = await source.deliver(binding, draft.value, target);
      if ("error" in delivered) return delivered;
      return ok({
        connection: params.connection,
        loopback: target.loopback,
        document,
        updateSequenceNumber: delivered.value,
      });
    },
    async shareBug(
      {
        issue,
        connection,
        projectId,
      }: { issue: string; connection: string; projectId: string },
      context: CommandContext,
      route: BugDeliveryRoute,
    ) {
      const prepared = await prepareSource(issue, connection, context);
      if ("error" in prepared) return prepared;
      const { binding, target } = prepared.value;
      if (target.loopback || !deps.generateBug) return err("invalid-params");
      const generated = await deps.generateBug(issue, projectId, context);
      if ("error" in generated) return generated;
      const draft = sourceDraft(generated.value, binding);
      if ("error" in draft) return draft;
      const confirmed = await confirmSourceFence(binding, target.fence);
      if ("error" in confirmed) return confirmed;
      return source.deliver(binding, draft.value, target, route);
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
      if (!retry)
        return backgroundLog("retry", "skipped", { reason: "invalid-work" });
      const { connection, document, sequence, stage } = retry;
      const binding = { cloudId: context.installation.cloudId, connection };
      const available =
        stage === "delivery"
          ? await outgoing(binding)
          : active(deps.environment(), connection);
      if (!available) return;
      const subject = new RegExp(
        `^ari:cloud:jira:${binding.cloudId}:issue/([0-9]+)$`,
      ).exec(document)?.[1];
      if (!subject || !authenticated(context)) return;
      const authorized = await deps.isProjectAdmin(subject, context);
      const retryCount = event.retryContext?.retryCount ?? 0;
      if (stage === "delivery")
        return source.retry(
          binding,
          document,
          sequence,
          retryCount,
          authorized,
        );
      const storageKey = key("destination", binding, document);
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
        const phase = readRetainedPhase(
          record,
          loopback ? "loopback-source" : "peer-source",
          deps.now?.() ?? Date.now(),
        );
        const status = sourceStatusView(
          phase,
          record.document === params.document,
        );
        if (!status) return err("internal-error");
        await publishResourceAudit("exchange.status", {
          kind: "exchange",
          location: targetLocation(loopback, "peer-destination"),
          connectionId: params.connection,
          subjectId: record.document,
        });
        return ok({
          ...params,
          loopback,
          ...status,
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
        (record, loopback) => {
          const phase = readRetainedPhase(
            record,
            loopback ? "loopback-destination" : "peer-destination",
            deps.now?.() ?? Date.now(),
          );
          return phase.kind === "inconsistent" ? undefined : phase;
        },
        "publication.status",
      );
      if ("error" in result)
        return result.error === "internal-error"
          ? err("storage-unavailable")
          : result;
      const { view: phase, loopback } = result.value;
      return ok({
        connection: params.connection,
        document: params.document,
        loopback,
        retainedSequence: phase.retainedSequence,
        publishedSequence: phase.publishedSequence,
        ingestion:
          phase.ingestion ??
          stageStatus(
            "unknown",
            phase.retainedSequence,
            phase.publishedSequence,
            null,
          ),
        notification:
          phase.notification ??
          stageStatus("unknown", phase.publishedSequence, null, null),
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
        (record) => (valid(record) ? record : undefined),
        "document.get",
      );
      if ("error" in result) return result;
      const { document, updateSequenceNumber, workdown } = result.value.view;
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
