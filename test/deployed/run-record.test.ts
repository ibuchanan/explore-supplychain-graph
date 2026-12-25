import { expect, it } from "vitest";
import { buildRunRecord, type ReportedModule } from "./run-record";

const module = (
  states: Array<[string, string]>,
  errors: unknown[] = [],
): ReportedModule => ({
  relativeModuleId: "test/example/example.deployed.test.ts",
  state: () =>
    states.some(([, state]) => state === "failed") ? "failed" : "passed",
  errors: () => errors,
  meta: () => ({}),
  children: {
    allTests: () =>
      states.map(([fullName, state]) => ({
        fullName,
        result: () => ({ state }),
      })),
  },
});

const context = {
  recordedAt: "2026-12-24T00:00:00.000Z",
  env: {
    FORGE_SITE: "example.atlassian.net",
    FORGE_PRODUCT: "jira",
    FORGE_ENVIRONMENT: "development",
    WORKDOWN_TEST_API_TOKEN: "synthetic-secret",
    WORKDOWN_RPC_URL: "https://example.invalid/private",
  },
  commit: "0123456789abcdef",
  workingTreeClean: true,
};

it("records the target, version, and per-suite outcome of a deployed run", () => {
  expect(
    buildRunRecord(
      [
        module([
          ["exports epic", "passed"],
          ["rejects secured epic", "skipped"],
          ["starts epic", "failed"],
        ]),
      ],
      "failed",
      0,
      context,
    ),
  ).toEqual({
    recordedAt: context.recordedAt,
    result: "failed",
    site: "example.atlassian.net",
    product: "jira",
    environment: "development",
    commit: "0123456789abcdef",
    workingTreeClean: true,
    contractSha256: null,
    unhandledErrors: 0,
    suites: [
      {
        suite: "test/example/example.deployed.test.ts",
        state: "failed",
        passed: 1,
        failed: 1,
        skipped: 1,
        pending: 0,
        failedTests: ["starts epic"],
        suiteErrors: 0,
      },
    ],
  });
});

it("never records credentials, endpoints, or error content", () => {
  const record = JSON.stringify(
    buildRunRecord(
      [module([], [new Error("private response content")])],
      "failed",
      1,
      context,
    ),
  );
  for (const secret of ["synthetic-secret", "example.invalid", "private"])
    expect(record).not.toContain(secret);
  expect(JSON.parse(record).suites[0].suiteErrors).toBe(1);
});

it("records the verified discovery digest from suite metadata, not the local catalog", () => {
  const contractSha256 = `sha256:${"b".repeat(64)}`;
  const verified = { ...module([]), meta: () => ({ contractSha256 }) };
  expect(buildRunRecord([verified], "passed", 0, context).contractSha256).toBe(
    contractSha256,
  );
  expect(
    buildRunRecord([module([])], "failed", 0, context).contractSha256,
  ).toBeNull();
});

it("records an undeclared target as unknown rather than assuming defaults", () => {
  const record = buildRunRecord([], "interrupted", 0, { ...context, env: {} });
  expect(record).toMatchObject({
    site: null,
    product: null,
    environment: null,
  });
});
