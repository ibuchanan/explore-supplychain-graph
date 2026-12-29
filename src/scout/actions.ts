import { createReadAction } from "./command-action";

const jiraDocumentAri =
  /^ari:cloud:jira:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:issue\/[0-9]+$/i;

const fields = (payload: unknown): Record<string, unknown> =>
  payload && typeof payload === "object" ? { ...payload } : {};

export const readDocumentation = createReadAction("docs.read");
export const previewWorkdown = createReadAction("workdown.export");
export const checkExchangeStatus = createReadAction("exchange.status");
export const checkPublicationStatus = createReadAction("publication.status");

// Let the Command reject a missing document instead of looking up a Source
// URL or issue key as an opaque document ID.
export const readReceivedWorkdown = createReadAction(
  "document.get",
  (payload) => {
    if (!payload || typeof payload !== "object" || !("document" in payload))
      return payload;
    const { document, ...other } = payload;
    return typeof document === "string" && jiraDocumentAri.test(document)
      ? payload
      : other;
  },
);

// Site Admin only: the Command verifies ADMINISTER with the caller's own session.
export const listConnections = createReadAction(
  "connections.list",
  (payload) => {
    const { limit } = fields(payload);
    return typeof limit === "number" ? { limit } : {};
  },
);

// Scout may read only Operational events, filtered by trace or Connection ID.
// Audit events carry account IDs and stay out of the model's reach.
export const listOperationalLogs = createReadAction("logs.list", (payload) => {
  const { correlationId, limit } = fields(payload);
  return {
    kind: "operational",
    ...(typeof correlationId === "string" && correlationId.trim()
      ? { correlationId: correlationId.trim() }
      : {}),
    ...(typeof limit === "number" ? { limit } : {}),
  };
});
