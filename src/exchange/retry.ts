import { InvocationError, InvocationErrorCode } from "@forge/events";
import type { StageStatus } from "./exchange-commands";
import { type IngestionFailure, secondsUntilDue } from "./retry-stage";

export type { IngestionFailure } from "./retry-stage";

type FailureKind = IngestionFailure["kind"];
const failureKinds: readonly FailureKind[] = [
  "authorization",
  "validation",
  "rate-limited",
  "unavailable",
  "timeout",
  "unknown",
];
const statusKinds = new Map<unknown, FailureKind>([
  [401, "authorization"],
  [403, "authorization"],
  [400, "validation"],
  [404, "validation"],
  [422, "validation"],
  [429, "rate-limited"],
]);

function failureKind(value: Record<string, unknown>): FailureKind {
  const explicit = failureKinds.find((kind) => kind === value["kind"]);
  if (explicit) return explicit;
  const status = value["status"];
  const fromStatus = statusKinds.get(status);
  if (fromStatus) return fromStatus;
  if (typeof status === "number" && status >= 500 && status <= 599)
    return "unavailable";
  return value["name"] === "TimeoutError" || value["name"] === "AbortError"
    ? "timeout"
    : "unknown";
}

// A headers member, when present, replaces any top-level retryAfter field.
function retryAfterOf(value: Record<string, unknown>): unknown {
  const headers = value["headers"];
  if (!headers || typeof headers !== "object") return value["retryAfter"];
  if ("get" in headers && typeof headers.get === "function")
    return headers.get("Retry-After");
  return Object.entries(headers).find(
    ([key]) => key.toLowerCase() === "retry-after",
  )?.[1];
}

export function classifyFailure(error: unknown): IngestionFailure {
  const value =
    error && typeof error === "object"
      ? (error as Record<string, unknown>)
      : {};
  const retryAfter = retryAfterOf(value);
  return {
    kind: failureKind(value),
    ...(typeof retryAfter === "string" ? { retryAfter } : {}),
  };
}

export type Stage = "delivery" | "ingestion" | "notification";
export type RetryBody = {
  connection: string;
  document: string;
  stage: Stage;
  sequence: number;
};
export type RetryEvent = {
  body: unknown;
  retryContext?: { retryCount: number };
};
export const stageStatus = (
  state: StageStatus["state"],
  sequence: number | null,
  lastSuccessfulSequence: number | null,
  attempts: number | null,
  lastFailure: StageStatus["lastFailure"] = null,
  nextAttemptAt: string | null = null,
): StageStatus => ({
  state,
  sequence,
  lastSuccessfulSequence,
  attempts,
  lastFailure,
  nextAttemptAt,
});
export async function scheduleStage(
  deps: {
    schedule?: ((body: RetryBody, delay: number) => Promise<void>) | undefined;
    now?: () => number;
  },
  status: StageStatus,
  body: RetryBody,
) {
  if (!deps.schedule || status.state !== "retrying" || !status.nextAttemptAt)
    return;
  try {
    await deps.schedule(
      body,
      Math.max(1, secondsUntilDue(status, deps.now?.() ?? Date.now())),
    );
  } catch {
    // Persisted retry state is not a queue receipt.
  }
}
export function retryDirective(status: StageStatus, now: number) {
  if (status.state !== "retrying" || !status.nextAttemptAt) return undefined;
  return {
    delay: Math.min(900, Math.max(1, secondsUntilDue(status, now))),
    reason:
      status.lastFailure === "rate-limited" ? "rate-limited" : "retry-request",
  } as const;
}

export type RetryDirective = NonNullable<ReturnType<typeof retryDirective>>;

export function toInvocationRetry(retry: RetryDirective | undefined) {
  if (!retry) return undefined;
  return new InvocationError({
    retryAfter: retry.delay,
    retryReason:
      retry.reason === "rate-limited"
        ? InvocationErrorCode.FUNCTION_UPSTREAM_RATE_LIMITED
        : InvocationErrorCode.FUNCTION_RETRY_REQUEST,
    retryData: { stageState: "retrying" },
  });
}

export function nativeRetry(status: StageStatus, now: number) {
  return toInvocationRetry(retryDirective(status, now));
}
