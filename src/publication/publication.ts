import { createHash } from "node:crypto";
import type { types } from "@forge/teamwork-graph";
import { ok, type Result } from "@forge-ahead/errors";
import { parse } from "yaml";
import type {
  Binding,
  PublicationNotification,
  RetainedDocument,
} from "../exchange/exchange-commands";
import { classifyFailure, type IngestionFailure } from "../exchange/retry";
import { validatePublicationNotification } from "../rpc/generated/validators.js";

export type { IngestionFailure } from "../exchange/retry";
export type NotificationResult = Result<
  "disabled" | "delivered",
  IngestionFailure
>;

export function createPublicationDispatcher(
  handlers: Array<
    (notification: PublicationNotification) => Promise<NotificationResult>
  >,
) {
  return async (notification: unknown): Promise<NotificationResult> => {
    if (!validatePublicationNotification(notification))
      throw new Error("Invalid Publication notification");
    let delivered = false;
    for (const handler of handlers) {
      const outcome = await handler(notification as PublicationNotification);
      if ("error" in outcome) return outcome;
      if (outcome.value === "delivered") delivered = true;
    }
    return ok(delivered ? "delivered" : "disabled");
  };
}

export function graphExternalId(connection: string, document: string): string {
  return connection === "development-loopback"
    ? document
    : `workdown:v1:${createHash("sha256")
        .update(JSON.stringify([connection, document]))
        .digest("hex")}`;
}

const documentEntityType = "atlassian:document";
const reportableTraceId = /^[0-9a-f]{32}$/i;

function sdkDiagnostics(error: unknown) {
  if (!error || typeof error !== "object") return {};
  const { status, traceId } = error as { status?: unknown; traceId?: unknown };
  return {
    ...(typeof traceId === "string" &&
    traceId.length === 32 &&
    reportableTraceId.test(traceId)
      ? { traceId }
      : {}),
    ...(typeof status === "number" &&
    Number.isInteger(status) &&
    status >= 100 &&
    status <= 599
      ? { httpStatus: status }
      : {}),
  };
}

function readAcknowledgment(
  result: types.BulkObjectResponse,
  externalId: string,
) {
  const { accepted, rejected } = result.results ?? {};
  const matchingAccepted =
    accepted?.some(
      ({ entityType, entityId }) =>
        entityType === documentEntityType &&
        (entityId?.["entityId"] ?? entityId?.["id"]) === externalId,
    ) === true;
  const sdkSuccess = result.success === true;
  const rejectedCount = rejected?.length ?? 0;
  return {
    acknowledged: sdkSuccess && !rejectedCount && matchingAccepted,
    details: {
      sdkSuccess,
      matchingAccepted,
      acceptedCount: accepted?.length ?? 0,
      rejectedCount,
    },
    originalError: result.originalError,
  };
}

export function createGraphPublisher(deps: {
  connectionId: (binding: Binding) => Promise<string | undefined>;
  setObjects: (request: types.SetObjectsRequest) => Promise<unknown>;
  receivedBugUrl?:
    | ((binding: Binding, document: string) => Promise<string>)
    | undefined;
  report?: (
    outcome:
      | "connection-unavailable"
      | "source-time-unavailable"
      | "not-acknowledged"
      | "acknowledged"
      | "exception",
    details?: {
      sdkSuccess: boolean;
      acceptedCount: number;
      rejectedCount: number;
      matchingAccepted: boolean;
      httpStatus?: number;
      traceId?: string;
    },
  ) => void;
  failure?: (failure: IngestionFailure) => void;
}) {
  function reject(
    outcome:
      | "connection-unavailable"
      | "source-time-unavailable"
      | "not-acknowledged",
    kind: IngestionFailure["kind"],
  ): false {
    deps.report?.(outcome);
    deps.failure?.({ kind });
    return false;
  }

  return async (
    record: RetainedDocument,
    binding: Binding,
  ): Promise<boolean> => {
    try {
      const connectionId = await deps.connectionId(binding);
      if (!connectionId) return reject("connection-unavailable", "unavailable");
      const metadata = parse(
        record.workdown.slice(4, record.workdown.indexOf("\n---\n", 4)),
      ) as {
        title: string;
        resource: string;
        work_type?: string;
        created_at?: string;
        updated_at?: string;
      };
      const timestamp = metadata.updated_at ?? metadata.created_at;
      if (!timestamp) return reject("source-time-unavailable", "validation");
      // Plain text preserves the canonical Markdown and Frontmatter without
      // claiming Markdown rendering or structured Frontmatter indexing.
      const externalId = graphExternalId(binding.connection, record.document);
      const response = await deps.setObjects({
        connectionId,
        objects: [
          {
            schemaVersion: "1.0",
            id: externalId,
            updateSequenceNumber: record.updateSequenceNumber,
            displayName: metadata.title,
            url:
              metadata.work_type === "Bug" &&
              binding.connection !== "development-loopback" &&
              deps.receivedBugUrl
                ? await deps.receivedBugUrl(binding, record.document)
                : metadata.resource,
            createdAt: metadata.created_at ?? timestamp,
            lastUpdatedAt: timestamp,
            permissions: [
              {
                accessControls: [
                  { principals: [{ type: "ATLASSIAN_WORKSPACE" }] },
                ],
              },
            ],
            [documentEntityType]: {
              type: { category: "DOCUMENT" },
              content: { mimeType: "text/plain", text: record.workdown },
            },
          },
        ],
      });
      if (!response || typeof response !== "object")
        return reject("not-acknowledged", "unavailable");
      const { acknowledged, details, originalError } = readAcknowledgment(
        response as types.BulkObjectResponse,
        externalId,
      );
      if (!acknowledged && originalError)
        deps.failure?.(classifyFailure(originalError));
      deps.report?.(acknowledged ? "acknowledged" : "not-acknowledged", {
        ...details,
        ...sdkDiagnostics(originalError),
      });
      return acknowledged;
    } catch (error) {
      deps.report?.("exception");
      deps.failure?.(classifyFailure(error));
      return false;
    }
  };
}
