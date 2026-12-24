import { rpcErrorCatalog } from "@forge-ahead/rpc";
import type { WebtriggerResponse } from "@forge-ahead/rpc/webtrigger";
import { commandErrors } from "../errors/command-errors";
import type { ReturnedOutcome } from "./invocation";

function builtinCode(name: string): number {
  const code = rpcErrorCatalog.get(name)?.code;
  if (code === undefined) throw new Error(`missing built-in RPC error ${name}`);
  return code;
}

// The caller's request or authority was rejected; everything else is failure.
const refusedRpcCodes = new Set([
  ...[
    "parse-error",
    "invalid-request",
    "method-not-found",
    "invalid-params",
    "forbidden",
  ].map(builtinCode),
  commandErrors["invitation-rejected"].code,
  commandErrors["invitation-already-recorded"].code,
]);
const knownRpcCodes = new Set([
  ...refusedRpcCodes,
  ...["internal-error", "command-failed"].map(builtinCode),
  ...Object.values(commandErrors).map(({ code }) => code),
]);

function hasField<K extends string>(
  value: unknown,
  key: K,
): value is Record<K, unknown> {
  return value !== null && typeof value === "object" && key in value;
}

function recognizedRpcCode(error: unknown): number | undefined {
  if (!hasField(error, "code")) return undefined;
  const { code } = error;
  return typeof code === "number" && knownRpcCodes.has(code) ? code : undefined;
}

/** Classify a webtrigger response for operational logs. */
export function classifyWebtriggerResponse({
  statusCode,
  body,
}: WebtriggerResponse): ReturnedOutcome {
  if (statusCode !== 200)
    return {
      statusCode,
      outcome: statusCode >= 400 && statusCode < 500 ? "refused" : "failure",
    };
  const envelope: unknown = JSON.parse(body);
  if (hasField(envelope, "error")) {
    const rpcErrorCode = recognizedRpcCode(envelope.error);
    return {
      statusCode,
      outcome:
        rpcErrorCode !== undefined && refusedRpcCodes.has(rpcErrorCode)
          ? "refused"
          : "failure",
      ...(rpcErrorCode === undefined ? {} : { rpcErrorCode }),
    };
  }
  return {
    statusCode,
    outcome: hasField(envelope, "result") ? "success" : "failure",
  };
}
