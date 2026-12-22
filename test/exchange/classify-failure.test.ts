import { expect, it } from "vitest";
import { classifyFailure } from "../../src/exchange/retry";

it.each([
  ["null", null],
  ["undefined", undefined],
  ["a string", "boom"],
  ["a number", 503],
  ["an empty object", {}],
])("classifies %s as unknown without a retry delay", (_label, error) => {
  expect(classifyFailure(error)).toEqual({ kind: "unknown" });
});

it.each([
  [401, "authorization"],
  [403, "authorization"],
  [400, "validation"],
  [404, "validation"],
  [422, "validation"],
  [429, "rate-limited"],
  [500, "unavailable"],
  [503, "unavailable"],
  [599, "unavailable"],
  [402, "unknown"],
  [409, "unknown"],
  [499, "unknown"],
  [600, "unknown"],
  ["503", "unknown"],
])("maps HTTP status %s to %s", (status, kind) => {
  expect(classifyFailure({ status })).toEqual({ kind });
});

it.each([
  "authorization",
  "validation",
  "rate-limited",
  "unavailable",
  "timeout",
  "unknown",
] as const)("keeps an explicit %s kind ahead of the status", (kind) => {
  expect(classifyFailure({ kind, status: 503 })).toEqual({ kind });
});

it("falls back to the status when the explicit kind is not a known category", () => {
  expect(classifyFailure({ kind: "teapot", status: 429 })).toEqual({
    kind: "rate-limited",
  });
});

it.each(["TimeoutError", "AbortError"])("maps %s to timeout", (name) => {
  expect(classifyFailure({ name })).toEqual({ kind: "timeout" });
});

it("lets a status take precedence over a timeout name", () => {
  expect(classifyFailure({ name: "TimeoutError", status: 401 })).toEqual({
    kind: "authorization",
  });
  expect(classifyFailure({ name: "Error" })).toEqual({ kind: "unknown" });
});

it("reads a string retryAfter and ignores other types", () => {
  expect(classifyFailure({ status: 429, retryAfter: "30" })).toEqual({
    kind: "rate-limited",
    retryAfter: "30",
  });
  expect(classifyFailure({ status: 429, retryAfter: 30 })).toEqual({
    kind: "rate-limited",
  });
});

it("reads Retry-After from a header map through get()", () => {
  const headers = new Headers({ "Retry-After": "12" });
  expect(classifyFailure({ status: 429, headers })).toEqual({
    kind: "rate-limited",
    retryAfter: "12",
  });
});

it("reads Retry-After from plain headers case-insensitively", () => {
  expect(
    classifyFailure({ status: 429, headers: { "rETRY-aFTER": "7" } }),
  ).toEqual({ kind: "rate-limited", retryAfter: "7" });
});

it("ignores a non-string Retry-After header", () => {
  expect(
    classifyFailure({ status: 429, headers: { "retry-after": 7 } }),
  ).toEqual({ kind: "rate-limited" });
});

it.each([
  ["a header map", new Headers()],
  ["plain headers", { "x-other": "1" }],
])(
  "lets %s without Retry-After replace the retryAfter field",
  (_label, headers) => {
    expect(classifyFailure({ status: 429, retryAfter: "30", headers })).toEqual(
      {
        kind: "rate-limited",
      },
    );
  },
);

it("treats a non-function get member as plain headers", () => {
  expect(
    classifyFailure({ status: 503, headers: { get: "x", "Retry-After": "9" } }),
  ).toEqual({ kind: "unavailable", retryAfter: "9" });
});

it("keeps retryAfter when headers is not an object", () => {
  expect(
    classifyFailure({ status: 503, retryAfter: "4", headers: "none" }),
  ).toEqual({ kind: "unavailable", retryAfter: "4" });
});
