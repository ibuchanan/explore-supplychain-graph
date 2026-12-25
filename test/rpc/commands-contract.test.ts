import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { generateContract as generateLibraryContract } from "@forge-ahead/rpc/generator";
import { describe, expect, it } from "vitest";
import { generateContract } from "../../scripts/command-contract.mjs";
import {
  inputValidators,
  outputValidators,
  validateRetryStageStatus,
} from "../../src/rpc/generated/validators.js";
import commands from "../../src/rpc/openrpc.json";
import { validateWorkdown } from "../../src/workdown/workdown-validation";
import { validateOpenRpc } from "./openrpc";

const fixture = (name: string) =>
  readFileSync(
    new URL(`../fixtures/workdown-export/${name}.workdown`, import.meta.url),
    "utf8",
  );

describe("application Command contract", () => {
  it("declares latest-only Publication status and its identity-only JSON-RPC notification", () => {
    const method = commands.methods.find(
      (method) => method.name === "publication.status",
    );
    expect(
      method?.examples.slice(0, 3).map((example) => {
        const {
          ingestion: _i,
          notification: _n,
          ...value
        } = example.result.value as Record<string, unknown>;
        return value;
      }),
    ).toEqual([
      {
        connection: "development-loopback",
        loopback: true,
        document:
          "ari:cloud:jira:00000000-0000-4000-8000-000000000001:issue/10042",
        retainedSequence: 2,
        publishedSequence: 2,
      },
      {
        connection: "development-loopback",
        loopback: true,
        document:
          "ari:cloud:jira:00000000-0000-4000-8000-000000000001:issue/10042",
        retainedSequence: 3,
        publishedSequence: 2,
      },
      {
        connection: "development-loopback",
        loopback: true,
        document:
          "ari:cloud:jira:00000000-0000-4000-8000-000000000001:issue/10043",
        retainedSequence: 1,
        publishedSequence: null,
      },
    ]);
    expect(commands).not.toHaveProperty("x-events");
    expect(commands["x-notifications"]?.[0]).toMatchObject({
      name: "publication.published",
      description: expect.stringContaining("JSON-RPC 2.0 notification"),
      payload: {
        required: [
          "connection",
          "loopback",
          "document",
          "updateSequenceNumber",
        ],
        additionalProperties: false,
      },
    });
  });
  it("loads generated validators in native ESM and preserves Unicode length validation", () => {
    expect(() =>
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import assert from 'node:assert/strict';
           import { outputValidators } from './src/rpc/generated/validators.js';
           const result = { connection: 'development-loopback', loopback: true,
             document: '😀', updateSequenceNumber: 1, workdown: '😀' };
           assert.equal(outputValidators['document.get'](result), true);
           assert.equal(outputValidators['document.get']({ ...result, workdown: '' }), false);`,
        ],
        { cwd: new URL("../..", import.meta.url), stdio: "pipe" },
      ),
    ).not.toThrow();
  });

  it("declares generated validator helpers as production dependencies", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    );
    const validators = readFileSync(
      new URL("../../src/rpc/generated/validators.js", import.meta.url),
      "utf8",
    );
    const helpers = [...validators.matchAll(/(?:require\(|from )"([^"]+)"/g)];
    expect(helpers.length).toBeGreaterThan(0);
    for (const [, specifier] of helpers) {
      const dependency = specifier?.startsWith("@")
        ? specifier.split("/").slice(0, 2).join("/")
        : specifier?.split("/")[0];
      expect(manifest.dependencies).toHaveProperty(dependency as string);
    }
  });
  it("validates every approved example and rejects non-safe-integer output sequences", () => {
    for (const method of commands.methods) {
      const name = method.name as keyof typeof inputValidators;
      for (const example of method.examples) {
        expect(
          inputValidators[name](
            Object.fromEntries(
              example.params.map((param) => [param.name, param.value]),
            ),
          ),
        ).toBe(true);
        expect(outputValidators[name](example.result.value)).toBe(true);
      }
    }
    const example = commands.methods.find(
      (method) => method.name === "exchange.start",
    )?.examples[0]?.result.value;
    for (const updateSequenceNumber of [
      0,
      -1,
      1.5,
      9007199254740992,
      "1",
      null,
    ])
      expect(
        outputValidators["exchange.start"]({
          ...(example as object),
          updateSequenceNumber,
        }),
      ).toBe(false);
  });

  it("bounds patterned strings at their pattern's own maximum length", () => {
    const invitation = commands.methods.find(
      (method) => method.name === "connections.invite",
    )?.examples[0]?.result.value as Record<string, unknown>;
    const accepts = (change: Record<string, unknown>) =>
      outputValidators["connections.invite"]({ ...invitation, ...change });
    const secret = "A".repeat(43);
    const uuid = "77777777-7777-4777-8777-777777777777";
    expect(accepts({ bootstrapSecret: secret })).toBe(true);
    expect(accepts({ bootstrapSecret: `${secret}A` })).toBe(false);
    expect(accepts({ connectionId: uuid })).toBe(true);
    expect(accepts({ connectionId: `${uuid}7` })).toBe(false);
  });

  it("validates RetryStageStatus directly from the contract component", () => {
    const status = {
      state: "retrying",
      sequence: 2,
      lastSuccessfulSequence: 1,
      attempts: 1,
      lastFailure: "unavailable",
      nextAttemptAt: "2026-01-01T00:00:00.000Z",
    };
    expect(validateRetryStageStatus(status)).toBe(true);
    expect(validateRetryStageStatus({ ...status, sequence: 0 })).toBe(false);
    expect(validateRetryStageStatus({ ...status, attempts: 5 })).toBe(false);
    expect(validateRetryStageStatus({ ...status, extra: true })).toBe(false);
  });

  it("is a valid OpenRPC document", () => {
    expect(
      validateOpenRpc(commands),
      JSON.stringify(validateOpenRpc.errors),
    ).toBe(true);
  });

  it("provides a valid rich-description Workdown example", () => {
    const example = commands.methods[0]?.examples[0]?.result.value;
    expect(validateWorkdown(example)).toBe(true);
    expect(example).toContain("\n## Description\n\n**Acceptance criteria**");
    expect(example).toContain("[media omitted]");
  });

  it("does not declare the reserved discovery method", () => {
    expect(commands.methods.map((method) => method.name)).toEqual([
      "workdown.export",
      "docs.read",
      "exchange.start",
      "document.get",
      "exchange.status",
      "publication.status",
      "logs.list",
      "connections.invite",
      "connections.import",
      "connections.list",
      "connections.accept",
      "connections.revoke",
      "webhooks.set",
      "webhooks.get",
      "bugSharing.set",
      "bugSharing.get",
    ]);
  });

  it("says withdrawal stages never report running while keeping the shared enum", () => {
    const stage = commands.components.schemas.WithdrawalStageStatus;
    expect(stage.description).toContain("Withdrawal never reports `running`");
    expect(stage.properties.state).toMatchObject({
      enum: expect.arrayContaining(["pending", "running", "retrying"]),
    });
  });

  it("says a revocation notification fails once its window closes unacknowledged", () => {
    const { revocationNotification } =
      commands.components.schemas.ConnectionSummary.properties;
    expect(revocationNotification.description).toContain(
      "the ten-minute notification window closed",
    );
  });

  it("is accepted by the contract generator with the reviewed web policy", () => {
    const { policy } = generateContract(commands, "src/rpc/openrpc.json");
    expect(policy).toContain("workdown.export");
    expect(policy).toContain("asUser");
    expect(policy).toContain("standard");
  });

  // Schema annotations wait on the upstream profile request (ticket 31), so
  // set them aside; every other profile rule, including bounds, must hold.
  it("is accepted by the library generator's bounded profile apart from schema annotations", () => {
    const annotations = new Set(["title", "description", "examples"]);
    const strip = (schema: unknown): unknown =>
      Array.isArray(schema)
        ? schema.map(strip)
        : schema && typeof schema === "object"
          ? Object.fromEntries(
              Object.entries(schema)
                .filter(([key]) => !annotations.has(key))
                .map(([key, value]) => [
                  key,
                  ["enum", "const", "required"].includes(key)
                    ? value
                    : strip(value),
                ]),
            )
          : schema;
    const catalog = structuredClone(commands);
    catalog.components.schemas = strip(
      catalog.components.schemas,
    ) as typeof catalog.components.schemas;
    for (const method of catalog.methods) {
      for (const param of method.params)
        param.schema = strip(param.schema) as typeof param.schema;
      method.result.schema = strip(
        method.result.schema,
      ) as typeof method.result.schema;
    }
    expect(() =>
      generateLibraryContract(catalog, "src/rpc/openrpc.json"),
    ).not.toThrow();
  });

  it("emits each reviewed web policy as only its execution mode and audit level", () => {
    const { policy } = generateContract(commands, "src/rpc/openrpc.json");
    const emitted: Record<string, object> = JSON.parse(
      policy.slice(policy.indexOf("{"), policy.lastIndexOf("}") + 1),
    );
    expect(emitted["workdown.export"]).toEqual({
      execution: "asUser",
      audit: "standard",
    });
    expect(emitted["connections.revoke"]).toEqual({
      execution: "asApp",
      audit: "critical",
    });
  });
});

describe("workdown.export golden fixtures", () => {
  it.each(["epic-empty-description", "epic-plain-description"])(
    "%s is LF-only, BOM-free, and ends with exactly one newline",
    (name) => {
      const text = fixture(name);
      expect(text.startsWith("---\n")).toBe(true);
      expect(text).not.toContain("\r");
      expect(text.charCodeAt(0)).not.toBe(0xfeff);
      expect(text.endsWith("\n")).toBe(true);
      expect(text.endsWith("\n\n")).toBe(false);
    },
  );

  it("uses the specified empty-description paragraph", () => {
    expect(fixture("epic-empty-description")).toContain(
      "\n## Description\n\nNo description provided.\n",
    );
  });
});
