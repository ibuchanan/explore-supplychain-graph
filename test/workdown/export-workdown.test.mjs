import { expect, it, vi } from "vitest";
import { exportWorkdown } from "../../scripts/export-workdown.mjs";

const env = {
  WORKDOWN_RPC_URL: "https://example.com/rpc",
  WORKDOWN_TEST_EMAIL: "demo@example.com",
  WORKDOWN_TEST_API_TOKEN: "test-token",
};

it("exports MOBL-4 by default and accepts another issue key", async () => {
  for (const issue of [undefined, "DEMO-12"]) {
    const request = vi
      .fn()
      .mockResolvedValue(
        Response.json({ jsonrpc: "2.0", id: "cloud", result: "# Demo\n" }),
      );
    await expect(exportWorkdown(issue, env, request)).resolves.toBe("# Demo\n");
    const [url, options] = request.mock.calls[0];
    expect(url).toBe(env.WORKDOWN_RPC_URL);
    expect(options.method).toBe("POST");
    expect(options.redirect).toBe("error");
    expect(options.headers.Authorization).toBe(
      `Basic ${Buffer.from("demo@example.com:test-token").toString("base64")}`,
    );
    expect(JSON.parse(options.body)).toEqual({
      jsonrpc: "2.0",
      id: "cloud",
      method: "workdown.export",
      params: { profile: "jira-epic", issue: issue ?? "MOBL-4" },
    });
  }
});

it("rejects HTTP errors, RPC errors, and invalid export results", async () => {
  for (const response of [
    new Response("private upstream details", { status: 503 }),
    Response.json({
      jsonrpc: "2.0",
      id: "cloud",
      error: { code: -32004, message: "private upstream details" },
    }),
    Response.json({ jsonrpc: "2.0", id: "cloud", result: {} }),
    Response.json({ jsonrpc: "2.0", id: "cloud", result: "" }),
  ]) {
    await expect(
      exportWorkdown("MOBL-4", env, vi.fn().mockResolvedValue(response)),
    ).rejects.toThrow(/HTTP status 503|JSON-RPC code -32004|invalid Workdown/);
  }
});
