import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { createForgeLogger, getLogContext } from "@forge-ahead/logging";
import type { StoredOperationalEvent } from "../rpc/generated/contract";
import { persistEvent, readLogEvent, runtimeIdentity } from "./log-events";

type CapturedEvent = {
  specversion: "1.0";
  id: string;
  source: "urn:workdown:operational";
  type: `com.workdown.log.${"info" | "warn" | "error" | "fatal"}`;
  time: string;
  data: Record<string, unknown>;
};
type BufferState = {
  events: CapturedEvent[];
  bytes: number;
};

type Destination = {
  lastLevel?: number;
  write(chunk: string): void;
};

const capture = new AsyncLocalStorage<BufferState>();
type LogLevel = "fatal" | "error" | "warn" | "info" | "debug" | "trace";
const levelByNumber: Record<number, LogLevel> = {
  60: "fatal",
  50: "error",
  40: "warn",
  30: "info",
  20: "debug",
  10: "trace",
};
const logLevels = new Set<LogLevel>([
  "fatal",
  "error",
  "warn",
  "info",
  "debug",
  "trace",
]);
const recordLevel = (value: unknown): LogLevel | undefined =>
  typeof value === "number"
    ? levelByNumber[value]
    : typeof value === "string" && logLevels.has(value as LogLevel)
      ? (value as LogLevel)
      : undefined;
const consoleMethodByLevel = {
  fatal: "error",
  error: "error",
  warn: "warn",
  info: "info",
  debug: "debug",
  trace: "debug",
} as const;
const publicationStages = new Set([
  "ingestion",
  "acknowledgment-storage",
  "notification",
  "notification-storage",
]);
const publicationOutcomes = new Set(["recorded", "conflict", "exception"]);
const summaryStages = new Set(["ingestion", "notification"]);
const summaryOutcomes = new Set(["succeeded", "failed"]);
const validCorrelationId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9._:-]{1,200}$/.test(value);
const encodedSize = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value), "utf8");

const setupOptionalKeys = [
  "reason",
  "detail",
  "peerStatus",
  "peerEndpointIssue",
] as const;
function setupData(
  base: Record<string, string>,
  record: Record<string, unknown>,
  requestId: unknown,
): Record<string, unknown> {
  const { stage, outcome, connectionId } = record;
  return {
    ...base,
    event: "workdown.connection.setup",
    stage,
    outcome,
    correlationId: connectionId ?? requestId,
    invocationId: requestId,
    ...Object.fromEntries(
      setupOptionalKeys
        .filter((key) => record[key] !== undefined)
        .map((key) => [key, record[key]]),
    ),
  };
}

function backgroundData(
  base: Record<string, string>,
  record: Record<string, unknown>,
  requestId: unknown,
) {
  const handoff = record["handoffId"] ?? getLogContext()["handoffId"];
  return {
    ...base,
    event: "workdown.background",
    stage: record["stage"],
    outcome: record["outcome"],
    ...(validHandoffId(handoff) && { correlationId: handoff }),
    ...(validHandoffId(requestId) && { invocationId: requestId }),
    ...Object.fromEntries(
      ["reason", "attempt", "dependencyStatus"]
        .filter((key) => record[key] !== undefined)
        .map((key) => [key, record[key]]),
    ),
  };
}

function dataFor(
  record: Record<string, unknown>,
  level: string,
): Record<string, unknown> | undefined {
  let identity: { installationId: string; environment: string };
  try {
    identity = runtimeIdentity();
  } catch {
    return undefined;
  }
  const base: Record<string, string> = {
    installationId: identity.installationId,
    environment: identity.environment,
    level,
  };
  const requestId = getLogContext()["requestId"];
  if (record["msg"] === "workdown.background")
    return backgroundData(base, record, requestId);
  if (validCorrelationId(requestId)) base["correlationId"] = requestId;
  if (record["msg"] === "workdown.command")
    return {
      ...base,
      event: "workdown.command",
      ...Object.fromEntries(
        [
          "callPath",
          "outcome",
          "durationMs",
          "statusCode",
          "rpcErrorCode",
          "gate",
          "method",
        ]
          .filter((key) => record[key] !== undefined)
          .map((key) => [key, record[key]]),
      ),
    };
  return legacyData(base, record, requestId);
}

function legacyData(
  base: Record<string, string>,
  record: Record<string, unknown>,
  requestId: unknown,
) {
  if (record["msg"] === "workdown.jira-refresh")
    return {
      ...base,
      event: "workdown.jira-refresh",
      outcome: record["outcome"],
      correlationId: record["correlationId"],
      ...(record["attempt"] !== undefined && { attempt: record["attempt"] }),
      ...(record["reason"] !== undefined && { reason: record["reason"] }),
    };
  if (record["msg"] === "workdown.connection.setup")
    return setupData(base, record, requestId);
  return legacyPublication(base, record);
}

function legacyPublication(
  base: Record<string, string>,
  record: Record<string, unknown>,
) {
  if (record["msg"] === "workdown.publication") {
    if (
      publicationStages.has(String(record["stage"])) &&
      publicationOutcomes.has(String(record["outcome"]))
    )
      return {
        ...base,
        event: "workdown.publication",
        stage: String(record["stage"]),
        outcome: String(record["outcome"]),
      };
    return undefined;
  }
  if (record["msg"] === "workdown.publication.summary") {
    if (
      summaryStages.has(String(record["stage"])) &&
      summaryOutcomes.has(String(record["outcome"]))
    )
      return {
        ...base,
        event: "workdown.publication.summary",
        stage: String(record["stage"]),
        outcome: String(record["outcome"]),
      };
  }
  return undefined;
}

function captureRecord(line: string) {
  const state = capture.getStore();
  if (!state) return;
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(line);
  } catch {
    return;
  }
  const level = recordLevel(record["level"]);
  if (
    level !== "info" &&
    level !== "warn" &&
    level !== "error" &&
    level !== "fatal"
  )
    return;
  const data = dataFor(record, level);
  if (!data) return;
  const event: CapturedEvent = {
    specversion: "1.0",
    id:
      data["event"] === "workdown.connection.setup" &&
      typeof data["invocationId"] === "string"
        ? `${data["invocationId"]}-${state.events.length}`
        : randomUUID(),
    source: "urn:workdown:operational",
    type: `com.workdown.log.${level}`,
    time: new Date().toISOString(),
    data,
  };
  const bytes = encodedSize(event);
  if (bytes > 2048) return;
  if (
    (data["event"] === "workdown.connection.setup" ||
      data["event"] === "workdown.jira-refresh" ||
      data["event"] === "workdown.background" ||
      data["event"] === "workdown.command") &&
    !readLogEvent("operational", event)
  )
    return;
  bufferEvent(state, event, bytes);
}

function bufferEvent(state: BufferState, event: CapturedEvent, bytes: number) {
  if (state.events.length >= 5 || state.bytes + bytes > 10240) {
    const rank = capturePriority(event);
    let index = -1;
    let lowest = rank;
    for (const [candidate, previous] of state.events.entries()) {
      const previousRank = capturePriority(previous);
      if (previousRank < lowest) {
        index = candidate;
        lowest = previousRank;
      }
    }
    const displaced = state.events[index];
    if (!displaced) return;
    state.bytes -= encodedSize(displaced);
    state.events.splice(index, 1);
  }
  state.events.push(event);
  state.bytes += bytes;
}

function capturePriority(event: CapturedEvent) {
  if (event.type.endsWith(".error") || event.type.endsWith(".fatal")) return 3;
  if (event.type.endsWith(".warn")) return 2;
  const { event: name, outcome } = event.data;
  if (name === "workdown.jira-refresh" || name === "workdown.connection.setup")
    return 1;
  return name === "workdown.background" &&
    [
      "queued",
      "retry-requested",
      "succeeded",
      "completed",
      "disabled",
    ].includes(String(outcome))
    ? 1
    : 0;
}

const destination: Destination = {
  lastLevel: 30,
  write(chunk) {
    const line = chunk.endsWith("\n") ? chunk.slice(0, -1) : chunk;
    const level = levelByNumber[destination.lastLevel ?? 30] ?? "info";
    console[consoleMethodByLevel[level]](line);
    const state = capture.getStore();
    if (state) captureRecord(line);
  },
};

export const logger = createForgeLogger(
  { name: "workdown", pretty: false },
  destination,
);

/**
 * Why a setup step failed or is unconfirmed. Fixed labels only, never raw
 * errors or invitation content.
 */
export type SetupDetail =
  | "send-window-closed"
  | "invitation-expired"
  | "secret-unavailable"
  | "request-changed"
  | "request-failed"
  | "unsigned-reply"
  | "unexpected-reply"
  | "not-acceptable"
  | "wrong-state"
  | "runtime-context-unavailable"
  | "runtime-identity-invalid"
  | "runtime-installation-mismatch"
  | "runtime-site-mismatch"
  | "peer-endpoint-lookup-failed"
  | "peer-endpoint-invalid";

export type PeerEndpointIssue = NonNullable<
  Extract<
    StoredOperationalEvent["data"],
    { event: "workdown.connection.setup" }
  >["peerEndpointIssue"]
>;

export function connectionSetupLog(
  stage:
    | "invite"
    | "import"
    | "accept-outbound"
    | "accept-peer"
    | "ready-outbound"
    | "ready-peer",
  outcome:
    | "started"
    | "pending"
    | "accepted"
    | "ready"
    | "refused"
    | "unconfirmed"
    | "failed",
  connectionId?: string,
  reason?:
    | "authorization"
    | "invitation"
    | "binding"
    | "storage"
    | "peer-unconfirmed"
    | "audit"
    // Invitation refusals a Site Admin can act on; none carries invitation content.
    | "same-site"
    | "destination-mismatch"
    | "expired"
    | "malformed"
    | "already-recorded"
    // The Source already holds its limit of outgoing Peer Connections.
    | "connection-limit",
  detail?: SetupDetail,
  /** HTTP status of the other site's reply, when one arrived. */
  peerStatus?: number,
  peerEndpointIssue?: PeerEndpointIssue,
) {
  const fields = {
    stage,
    outcome,
    connectionId,
    reason,
    detail,
    peerStatus,
    peerEndpointIssue,
  };
  try {
    if (reason) logger.warn(fields, "workdown.connection.setup");
    else logger.info(fields, "workdown.connection.setup");
  } catch {
    // Operational logging must not affect Connection setup.
  }
}

export type BackgroundData = Extract<
  StoredOperationalEvent["data"],
  { event: "workdown.background" }
>;

export type BackgroundFields = Pick<
  BackgroundData,
  "reason" | "attempt" | "dependencyStatus"
> & { handoffId?: string };

export const validHandoffId = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
    value,
  );

export function backgroundLog(
  stage: BackgroundData["stage"],
  outcome: BackgroundData["outcome"],
  fields: BackgroundFields = {},
) {
  const level =
    outcome === "storage-failed" ||
    outcome === "failed" ||
    outcome === "exhausted" ||
    outcome === "retry-delay-unsupported"
      ? "error"
      : outcome === "retrying" ||
          outcome === "enqueue-unconfirmed" ||
          outcome === "storage-conflict" ||
          outcome === "unavailable" ||
          outcome === "unconfirmed" ||
          fields.reason === "authorization"
        ? "warn"
        : "info";
  try {
    const { reason, attempt, dependencyStatus, handoffId } = fields;
    logger[level](
      { stage, outcome, reason, attempt, dependencyStatus, handoffId },
      "workdown.background",
    );
  } catch {
    // Best-effort diagnostics never affect the work.
  }
}

export type JiraRefreshData = Extract<
  StoredOperationalEvent["data"],
  { event: "workdown.jira-refresh" }
>;

export function jiraRefreshLog(
  correlationId: unknown,
  outcome: JiraRefreshData["outcome"],
  attempt?: number,
  reason?: JiraRefreshData["reason"],
) {
  if (
    typeof correlationId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      correlationId,
    )
  )
    return;
  try {
    const level =
      outcome === "enqueue-unconfirmed" || outcome === "failed"
        ? "warn"
        : "info";
    logger[level](
      { correlationId, outcome, attempt, reason },
      "workdown.jira-refresh",
    );
  } catch {
    // Operational logging must not affect Jira refresh recovery.
  }
}

export async function withOperationalLogs<T>(
  callback: () => T | Promise<T>,
): Promise<T> {
  const state: BufferState = { events: [], bytes: 0 };
  try {
    return await capture.run(state, callback);
  } finally {
    if (state.events.length) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.allSettled(
            state.events.map((event) => persistEvent("operational", event)),
          ),
          new Promise((resolve) => {
            timer = setTimeout(resolve, 250);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
  }
}
