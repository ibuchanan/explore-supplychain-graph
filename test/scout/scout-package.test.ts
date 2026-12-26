import { readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { inputValidators } from "../../src/rpc/generated/validators.js";

const manifest = parse(readFileSync("manifest.yml", "utf8"));

function packagedGuidance() {
  const reference = /^resource:([^;]+);(.+)$/.exec(
    manifest.modules["rovo:agent"][0].prompt,
  );
  expect(reference).not.toBeNull();
  const resource = manifest.resources.find(
    (entry: { key: string }) => entry.key === reference?.[1],
  );
  expect(resource).toBeDefined();
  const root = resolve(resource.path);
  const file = resolve(root, reference?.[2] ?? "");
  expect(file.startsWith(root + sep)).toBe(true);
  return readFileSync(file, "utf8");
}

it("resolves the bundled prompt to nonempty versioned guidance", () => {
  const guidance = packagedGuidance();
  const frontmatter = /^---\n([\s\S]+?)\n---\n/.exec(guidance);
  expect(frontmatter).not.toBeNull();
  expect(parse(frontmatter?.[1] ?? "")).toMatchObject({ guidanceVersion: 1 });
  expect(guidance.slice(frontmatter?.[0].length).trim().length).toBeGreaterThan(
    0,
  );
});

it("provides a valid example for every Scout Action", () => {
  const guidance = packagedGuidance();
  const methods = {
    "Read Documentation": "docs.read",
    "Export Workdown": "workdown.export",
    "Check Exchange status": "exchange.status",
    "Check Publication status": "publication.status",
    "Read Received Workdown": "document.get",
    "List Peer Connections": "connections.list",
    "Read Operational logs": "logs.list",
  } as const;
  const examples = Object.fromEntries(
    Array.from(
      guidance.matchAll(/^### (.+)\n\n```json\n([\s\S]+?)\n```/gm),
      ([, name, json]) => [name, JSON.parse(json ?? "")],
    ),
  );
  expect(Object.keys(examples).sort()).toEqual(Object.keys(methods).sort());
  for (const [name, method] of Object.entries(methods)) {
    const action = manifest.modules.action.find(
      (entry: { name: string }) => entry.name === name,
    );
    expect(Object.keys(examples[name]).sort()).toEqual(
      Object.keys(action.inputs).sort(),
    );
    // The preview Action resolves its own input before Command validation.
    if (method === "workdown.export") continue;
    const params =
      method === "logs.list"
        ? { ...examples[name], kind: "operational" }
        : examples[name];
    expect(inputValidators[method](params), name).toBe(true);
  }
  for (const [, path] of guidance.matchAll(/`(docs\/[^`]+\.md)`/g)) {
    if (!path) throw new Error("Missing bundled guide path");
    expect(readFileSync(path, "utf8").trim(), path).not.toBe("");
  }
});

const agent = manifest.modules["rovo:agent"][0];
const required = { type: "string", required: true };
const handlerOf = (functionKey: string) =>
  manifest.modules.function.find(
    (entry: { key: string }) => entry.key === functionKey,
  )?.handler;

it("packages exactly one agent, SCG Scout", () => {
  expect(manifest.modules["rovo:agent"]).toHaveLength(1);
  expect(agent).toMatchObject({
    key: "scg-scout",
    name: "SCG Scout",
  });
});

it("packages nonempty conversation starters", () => {
  expect(agent.conversationStarters.length).toBeGreaterThan(0);
  for (const starter of agent.conversationStarters) {
    expect(starter.trim()).not.toBe("");
  }
});

it("gives the agent exactly the declared actions, in order", () => {
  const declared = [
    "scout-read-docs",
    "scout-export",
    "scout-exchange-status",
    "scout-publication-status",
    "scout-received-workdown",
    "scout-connections",
    "scout-operational-logs",
  ];
  expect(agent.actions).toEqual(declared);
  expect(
    manifest.modules.action
      .map(({ key }: { key: string }) => key)
      .filter((key: string) => key.startsWith("scout-")),
  ).toEqual(declared);
});

it.each([
  {
    key: "scout-read-docs",
    name: "Read Documentation",
    function: "read-documentation",
    handler: "scout/docs-action.readDocumentation",
    inputs: { path: expect.objectContaining(required) },
  },
  {
    key: "scout-export",
    name: "Export Workdown",
    function: "preview-workdown",
    handler: "scout/export-action.previewWorkdown",
    inputs: { issue: expect.objectContaining(required) },
  },
  {
    key: "scout-exchange-status",
    name: "Check Exchange status",
    function: "check-exchange-status",
    handler: "scout/exchange-status-action.checkExchangeStatus",
    inputs: {
      connection: expect.objectContaining(required),
      document: expect.objectContaining(required),
    },
  },
  {
    key: "scout-publication-status",
    name: "Check Publication status",
    function: "check-publication",
    handler: "scout/publication-status-action.checkPublicationStatus",
    inputs: {
      connection: expect.objectContaining(required),
      document: expect.objectContaining(required),
    },
  },
  {
    key: "scout-received-workdown",
    name: "Read Received Workdown",
    function: "read-received-workdown",
    handler: "scout/received-workdown-action.readReceivedWorkdown",
    inputs: {
      connection: expect.objectContaining(required),
      document: expect.objectContaining(required),
    },
  },
])(
  "declares the read-only action $key and wires it to its handler",
  (expected) => {
    const { handler, ...declaration } = expected;
    expect(
      manifest.modules.action.find(
        ({ key }: { key: string }) => key === expected.key,
      ),
    ).toEqual(expect.objectContaining({ ...declaration, actionVerb: "GET" }));
    expect(handlerOf(expected.function)).toBe(handler);
  },
);

it.each([
  { key: "scout-connections", function: "list-connections" },
  { key: "scout-operational-logs", function: "read-operational-logs" },
])("declares the read-only action $key and its function", (expected) => {
  expect(
    manifest.modules.action.find(
      ({ key }: { key: string }) => key === expected.key,
    ),
  ).toEqual(expect.objectContaining({ ...expected, actionVerb: "GET" }));
});
