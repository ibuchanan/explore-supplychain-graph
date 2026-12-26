import { expect, it } from "vitest";
import { forge, hiddenPeer, onPeer, peerRequestFixture } from "./peer-harness";

// Characterizes which bootstrap bodies the Source acts on. Every refusal is the
// same hidden 404 before any secret is read, so a sender learns nothing.
type Accept = {
  operation: string;
  destination: Record<string, unknown>;
  operationalSecret: unknown;
  [extra: string]: unknown;
};
const mutate = (change: (value: Accept) => unknown) => (body: string) =>
  JSON.stringify(change(JSON.parse(body)));
const withDestination = (patch: Record<string, unknown>) =>
  mutate((value) => ({
    ...value,
    destination: { ...value.destination, ...patch },
  }));
const without = (key: string) =>
  mutate((value) => {
    const { [key]: _, ...rest } = value.destination;
    return { ...value, destination: rest };
  });

it.each([
  ["malformed JSON", () => "{"],
  ["wrong operation", (body: string) => body.replace('"accept"', '"ready"')],
  [
    "duplicate nested member",
    (body: string) =>
      body.replace('"destination":{', '"destination":{"cloudId":"ignored",'),
  ],
  ["a top-level extra member", mutate((v) => ({ ...v, extra: true }))],
  [
    "a missing operational secret",
    mutate(({ operationalSecret: _, ...v }) => v),
  ],
  [
    "a malformed operational secret",
    mutate((v) => ({ ...v, operationalSecret: "short" })),
  ],
  [
    "a non-string operational secret",
    mutate((v) => ({ ...v, operationalSecret: 1 })),
  ],
  ["a null destination", mutate((v) => ({ ...v, destination: null }))],
  ["an array destination", mutate((v) => ({ ...v, destination: [] }))],
  ["a destination extra member", withDestination({ extra: true })],
  ["a destination without an endpoint", without("peerEndpoint")],
  ["a destination without an app", without("appId")],
  [
    "a different app",
    withDestination({ appId: "99999999-9999-4999-8999-999999999999" }),
  ],
  ["a non-string endpoint", withDestination({ peerEndpoint: 1 })],
  ["a non-UUID cloud", withDestination({ cloudId: "not-a-uuid" })],
  ["a non-UUID environment", withDestination({ environmentId: "not-a-uuid" })],
  ["a non-UUID installation", withDestination({ installationId: "x" })],
  [
    "the Source's own cloud",
    withDestination({ cloudId: "11111111-1111-4111-8111-111111111111" }),
  ],
  [
    "the Source's own installation",
    withDestination({
      installationId: "66666666-6666-4666-8666-666666666666",
    }),
  ],
  [
    "an endpoint for another installation",
    withDestination({
      peerEndpoint:
        "https://12121212-1212-4212-8212-121212121212.webtrigger.atlassian.app/public/x",
    }),
  ],
  [
    "an endpoint outside Forge",
    withDestination({ peerEndpoint: "https://example.com/public/x" }),
  ],
] as const)("hides a bootstrap body with %s", async (_label, change) => {
  const { request, context, body } = peerRequestFixture("accept");
  expect(await onPeer(request(change(body)), context)).toEqual(hiddenPeer);
  expect(forge.getSecret).not.toHaveBeenCalled();
});

it("accepts the same bootstrap members in any order with whitespace", async () => {
  const { request, context, body } = peerRequestFixture("accept");
  const { operation, destination, operationalSecret } = JSON.parse(body);
  const reordered = JSON.stringify(
    { operationalSecret, destination: reverse(destination), operation },
    null,
    2,
  );
  const response = await onPeer(request(reordered), context);
  expect(response.statusCode).toBe(200);
});

function reverse(value: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(value).reverse());
}
