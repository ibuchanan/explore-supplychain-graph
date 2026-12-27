import { expect, it } from "vitest";
import { decideRefreshOutcome } from "../../../src/adapters/jira/jira-refresh-outcome";

it("settles a queue submission from its receipt, not its retry plan", () => {
  expect(
    decideRefreshOutcome("change", {
      kind: "enqueue",
      acknowledged: false,
      fields: { reason: "unavailable" },
    }),
  ).toMatchObject({
    outcome: "enqueue-unconfirmed",
    background: {
      outcome: "enqueue-unconfirmed",
      fields: { reason: "unavailable" },
    },
    trace: { outcome: "enqueue-unconfirmed" },
  });
});
