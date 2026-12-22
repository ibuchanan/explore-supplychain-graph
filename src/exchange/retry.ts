import { InvocationError, InvocationErrorCode } from "@forge/events";
import type { StageStatus } from "./exchange-commands";

export type IngestionFailure = {
  kind:
    | "authorization"
    | "validation"
    | "rate-limited"
    | "unavailable"
    | "timeout"
    | "unknown";
  retryAfter?: string;
};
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
export const stopped = (status?: StageStatus) =>
  !!status &&
  [
    "succeeded",
    "failed",
    "exhausted",
    "retry-delay-unsupported",
    "disabled",
  ].includes(status.state);

export function failureStatus(
  error: unknown,
  sequence: number,
  previous: StageStatus | undefined,
  attempts: number,
  now: number,
  random: number,
): StageStatus {
  const { kind, retryAfter: raw } = classifyFailure(error);
  let provider = 0;
  if (typeof raw === "string") {
    const header = raw.trim();
    if (/^\d+$/.test(header)) provider = Number(header);
    else if (
      /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(
        header,
      )
    ) {
      const date = Date.parse(header);
      if (Number.isFinite(date)) provider = Math.max(0, (date - now) / 1000);
    }
  }
  const last = previous?.lastSuccessfulSequence ?? null;
  if (kind === "authorization" || kind === "validation")
    return stageStatus("failed", sequence, last, attempts, kind);
  if (provider > 900)
    return stageStatus(
      "retry-delay-unsupported",
      sequence,
      last,
      attempts,
      kind,
    );
  if (attempts >= 4) return stageStatus("exhausted", sequence, last, 4, kind);
  const delay = Math.ceil(
    Math.max(
      provider,
      ([5, 15, 45][attempts - 1] ?? 45) * (0.8 + random * 0.4),
    ),
  );
  return stageStatus(
    "retrying",
    sequence,
    last,
    attempts,
    kind,
    new Date(now + delay * 1000).toISOString(),
  );
}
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
      Math.max(
        1,
        Math.ceil(
          (Date.parse(status.nextAttemptAt) - (deps.now?.() ?? Date.now())) /
            1000,
        ),
      ),
    );
  } catch {
    /* Enqueue gaps are an accepted limit; status is not a queue receipt. */
  }
}
export function retryDirective(status: StageStatus, now: number) {
  if (status.state !== "retrying" || !status.nextAttemptAt) return undefined;
  return {
    delay: Math.min(
      900,
      Math.max(1, Math.ceil((Date.parse(status.nextAttemptAt) - now) / 1000)),
    ),
    reason:
      status.lastFailure === "rate-limited" ? "rate-limited" : "retry-request",
  } as const;
}

export function toInvocationRetry(retry: ReturnType<typeof retryDirective>) {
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
