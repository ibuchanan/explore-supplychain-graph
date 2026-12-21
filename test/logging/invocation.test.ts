import { getAppContext } from "@forge/api";
import { err } from "@forge-ahead/errors";
import { afterEach, expect, it, vi } from "vitest";
import { observeInvocation } from "../../src/logging/invocation";
import * as events from "../../src/logging/log-events";
import { withOperationalLogs } from "../../src/logging/logging";

vi.mock("@forge/api", async (original) => ({
  ...(await original<typeof import("@forge/api")>()),
  getAppContext: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
});

it.each([
  ["DEVELOPMENT", true],
  ["STAGING", true],
  ["PRODUCTION", false],
  ["UNKNOWN", false],
  [undefined, false],
] as const)(
  "gates Forge-only exception details in %s",
  async (environmentType, enabled) => {
    vi.mocked(getAppContext).mockImplementation(() => {
      if (environmentType === undefined) throw new Error("Missing context");
      return {
        environmentType,
        installationAri: { installationId: "test-installation" },
        environmentAri: { environmentId: "test-environment" },
      } as ReturnType<typeof getAppContext>;
    });
    const stored = vi.spyOn(events, "persistEvent").mockResolvedValue();
    const output = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = new TypeError("private error", {
      cause: new Error("private cause"),
    });
    failure.name = "private name";
    await expect(
      withOperationalLogs(() =>
        observeInvocation("retry", () => {
          throw failure;
        }),
      ),
    ).rejects.toBe(failure);
    expect(output).toHaveBeenCalledTimes(1);
    const line = String(output.mock.calls[0]?.[0]);
    expect(JSON.parse(line).exceptionKind).toBe(
      enabled ? "type-error" : undefined,
    );
    expect(line).not.toContain("private");
    expect(stored).not.toHaveBeenCalled();
  },
);

it("reports a returned Err once without serializing it", async () => {
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  const failure = err("private result");
  await expect(observeInvocation("retry", () => failure)).resolves.toBe(
    failure,
  );
  expect(output).toHaveBeenCalledTimes(1);
  const line = String(output.mock.calls[0]?.[0]);
  expect(JSON.parse(line)).toMatchObject({ outcome: "failure" });
  expect(line).not.toContain("private result");
});

it("does not replace a return value when classification fails", async () => {
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  const result = { body: "private response" };
  await expect(
    observeInvocation(
      "webtrigger",
      () => result,
      () => {
        throw new Error("private classifier error");
      },
    ),
  ).resolves.toBe(result);
  expect(output).toHaveBeenCalledTimes(1);
  const line = String(output.mock.calls[0]?.[0]);
  expect(JSON.parse(line)).toMatchObject({ outcome: "failure" });
  expect(line).not.toContain("private");
});

it("preserves success and the original rejection when the log sink throws", async () => {
  const failLogging = () => {
    throw new Error("log sink failed");
  };
  vi.spyOn(console, "info").mockImplementation(failLogging);
  vi.spyOn(console, "error").mockImplementation(failLogging);
  const result = { returned: true };
  const failure = new Error("handler failed");
  await expect(observeInvocation("retry", () => result)).resolves.toBe(result);
  await expect(
    observeInvocation("retry", () => Promise.reject(failure)),
  ).rejects.toBe(failure);
});
