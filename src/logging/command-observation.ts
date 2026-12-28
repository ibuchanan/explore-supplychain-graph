import { withLogContext } from "@forge-ahead/logging";
import type { CommandObserver } from "@forge-ahead/rpc/webtrigger";
import { logger } from "./logging";

const level = { succeeded: "info", refused: "warn", failed: "error" } as const;

export const logCommandObservation: CommandObserver = (observation) => {
  if (observation.phase !== "finished") return;
  const {
    callPath,
    correlationId,
    outcome,
    durationMs,
    httpStatus,
    code,
    gate,
    method,
  } = observation;
  withLogContext({ operation: "webtrigger", requestId: correlationId }, () =>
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
    ),
  );
};
