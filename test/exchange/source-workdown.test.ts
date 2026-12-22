import { ok } from "@forge-ahead/errors";
import { expect, it, vi } from "vitest";
import { exchangeDocumentKey } from "../../src/exchange/retained-state";
import { createSourceWorkdown } from "../../src/exchange/source-workdown";
import { document, memory, workdown } from "./exchange-fixtures";

it("does not settle or schedule a delivery superseded while awaiting its receipt", async () => {
  const binding = {
    cloudId: "00000000-0000-4000-8000-000000000001",
    connection: "development-loopback",
  };
  const target = { loopback: true } as const;
  const store = memory();
  const schedule = vi.fn(async () => {});
  const changed = workdown.replace(
    "No description provided.",
    "Updated content.",
  );
  const source = createSourceWorkdown({ store, schedule }, async (record) => {
    if (record.updateSequenceNumber === 2) return ok(2);
    expect(
      await source.deliver(binding, { document, workdown: changed }, target),
    ).toEqual(ok(2));
    throw new Error("First receipt not received");
  });

  expect(await source.deliver(binding, { document, workdown }, target)).toEqual(
    {
      error: "delivery-unconfirmed",
    },
  );
  expect(
    await store.read(exchangeDocumentKey("source", binding, document)),
  ).toMatchObject({
    workdown: changed,
    updateSequenceNumber: 2,
    delivery: { state: "succeeded", sequence: 2, lastSuccessfulSequence: 2 },
  });
  expect(schedule).not.toHaveBeenCalled();
});
