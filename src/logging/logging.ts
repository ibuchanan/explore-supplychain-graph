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
const validCorrelationId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9._:-]{1,200}$/.test(value);
const encodedSize = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value), "utf8");

function pick(record: Record<string, unknown>, ...keys: string[]) {
  return Object.fromEntries(
    keys
      .filter((key) => record[key] !== undefined)
      .map((key) => [key, record[key]]),
  );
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
  const event = record["msg"];
  const context = getLogContext();
  const requestId = context["requestId"];
  const base = { ...identity, level, event };
  const trace = validCorrelationId(requestId)
    ? { correlationId: requestId }
    : {};
  switch (event) {
    case "workdown.background": {
      const handoff = record["handoffId"] ?? context["handoffId"];
      return {
        ...base,
        ...(validHandoffId(handoff) && { correlationId: handoff }),
        ...(validHandoffId(requestId) && { invocationId: requestId }),
        ...pick(
          record,
          "stage",
          "outcome",
          "reason",
          "attempt",
          "dependencyStatus",
        ),
      };
    }
    case "workdown.command":
      return {
        ...base,
        ...trace,
        ...pick(
          record,
          "callPath",
          "outcome",
          "durationMs",
          "statusCode",
          "rpcErrorCode",
          "gate",
          "method",
        ),
      };
    case "workdown.jira-refresh":
      return {
        ...base,
        ...pick(record, "outcome", "correlationId", "attempt", "reason"),
      };
    case "workdown.connection.setup":
      return {
        ...base,
        correlationId: record["connectionId"] ?? requestId,
        invocationId: requestId,
        ...pick(
          record,
          "stage",
          "outcome",
          "reason",
          "detail",
          "peerStatus",
          "peerEndpointIssue",
        ),
      };
    case "workdown.publication":
    case "workdown.publication.summary":
      return { ...base, ...trace, ...pick(record, "stage", "outcome") };
    default:
      return undefined;
  }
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
  if (bytes > 2048 || !readLogEvent("operational", event)) return;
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

type SetupData = Extract<
  StoredOperationalEvent["data"],
  { event: "workdown.connection.setup" }
>;

export type SetupDetail = NonNullable<SetupData["detail"]>;
export type PeerEndpointIssue = NonNullable<SetupData["peerEndpointIssue"]>;

export function connectionSetupLog(
  stage: SetupData["stage"],
  outcome: SetupData["outcome"],
  connectionId?: string,
  reason?: SetupData["reason"],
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
  if (!validHandoffId(correlationId)) return;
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
