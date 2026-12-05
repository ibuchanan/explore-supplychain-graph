// Generated from src/rpc/openrpc.json; do not edit.
export const validatePublicationNotification: (value: unknown) => boolean;
import type { Commands, DocumentId, RetryStageStatus, StoredAuditEvent, StoredOperationalEvent } from "./contract";
type Validate<T> = (value: unknown) => value is T;
export const validateDocumentId: Validate<DocumentId>;
export const validateRetryStageStatus: Validate<RetryStageStatus>;
export const validateStoredAuditEvent: Validate<StoredAuditEvent>;
export const validateStoredOperationalEvent: Validate<StoredOperationalEvent>;
export const inputValidators: { [M in keyof Commands]: Validate<Commands[M]["params"]> };
export const outputValidators: { [M in keyof Commands]: Validate<Commands[M]["result"]> };
