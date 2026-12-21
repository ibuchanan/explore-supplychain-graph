import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { getAppContext } from "@forge/api";
import { withLogContext } from "@forge-ahead/logging";
import { logger } from "./logging";

type Entrypoint = "webtrigger" | "retry";
type Outcome = "success" | "refused" | "retry-requested" | "failure";

// Transport adapters interpret their return value, never pass it to the logger.
export type ReturnedOutcome = {
  outcome: Outcome;
  statusCode?: number;
  rpcErrorCode?: number;
};

const terminal = {
  success: { level: "info", suffix: "completed" },
  refused: { level: "warn", suffix: "refused" },
  "retry-requested": { level: "info", suffix: "retry-requested" },
  failure: { level: "error", suffix: "failed" },
} as const;

function richDiagnosticsEnabled(): boolean {
  try {
    const environment = getAppContext().environmentType;
    return environment === "DEVELOPMENT" || environment === "STAGING";
  } catch {
    return false;
  }
}

// Fixed runtime labels, not arbitrary Error.name, message, cause or stack.
function exceptionKind(error: unknown) {
  if (error instanceof TypeError) return "type-error";
  if (error instanceof RangeError) return "range-error";
  if (error instanceof SyntaxError) return "syntax-error";
  return error instanceof Error ? "error" : "non-error";
}

function defaultOutcome(value: unknown): ReturnedOutcome {
  if (
    value &&
    typeof value === "object" &&
    "isOk" in value &&
    typeof value.isOk === "function" &&
    "isErr" in value &&
    typeof value.isErr === "function" &&
    value.isErr()
  )
    return { outcome: "failure" };
  return { outcome: "success" };
}

/** Observes the invocation once, without changing its return or throw contract. */
export async function observeInvocation<T>(
  entrypoint: Entrypoint,
  run: () => T | Promise<T>,
  classify: (value: T) => ReturnedOutcome = defaultOutcome,
): Promise<T> {
  const operation = entrypoint === "webtrigger" ? "rpc" : "retry";
  return withLogContext(
    { operation: entrypoint, requestId: randomUUID() },
    async () => {
      const start = performance.now();
      function report(
        { outcome, statusCode, rpcErrorCode }: ReturnedOutcome,
        diagnostic?: string,
      ) {
        const { level, suffix } = terminal[outcome];
        logger[level](
          {
            eventType: entrypoint,
            outcome,
            durationMs: Math.round(performance.now() - start),
            ...(statusCode === undefined ? {} : { statusCode }),
            ...(rpcErrorCode === undefined ? {} : { rpcErrorCode }),
            ...(diagnostic === undefined ? {} : { exceptionKind: diagnostic }),
          },
          `workdown.${operation}.${suffix}`,
        );
      }

      let value: T;
      try {
        value = await run();
      } catch (error) {
        try {
          report(
            { outcome: "failure" },
            richDiagnosticsEnabled() ? exceptionKind(error) : undefined,
          );
        } catch {
          // A diagnostic failure must not mask the original exception.
        }
        throw error;
      }

      let outcome: ReturnedOutcome;
      try {
        outcome = classify(value);
      } catch {
        outcome = { outcome: "failure" };
      }
      try {
        report(outcome);
      } catch {
        // A diagnostic failure must not change the returned value or retry.
      }
      return value;
    },
  );
}
