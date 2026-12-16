import { runReadAction } from "./command-action";

// Site Admin only: the Command verifies ADMINISTER with the caller's own session.
export const listConnections = (
  payload: unknown,
  context: Parameters<typeof runReadAction>[2],
) => {
  const { limit } = (payload ?? {}) as { limit?: unknown };
  return runReadAction(
    "connections.list",
    typeof limit === "number" ? { limit } : {},
    context,
  );
};
