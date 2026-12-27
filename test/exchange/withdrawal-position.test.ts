import { describe, expect, it } from "vitest";
import {
  readWithdrawalCoverage,
  readWithdrawalPosition,
} from "../../src/exchange/withdrawal-stage";

describe("reading a stored Destination Withdrawal checkpoint", () => {
  it.each([
    [{}, { kind: "not-started" }],
    [
      { cursor: "item" },
      { kind: "at-item", cursor: "item", connectorIndex: 0 },
    ],
    [
      { cursor: "item", connectorIndex: 2 },
      { kind: "at-item", cursor: "item", connectorIndex: 2 },
    ],
    [{ cursor: null, connectorIndex: 0 }, { kind: "exhausted" }],
  ] as const)("decodes %j as %j", (stored, position) => {
    expect(readWithdrawalPosition(stored)).toEqual(position);
  });

  it.each([
    [true, "tracked"],
    [false, "unknown"],
    [undefined, "unknown"],
  ] as const)("decodes coverage %s as %s", (flag, coverage) => {
    expect(readWithdrawalCoverage(flag)).toBe(coverage);
  });
});
