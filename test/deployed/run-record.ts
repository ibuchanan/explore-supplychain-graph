import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import type { Reporter } from "vitest/node";

/** The subset of a Vitest test module a run record needs. */
export interface ReportedModule {
  readonly relativeModuleId: string;
  state(): string;
  errors(): ReadonlyArray<unknown>;
  meta(): { contractSha256?: string };
  readonly children: {
    allTests(): Iterable<{ fullName: string; result(): { state: string } }>;
  };
}

interface RunContext {
  recordedAt: string;
  env: NodeJS.ProcessEnv;
  commit: string | null;
  workingTreeClean: boolean | null;
}

/**
 * Summarizes one deployed run without response content, URLs, or credentials.
 * Site and environment are the operator's declared target, not verified identity.
 */
export function buildRunRecord(
  modules: ReadonlyArray<ReportedModule>,
  result: string,
  unhandledErrors: number,
  context: RunContext,
) {
  const digests = new Set(
    modules.flatMap((module) => module.meta().contractSha256 ?? []),
  );
  return {
    recordedAt: context.recordedAt,
    result,
    site: context.env["FORGE_SITE"] ?? null,
    product: context.env["FORGE_PRODUCT"] ?? null,
    environment: context.env["FORGE_ENVIRONMENT"] ?? null,
    commit: context.commit,
    workingTreeClean: context.workingTreeClean,
    contractSha256: digests.size === 1 ? ([...digests][0] ?? null) : null,
    unhandledErrors,
    suites: modules.map((module) => {
      const counts = { passed: 0, failed: 0, skipped: 0, pending: 0 };
      const failedTests: string[] = [];
      for (const test of module.children.allTests()) {
        const { state } = test.result();
        if (state in counts) counts[state as keyof typeof counts]++;
        if (state === "failed") failedTests.push(test.fullName);
      }
      return {
        suite: module.relativeModuleId,
        state: module.state(),
        ...counts,
        failedTests,
        suiteErrors: module.errors().length,
      };
    }),
  };
}

function git(args: string[]) {
  try {
    return execFileSync("git", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

const runRecordFile = new URL("../deployed-runs.local.jsonl", import.meta.url);

/** Appends one Git-ignored JSON line per deployed run for release evidence. */
export const deployedRunRecorder: Reporter = {
  onTestRunEnd(modules, unhandledErrors, reason) {
    const status = git(["status", "--porcelain"]);
    const record = buildRunRecord(modules, reason, unhandledErrors.length, {
      recordedAt: new Date().toISOString(),
      env: process.env,
      commit: git(["rev-parse", "HEAD"]),
      workingTreeClean: status === null ? null : status === "",
    });
    appendFileSync(runRecordFile, `${JSON.stringify(record)}\n`);
  },
};
