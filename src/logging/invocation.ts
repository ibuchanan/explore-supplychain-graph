import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { withLogContext } from "@forge-ahead/logging";
import { environmentType } from "../runtime-environment";
import { logger } from "./logging";

type Outcome = "success" | "retry-requested" | "failure";

const terminal = {
  success: { level: "info", suffix: "completed" },
  "retry-requested": { level: "info", suffix: "retry-requested" },
  failure: { level: "error", suffix: "failed" },
} as const;

function richDiagnosticsEnabled(): boolean {
  const environment = environmentType();
  return environment === "DEVELOPMENT" || environment === "STAGING";
}

// Fixed runtime labels, not arbitrary Error.name, message, cause or stack.
function exceptionKind(error: unknown) {
  if (error instanceof TypeError) return "type-error";
  if (error instanceof RangeError) return "range-error";
  if (error instanceof SyntaxError) return "syntax-error";
  return error instanceof Error ? "error" : "non-error";
}

/** Observes the retry invocation without changing its return or throw contract. */
export async function observeInvocation<T>(
  run: () => T | Promise<T>,
  classify: (value: T) => Outcome,
): Promise<T> {
  return withLogContext(
    { operation: "retry", requestId: randomUUID() },
    async () => {
      const start = performance.now();
      function report(outcome: Outcome, diagnostic?: string) {
        const { level, suffix } = terminal[outcome];
        logger[level](
          {
            eventType: "retry",
            outcome,
            durationMs: Math.round(performance.now() - start),
            ...(diagnostic === undefined ? {} : { exceptionKind: diagnostic }),
          },
          `workdown.retry.${suffix}`,
        );
      }

      let value: T;
      try {
        value = await run();
      } catch (error) {
        try {
          report(
            "failure",
            richDiagnosticsEnabled() ? exceptionKind(error) : undefined,
          );
        } catch {
          // A diagnostic failure must not mask the original exception.
        }
        throw error;
      }

      let outcome: Outcome;
      try {
        outcome = classify(value);
      } catch {
        outcome = "failure";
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
