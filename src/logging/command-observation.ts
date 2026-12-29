import { randomUUID } from "node:crypto";
import { withLogContext } from "@forge-ahead/logging";
import type {
  CommandObserver,
  ObservationGate,
  ObservationOptions,
} from "@forge-ahead/rpc/webtrigger";
import { logger, withOperationalLogs } from "./logging";

export const withCommandLogs = <T>(operation: string, run: () => T) =>
  withOperationalLogs(() =>
    withLogContext({ operation, requestId: randomUUID() }, run),
  );

export function logCommandRefusal(
  callPath: "action" | "resolver",
  method: string,
  gate: ObservationGate,
  startedAt: number,
  code = -32001,
) {
  try {
    logCommandObservation({
      phase: "finished",
      callPath,
      method,
      gate,
      code,
      correlationId: randomUUID(),
      outcome: "refused",
      durationMs: performance.now() - startedAt,
    });
  } catch {
    // Best-effort observation must not change the refusal.
  }
}

const level = { succeeded: "info", refused: "warn", failed: "error" } as const;

const logCommandObservation: CommandObserver = (observation) => {
  if (observation.phase !== "finished") return;
  const {
    correlationId,
    callPath,
    outcome,
    durationMs,
    httpStatus,
    code,
    gate,
    method,
  } = observation;
  logger[level[outcome]](
    {
      correlationId,
      callPath,
      outcome,
      durationMs: Math.round(durationMs),
      statusCode: httpStatus,
      rpcErrorCode: code,
      gate,
      method,
    },
    "workdown.command",
  );
};

export const commandObservation: ObservationOptions = {
  observers: [logCommandObservation],
  refused: [
    "invitation-rejected",
    "invitation-already-recorded",
    "docs-not-found",
  ],
};
