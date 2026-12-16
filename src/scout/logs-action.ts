import { runReadAction } from "./command-action";

// Scout may read only Operational events, filtered by trace or Connection ID.
// Audit events carry account IDs and stay out of the model's reach.
export const listOperationalLogs = (
  payload: unknown,
  context: Parameters<typeof runReadAction>[2],
) => {
  const { correlationId, limit } = (payload ?? {}) as {
    correlationId?: unknown;
    limit?: unknown;
  };
  return runReadAction(
    "logs.list",
    {
      kind: "operational",
      ...(typeof correlationId === "string" && correlationId.trim()
        ? { correlationId: correlationId.trim() }
        : {}),
      ...(typeof limit === "number" ? { limit } : {}),
    },
    context,
  );
};
