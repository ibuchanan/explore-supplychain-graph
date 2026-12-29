import type { CommandObserver } from "@forge-ahead/rpc/webtrigger";
import { logger } from "./logging";

const level = { succeeded: "info", refused: "warn", failed: "error" } as const;

/**
 * The library observes synchronously inside the webtrigger's log context, so
 * the Command event shares the `requestId` of the request's other events.
 * The library's own `correlationId` names only its audit records.
 */
export const logCommandObservation: CommandObserver = (observation) => {
  if (observation.phase !== "finished") return;
  const { callPath, outcome, durationMs, httpStatus, code, gate, method } =
    observation;
  logger[level[outcome]](
    {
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
