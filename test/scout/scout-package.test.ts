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

it("lists the exact OpenRPC export profile slugs", () => {
  const guidance = packagedGuidance();
  const contract = JSON.parse(readFileSync("src/rpc/openrpc.json", "utf8"));
  const exportCommand = contract.methods.find(
    (method: { name: string }) => method.name === "workdown.export",
  );
  const profiles = exportCommand.params.find(
    (param: { name: string }) => param.name === "profile",
  ).schema.enum;
  const exportSection = guidance
    .split("### Export Workdown")[1]
    ?.split("### ")[0];
  const documentedProfiles = Array.from(
    exportSection?.matchAll(/`(jira-[a-z-]+)`/g) ?? [],
    (match) => match[1],
  );
  expect(documentedProfiles.sort()).toEqual([...profiles].sort());
});

it("routes Exchange starts out of Chat for review of the exact disclosure", () => {
  const guidance = packagedGuidance();
  const sharing = guidance
    .split("## Sharing and freshness")[1]
    ?.split("\n## ")[0]
    ?.replace(/\s+/g, " ");
  expect(sharing).toMatch(/No Exchange was started/);
  expect(sharing).toMatch(/Source Project Admin/);
  expect(sharing).toMatch(/exact Epic key or link/);
  expect(sharing).toMatch(/active outbound Peer Connection/);
  expect(sharing).toMatch(
    /unrestricted within the Destination site's access boundary/,
  );
  expect(sharing).toMatch(/authorized workflow outside Chat/);
  expect(sharing).toMatch(/changed selection requires fresh approval/);
});

it("packages one SCG Scout with setup, sharing, and status starters", () => {
  expect(manifest.modules["rovo:agent"]).toHaveLength(1);
  expect(manifest.modules["rovo:agent"][0]).toMatchObject({
    key: "scg-scout",
    name: "SCG Scout",
    description:
      "Your guide to Supplychain Graph, from first connection to exploratory testing.",
    conversationStarters: [
      "How do we set up our first Peer Connection?",
      "How do I share an Epic as Workdown?",
      "How do I check delivery, Publication, and Search?",
    ],
  });
  expect(manifest.modules["rovo:agent"][0].actions).toEqual([
    "scout-read-docs",
    "scout-export",
    "scout-exchange-status",
    "scout-publication-status",
    "scout-received-workdown",
    "scout-connections",
    "scout-operational-logs",
  ]);
  expect(manifest.modules.action).toEqual([
    expect.objectContaining({
      key: "scout-read-docs",
      name: "Read Documentation",
      function: "read-documentation",
      actionVerb: "GET",
      inputs: {
        path: expect.objectContaining({ type: "string", required: true }),
      },
    }),
    expect.objectContaining({
      key: "scout-export",
      name: "Export Workdown",
      function: "preview-workdown",
      actionVerb: "GET",
      inputs: {
        profile: expect.objectContaining({ type: "string", required: true }),
        issue: expect.objectContaining({ type: "string", required: true }),
      },
    }),
    expect.objectContaining({
      key: "scout-exchange-status",
      name: "Check Exchange status",
      function: "check-exchange-status",
      actionVerb: "GET",
      inputs: {
        connection: expect.objectContaining({ type: "string", required: true }),
        document: expect.objectContaining({ type: "string", required: true }),
      },
    }),
    expect.objectContaining({
      key: "scout-publication-status",
      name: "Check Publication status",
      function: "check-publication",
      actionVerb: "GET",
      inputs: {
        connection: expect.objectContaining({ type: "string", required: true }),
        document: expect.objectContaining({ type: "string", required: true }),
      },
    }),
    expect.objectContaining({
      key: "scout-received-workdown",
      name: "Read Received Workdown",
      function: "read-received-workdown",
      actionVerb: "GET",
      inputs: {
        connection: expect.objectContaining({ type: "string", required: true }),
        document: expect.objectContaining({ type: "string", required: true }),
      },
    }),
    expect.objectContaining({
      key: "scout-connections",
      function: "list-connections",
      actionVerb: "GET",
    }),
    expect.objectContaining({
      key: "scout-operational-logs",
      function: "read-operational-logs",
      actionVerb: "GET",
    }),
  ]);
  expect(
    manifest.modules.function.find(
      (entry: { key: string }) => entry.key === "check-exchange-status",
    )?.handler,
  ).toBe("scout/exchange-status-action.checkExchangeStatus");
  expect(
    manifest.modules.function.find(
      (entry: { key: string }) => entry.key === "check-publication",
    )?.handler,
  ).toBe("scout/publication-status-action.checkPublicationStatus");
  expect(
    manifest.modules.function.find(
      (entry: { key: string }) => entry.key === "read-received-workdown",
    )?.handler,
  ).toBe("scout/received-workdown-action.readReceivedWorkdown");
  const entry = manifest.modules.function.find(
    (entry: { key: string }) => entry.key === "preview-workdown",
  );
  expect(entry?.handler).toBe("scout/export-action.previewWorkdown");
  expect(
    manifest.modules.function.find(
      (entry: { key: string }) => entry.key === "read-documentation",
    )?.handler,
  ).toBe("scout/docs-action.readDocumentation");
});
