import { expect, it, vi } from "vitest";
import { createDeletionProbe } from "../../../src/adapters/twg/twg-deletion-probe";

const cloudId = "00000000-0000-4000-8000-000000000001";
const document = `ari:cloud:jira:${cloudId}:issue/12345`;

it("reports an uncertain delete without retrying it on a later invocation", async () => {
  const remove = vi.fn(async () => {
    throw new Error("private provider details");
  });
  const probe = createDeletionProbe({
    runtime: () => ({ environment: "DEVELOPMENT", cloudId }),
    target: () => document,
    read: async () => ({
      document,
      updateSequenceNumber: 1,
      publishedSequence: 1,
    }),
    connector: async () => "platform-connector",
    claim: vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false),
    remove,
  });

  expect(await probe()).toBe("unacknowledged");
  expect(await probe()).toBe("not-claimed");
  expect(remove).toHaveBeenCalledTimes(1);
});

it.each([
  ["PRODUCTION", document, 1, "inactive"],
  ["DEVELOPMENT", undefined, 1, "inactive"],
  ["DEVELOPMENT", document.replace("0001:issue", "0002:issue"), 1, "inactive"],
  ["DEVELOPMENT", document, undefined, "fixture-not-ready"],
  ["DEVELOPMENT", document, 2, "fixture-not-ready"],
] as const)(
  "refuses an unsafe probe (%s, %s, %s)",
  async (environment, target, published, outcome) => {
    const remove = vi.fn();
    const claim = vi.fn();
    const probe = createDeletionProbe({
      runtime: () => ({ environment, cloudId }),
      target: () => target,
      read: async () => ({
        document,
        updateSequenceNumber: published === 2 ? 2 : 1,
        ...(published === undefined ? {} : { publishedSequence: published }),
      }),
      connector: async () => "platform-connector",
      claim,
      remove,
    });

    expect(await probe()).toBe(outcome);
    expect(claim).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  },
);

it("deletes only the armed, acknowledged fixture under the platform connector ID", async () => {
  const remove = vi.fn(async () => ({ success: true }));
  const probe = createDeletionProbe({
    runtime: () => ({ environment: "DEVELOPMENT", cloudId }),
    target: () => document,
    read: async () => ({
      document,
      updateSequenceNumber: 1,
      publishedSequence: 1,
    }),
    connector: async () => "platform-connector",
    claim: async () => true,
    remove,
  });

  expect(await probe()).toBe("acknowledged");
  expect(remove).toHaveBeenCalledExactlyOnceWith({
    connectionId: "platform-connector",
    objectType: "atlassian:document",
    externalIds: [document],
  });
});
