import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  inputValidators,
  outputValidators,
  validateRetryStageStatus,
} from "../../src/rpc/generated/validators.js";
import { reviewedPolicy } from "../../src/rpc/generated/reviewed-policy";
import commands from "../../src/rpc/openrpc.json";
import { validateWorkdown } from "../../src/workdown/workdown-validation";
import { validateOpenRpc } from "./openrpc";

describe("application Command contract", () => {
  it("declares the identity-only Publication notification", () => {
    expect(commands).not.toHaveProperty("x-events");
    const notification = commands["x-notifications"].find(
      ({ name }) => name === "publication.published",
    );
    expect(notification).toMatchObject({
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
           import { validateFrontmatter } from './src/generated/frontmatter.js';
           import { outputValidators, validateDocumentId } from './src/rpc/generated/validators.js';
           const document = '😀'.repeat(1024);
           assert.equal(validateDocumentId(document), true);
           assert.equal(validateDocumentId(document + 'x'), false);
           assert.equal(validateFrontmatter({}), false);
           const result = { connection: 'development-loopback', loopback: true,
             document: '😀', updateSequenceNumber: 1, workdown: '😀' };
           assert.equal(outputValidators['document.get'](result), true);
           assert.equal(outputValidators['document.get']({ ...result, workdown: '' }), false);`,
        ],
        { cwd: new URL("../..", import.meta.url), stdio: "pipe" },
      ),
    ).not.toThrow();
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

  it("provides a valid Workdown export example", () => {
    const method = commands.methods.find(
      ({ name }) => name === "workdown.export",
    );
    expect(validateWorkdown(method?.examples[0]?.result.value)).toBe(true);
  });

  it("does not declare the reserved discovery method", () => {
    expect(commands.methods.map((method) => method.name)).not.toContain(
      "rpc.discover",
    );
  });

  it("retains the shared stage states for Withdrawal compatibility", () => {
    const stage = commands.components.schemas.WithdrawalStageStatus;
    expect(stage.properties.state).toMatchObject({
      enum: expect.arrayContaining(["pending", "running", "retrying"]),
    });
  });

  it("emits each reviewed policy as its call paths, execution mode, audit level and Authorities", () => {
    expect(reviewedPolicy["workdown.export"]).toEqual({
      callPath: ["web", "action"],
      execution: "asUser",
      audit: "standard",
    });
    expect(reviewedPolicy["connections.revoke"]).toEqual({
      callPath: ["web", "resolver"],
      execution: "asApp",
      audit: "critical",
      authority: ["jira:administer"],
    });
  });
});
