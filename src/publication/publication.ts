import { createHash } from "node:crypto";
import type { types } from "@forge/teamwork-graph";
import { err, ok, type Result } from "@forge-ahead/errors";
import { createNotifier } from "@forge-ahead/rpc";
import { parse } from "yaml";
import type { Binding, RetainedDocument } from "../exchange/exchange-commands";
import { classifyFailure, type IngestionFailure } from "../exchange/retry";
import type { Notifications } from "../rpc/generated/contract";
import { notificationValidators } from "../rpc/generated/validators.js";
import catalog from "../rpc/openrpc.json";

export type { IngestionFailure } from "../exchange/retry";
export type NotificationResult = Result<
  "disabled" | "delivered",
  IngestionFailure
>;

type PublicationParams = Notifications["publication.published"];
export type PublicationEnvelope = {
  jsonrpc: "2.0";
  method: "publication.published";
  params: PublicationParams;
};

export function createPublicationDispatcher(
  handlers: Array<
    (notification: PublicationEnvelope) => Promise<NotificationResult>
  >,
) {
  const notify = createNotifier({
    catalog,
    validators: notificationValidators,
    async send(notification): Promise<NotificationResult> {
      let delivered = false;
      for (const handler of handlers) {
        const outcome = await handler(notification);
        if ("error" in outcome) return outcome;
        if (outcome.value === "delivered") delivered = true;
      }
      return ok(delivered ? "delivered" : "disabled");
    },
  });
  return async (params: PublicationParams): Promise<NotificationResult> => {
    const result = await notify("publication.published", params);
    if ("value" in result) return result.value;
    return err(
      result.error.kind === "send-failed"
        ? classifyFailure(result.error.cause)
        : { kind: "validation" },
    );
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
  diagnoseFailure?: (
    reason: IngestionFailure["kind"] | "malformed-response",
    dependencyStatus?: number,
  ) => void;
}) {
  function reject(
    outcome:
      | "connection-unavailable"
      | "source-time-unavailable"
      | "not-acknowledged",
    kind: IngestionFailure["kind"],
    reason: IngestionFailure["kind"] | "malformed-response" = kind,
  ): false {
    deps.report?.(outcome);
    deps.failure?.({ kind });
    deps.diagnoseFailure?.(reason);
    return false;
  }

  async function prepareRequest(
    record: RetainedDocument,
    binding: Binding,
    connectionId: string,
  ): Promise<{ externalId: string; request: types.SetObjectsRequest } | false> {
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
    return {
      externalId,
      request: {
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
      },
    };
  }

  function parseAcknowledgment(response: unknown, externalId: string) {
    if (!response || typeof response !== "object")
      return reject("not-acknowledged", "unavailable", "malformed-response");
    try {
      return readAcknowledgment(
        response as types.BulkObjectResponse,
        externalId,
      );
    } catch (error) {
      deps.report?.("exception");
      deps.failure?.(classifyFailure(error));
      deps.diagnoseFailure?.("malformed-response");
      return false;
    }
  }

  function reportAcknowledgment(response: unknown, externalId: string) {
    const acknowledgment = parseAcknowledgment(response, externalId);
    if (!acknowledgment) return false;
    const { acknowledged, details, originalError } = acknowledgment;
    const diagnostic = sdkDiagnostics(originalError);
    if (!acknowledged) {
      const failure = classifyFailure(originalError);
      if (originalError) deps.failure?.(failure);
      deps.diagnoseFailure?.(failure.kind, diagnostic.httpStatus);
    }
    deps.report?.(acknowledged ? "acknowledged" : "not-acknowledged", {
      ...details,
      ...diagnostic,
    });
    return acknowledged;
  }

  return async (
    record: RetainedDocument,
    binding: Binding,
  ): Promise<boolean> => {
    try {
      const connectionId = await deps.connectionId(binding);
      if (!connectionId) return reject("connection-unavailable", "unavailable");
      const prepared = await prepareRequest(record, binding, connectionId);
      if (!prepared) return false;
      const response = await deps.setObjects(prepared.request);
      return reportAcknowledgment(response, prepared.externalId);
    } catch (error) {
      deps.report?.("exception");
      const failure = classifyFailure(error);
      deps.failure?.(failure);
      deps.diagnoseFailure?.(failure.kind, sdkDiagnostics(error).httpStatus);
      return false;
    }
  };
}
