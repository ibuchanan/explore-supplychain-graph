import { parse } from "yaml";
import type { RetryStageStatus } from "../rpc/generated/contract";
import {
  validateDocumentId,
  validateRetryStageStatus,
} from "../rpc/generated/validators.js";
import { validateWorkdown } from "../workdown/workdown-validation";

export type Binding = { cloudId: string; connection: string };
export type ExchangeRole = "source" | "destination";
declare const keyRole: unique symbol;
/** A retained document's storage key; its role decides the progress it holds. */
export type ExchangeKey<Role extends ExchangeRole = ExchangeRole> = string & {
  readonly [keyRole]: Role;
};
export const exchangeDocumentKey = <Role extends ExchangeRole>(
  role: Role,
  binding: Binding,
  document: string,
) =>
  JSON.stringify([
    binding.cloudId,
    binding.connection,
    role,
    document,
  ]) as ExchangeKey<Role>;

export type RetainedProgress = {
  delivery?: RetryStageStatus;
  peerDelivery?: {
    operationId: string;
    startedAt: number;
    acceptedSequence?: number;
  };
  ingestion?: RetryStageStatus;
  notification?: RetryStageStatus;
  revision?: string;
  document: string;
  updateSequenceNumber: number;
  publishedSequence?: number;
  graphProjection?: {
    connector: string;
    sequence: number;
    receivedBugViewer?: true;
  };
  notificationPending?: boolean;
};
type SourceFields = "delivery" | "peerDelivery";
type DestinationFields =
  | "ingestion"
  | "notification"
  | "publishedSequence"
  | "graphProjection"
  | "notificationPending";

type SourceProgress = Omit<RetainedProgress, DestinationFields> & {
  [Field in DestinationFields]?: never;
};
export type DestinationProgress = Omit<RetainedProgress, SourceFields> & {
  [Field in SourceFields]?: never;
};
export type RetainedDocument = RetainedProgress & { workdown: string };
export type SourceDocument = DocumentFor<"source">;
export type DestinationDocument = DocumentFor<"destination">;
type RoleProgress = {
  source: SourceProgress;
  destination: DestinationProgress;
};
export type ProgressFor<Role extends ExchangeRole> = RoleProgress[Role];
type DocumentFor<Role extends ExchangeRole> = ProgressFor<Role> &
  Pick<RetainedDocument, "workdown">;
type PeerWrite = {
  fence: { connection: string; revision: string };
  operationId?: string;
  receipt?: { digest: string; sequence: number; expiresAt: number };
};
// Every write is typed by its key's role, so a read returns that role's view.
export type ExchangeStore = {
  read<Role extends ExchangeRole>(
    key: ExchangeKey<Role>,
  ): Promise<DocumentFor<Role> | undefined>;
  readProgress<Role extends ExchangeRole>(
    key: ExchangeKey<Role>,
  ): Promise<ProgressFor<Role> | undefined>;
  // Workdown is required for a version change; same-version writes leave it intact.
  compareAndSet<Role extends ExchangeRole>(
    key: ExchangeKey<Role>,
    previous: number,
    value: ProgressFor<Role> & { workdown?: string },
    publication?: {
      sequence?: number | undefined;
      pending?: boolean | undefined;
      revision?: string | undefined;
    },
    peer?: PeerWrite,
  ): Promise<boolean>;
};

/** Publication progress in which a pending notification always has a published sequence. */
export type PublicationProgress = { latest: number } & (
  | { published?: undefined; pending: false }
  | { published: number; pending: boolean }
);

/** Reads Publication progress for a valid update sequence; undefined when invalid. */
export function publicationProgress({
  updateSequenceNumber: latest,
  publishedSequence: published,
  notificationPending,
}: {
  updateSequenceNumber: number;
  publishedSequence?: unknown;
  notificationPending?: unknown;
}): PublicationProgress | undefined {
  if (
    notificationPending !== undefined &&
    typeof notificationPending !== "boolean"
  )
    return undefined;
  const pending = notificationPending === true;
  if (published === undefined)
    return pending ? undefined : { latest, pending: false };
  if (
    typeof published !== "number" ||
    !Number.isSafeInteger(published) ||
    published < 1 ||
    published > latest
  )
    return undefined;
  return { latest, published, pending };
}

export const workdownIdentity = (workdown: string): string =>
  (
    parse(workdown.slice(4, workdown.indexOf("\n---\n", 4))) as {
      source_id: string;
    }
  ).source_id;

export const exportableWorkdown = (workdown: string) =>
  validateWorkdown(workdown) && Buffer.byteLength(workdown, "utf8") <= 262144;

function validRetainedProgress(record: RetainedProgress): boolean {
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
    publicationProgress(record) !== undefined
  );
}

/** Source progress carries no Destination fields and never a persisted claim. */
export function validSourceProgress(
  record: RetainedProgress,
  loopback: boolean,
): record is SourceProgress {
  const { delivery, peerDelivery } = record;
  return (
    validRetainedProgress(record) &&
    [
      record.ingestion,
      record.notification,
      record.publishedSequence,
      record.notificationPending,
      record.graphProjection,
    ].every((field) => field === undefined) &&
    delivery?.state !== "running" &&
    !(loopback && peerDelivery !== undefined) &&
    validPeerAttempt(peerDelivery, record.updateSequenceNumber, delivery?.state)
  );
}

/** Destination progress carries no Source fields. */
export function validDestinationProgress(
  record: RetainedProgress,
  loopback: boolean,
): record is DestinationProgress {
  const { ingestion, notification } = record;
  return (
    validRetainedProgress(record) &&
    record.delivery === undefined &&
    record.peerDelivery === undefined &&
    // Only a peer Destination worker durably claims the stage before doing its
    // work. Source and loopback attempt inline without persisting that claim.
    !(
      loopback &&
      [ingestion, notification].some((stage) => stage?.state === "running")
    ) &&
    validProjection(record.graphProjection, record.publishedSequence)
  );
}

function validPeerAttempt(
  attempt: RetainedProgress["peerDelivery"],
  prepared: number,
  state: RetryStageStatus["state"] | undefined,
) {
  if (attempt === undefined) return true;
  if (
    typeof attempt?.operationId !== "string" ||
    !attempt.operationId ||
    !Number.isFinite(attempt.startedAt)
  )
    return false;
  const { acceptedSequence } = attempt;
  return (
    acceptedSequence === undefined ||
    (state === "succeeded" &&
      Number.isSafeInteger(acceptedSequence) &&
      acceptedSequence >= prepared)
  );
}

function validProjection(
  projection: RetainedProgress["graphProjection"],
  published: number | undefined,
) {
  return (
    projection === undefined ||
    (typeof projection?.connector === "string" &&
      !!projection.connector &&
      Number.isSafeInteger(projection.sequence) &&
      projection.sequence >= 1 &&
      projection.sequence <= (published ?? 0))
  );
}

export function validRetainedDocument(record: RetainedDocument): boolean {
  return (
    validRetainedProgress(record) &&
    exportableWorkdown(record.workdown) &&
    workdownIdentity(record.workdown) === record.document
  );
}

export async function readRetainedProgress<Role extends ExchangeRole>(
  store: ExchangeStore,
  key: ExchangeKey<Role>,
  document: string,
) {
  const record = await store.readProgress(key);
  return record?.document === document && validRetainedProgress(record)
    ? record
    : undefined;
}

export async function readRetainedDocument<Role extends ExchangeRole>(
  store: ExchangeStore,
  key: ExchangeKey<Role>,
  document: string,
) {
  const record = await store.read(key);
  return record?.document === document && validRetainedDocument(record)
    ? record
    : undefined;
}

export function commitRetainedSnapshot<Role extends ExchangeRole>(
  store: ExchangeStore,
  key: ExchangeKey<Role>,
  before: ProgressFor<Role> | undefined,
  next: ProgressFor<Role> & { workdown?: string },
  peer?: PeerWrite,
) {
  return store.compareAndSet(
    key,
    before?.updateSequenceNumber ?? 0,
    next,
    {
      sequence: before?.publishedSequence,
      pending: before?.notificationPending,
      revision: before?.revision,
    },
    peer,
  );
}
