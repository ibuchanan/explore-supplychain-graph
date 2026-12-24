import { describe, expect, it } from "vitest";
import { classifyWebtriggerResponse } from "../../src/logging/webtrigger-outcome";

const rpcError = (code: unknown) => ({
  statusCode: 200,
  headers: { "Content-Type": ["application/json"] },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code } }),
});

// Codes are literal: the published JSON-RPC and app-declared numbers, not
// values re-read from either catalog.
describe("webtrigger JSON-RPC error outcomes", () => {
  it.each([
    ["parse-error", -32700, "refused"],
    ["invalid-request", -32600, "refused"],
    ["method-not-found", -32601, "refused"],
    ["invalid-params", -32602, "refused"],
    ["forbidden", -32001, "refused"],
    ["internal-error", -32603, "failure"],
    ["command-failed", -32000, "failure"],
    ["profile-mismatch", -32002, "failure"],
    ["field-unresolved", -32003, "failure"],
    ["field-unreadable", -32004, "failure"],
    ["issue-ineligible", -32005, "failure"],
    ["eligibility-undetermined", -32006, "failure"],
    ["children-unreadable", -32007, "failure"],
    ["document-too-large", -32008, "failure"],
    ["too-many-children", -32009, "failure"],
    ["connection-unavailable", -32010, "failure"],
    ["delivery-unconfirmed", -32011, "failure"],
    ["storage-unavailable", -32012, "failure"],
    ["document-unavailable", -32013, "failure"],
    ["logs-unavailable", -32014, "failure"],
    ["connection-binding-unavailable", -32015, "failure"],
    ["invitation-rejected", -32016, "refused"],
    ["invitation-already-recorded", -32017, "refused"],
    ["acceptance-unconfirmed", -32018, "failure"],
    ["readiness-unconfirmed", -32019, "failure"],
    ["docs-not-found", -32020, "failure"],
  ] as const)("records %s (%i) as %s", (_name, code, outcome) => {
    expect(classifyWebtriggerResponse(rpcError(code))).toEqual({
      statusCode: 200,
      outcome,
      rpcErrorCode: code,
    });
  });

  it.each([-32099, -32050, -1, 0, "-32601", null])(
    "records an unrecognized code %j as a failure without echoing it",
    (code) => {
      expect(classifyWebtriggerResponse(rpcError(code))).toEqual({
        statusCode: 200,
        outcome: "failure",
      });
    },
  );
});
