// Generated from openrpc.json; do not edit.
import type { Commands, Notifications } from "./contract";
import type * as Contract from "./contract";
type Validate<T> = (value: unknown) => value is T;
export const inputValidators: { [M in keyof Commands]: Validate<Commands[M]["params"]> };
export const outputValidators: { [M in keyof Commands]: Validate<Commands[M]["result"]> };
export const validateDocumentId: Validate<Contract.DocumentId>;
export const validateRetryStageStatus: Validate<Contract.RetryStageStatus>;
export const validateStoredAuditEvent: Validate<Contract.StoredAuditEvent>;
export const validateStoredOperationalEvent: Validate<Contract.StoredOperationalEvent>;
export const notificationValidators: { [N in keyof Notifications]: Validate<{ jsonrpc: "2.0"; method: N; params: Notifications[N] }> };
