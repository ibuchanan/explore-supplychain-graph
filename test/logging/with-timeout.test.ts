import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withTimeout } from "../../src/logging/with-timeout";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("returns the value when work finishes before the deadline", async () => {
  await expect(withTimeout(Promise.resolve("written"), 100)).resolves.toBe(
    "written",
  );
});

it("rejects at the deadline when work is still pending", async () => {
  const result = withTimeout(new Promise(() => {}), 100);
  const assertion = expect(result).rejects.toThrow("Deadline exceeded");
  await vi.advanceTimersByTimeAsync(100);
  await assertion;
}, 500);

it("clears the deadline timer when work finishes early", async () => {
  await withTimeout(Promise.resolve(), 100);
  expect(vi.getTimerCount()).toBe(0);
});
