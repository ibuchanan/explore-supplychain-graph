import { readFileSync } from "node:fs";
import { publishedDocument } from "@forge-ahead/rpc";
import { describe, expect, it, vi } from "vitest";
import catalog from "../../src/rpc/openrpc.json";
import {
  createDeployedRpc,
  parseDeployedScenarios,
  parseSequenceFixture,
  requireCurrentDeployment,
  requireDeployedEpic,
} from "./harness";

it("requires a valid shared demo Epic key without disclosing invalid values", () => {
  expect(requireDeployedEpic({ WORKDOWN_TEST_ISSUE: "DEMO-123" })).toBe(
    "DEMO-123",
  );
  for (const env of [{}, { WORKDOWN_TEST_ISSUE: "private/invalid" }])
    expect(() => requireDeployedEpic(env)).toThrow(
      "Set WORKDOWN_TEST_ISSUE to an approved demo Epic key through SecretSpec",
    );
});

const scenario = (start_date: unknown = "2026-11-17") => ({
  issues: {
    epic: {
      key: "EXAMPLE-123",
      projectType: "company-managed",
      expected: {
        start_date,
        children: [],
        description: "No description provided.",
      },
    },
  },
});

it("loads named issue expectations including explicit omission", () => {
  for (const date of ["2026-11-17", null]) {
    const value = scenario(date);
    expect(parseDeployedScenarios(JSON.stringify(value))).toEqual(value);
  }
  expect(
    parseDeployedScenarios(
      readFileSync(
        new URL("../deployed.example.json", import.meta.url),
        "utf8",
      ),
    ).issues,
  ).toHaveProperty("epicWithStartDate");
});

it.each([
  "private malformed input",
  JSON.stringify({ issues: {} }),
  JSON.stringify({
    issues: {
      epic: {
        key: "EXAMPLE-123",
        projectType: "company-managed",
        expected: {},
      },
    },
  }),
  JSON.stringify(scenario("2026-02-30")),
  JSON.stringify(scenario("not-a-date")),
  JSON.stringify({
    issues: { epic: { ...scenario().issues.epic, projectType: "unknown" } },
  }),
  JSON.stringify({ issues: { epic: { ...scenario().issues.epic, key: "" } } }),
  JSON.stringify({
    issues: {
      epic: {
        ...scenario().issues.epic,
        expected: { start_date: null, typo: "private" },
      },
    },
  }),
])(
  "rejects invalid configuration without exposing its contents (case %#)",
  (text) => {
    expect(() => parseDeployedScenarios(text)).toThrow(/content suppressed/);
  },
);

it.each([
  { start_date: null },
  { start_date: null, children: ["EXAMPLE-1", "EXAMPLE-1"] },
  { start_date: null, children: ["invalid"] },
  { errorCode: -32006, children: [] },
])(
  "rejects missing or invalid child expectations before cloud calls (case %#)",
  (expected) => {
    const value = scenario();
    expect(() =>
      parseDeployedScenarios(
        JSON.stringify({
          issues: { epic: { ...value.issues.epic, expected } },
        }),
      ),
    ).toThrow(/content suppressed/);
  },
);

it("loads an independent rich-description expectation and rejects missing or invalid values", () => {
  const value = scenario();
  const expected = {
    ...value.issues.epic.expected,
    description: "**Acceptance**\n\n- First\n\n```\n## code\n```",
  };
  expect(
    parseDeployedScenarios(
      JSON.stringify({ issues: { epic: { ...value.issues.epic, expected } } }),
    ).issues["epic"]?.expected,
  ).toEqual(expected);
  for (const description of [undefined, null, 42, "", "text\r\n"]) {
    expect(() =>
      parseDeployedScenarios(
        JSON.stringify({
          issues: {
            epic: {
              ...value.issues.epic,
              expected: { ...expected, description },
            },
          },
        }),
      ),
    ).toThrow(/content suppressed/);
  }
});

it("loads explicit eligibility failure expectations without a Start date", () => {
  const value = scenario();
  const text = JSON.stringify(value).replace(
    '"start_date":"2026-11-17","children":[],"description":"No description provided."',
    '"errorCode":-32006',
  );
  expect(parseDeployedScenarios(text).issues["epic"]?.expected).toEqual({
    errorCode: -32006,
  });
});

const env = {
  WORKDOWN_RPC_URL: "https://example.invalid/private",
  WORKDOWN_TEST_EMAIL: "synthetic@example.invalid",
  WORKDOWN_TEST_API_TOKEN: "synthetic-token",
};
const response = (value: unknown) => new Response(JSON.stringify(value));
const envelope = { jsonrpc: "2.0", id: "cloud", result: { ok: true } };

describe("deployed RPC helper", () => {
  it("sends authenticated JSON-RPC without redirects and allows an unauthenticated probe", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => response(envelope));
    const call = createDeployedRpc(env, request);
    expect(await call("rpc.discover", {})).toEqual({
      status: 200,
      result: { ok: true },
    });
    const init = request.mock.calls[0]?.[1];
    expect(init?.redirect).toBe("error");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.headers).toHaveProperty(
      "Authorization",
      `Basic ${Buffer.from(`${env.WORKDOWN_TEST_EMAIL}:${env.WORKDOWN_TEST_API_TOKEN}`).toString("base64")}`,
    );
    expect(JSON.parse(init?.body as string)).toEqual({
      jsonrpc: "2.0",
      id: "cloud",
      method: "rpc.discover",
      params: {},
    });
    await call("rpc.discover", {}, false);
    expect(request.mock.calls[1]?.[1]?.headers).not.toHaveProperty(
      "Authorization",
    );
  });

  it("returns only the expected RPC error code and rejects accidental success", async () => {
    const call = createDeployedRpc(
      env,
      vi.fn<typeof fetch>().mockResolvedValue(
        response({
          jsonrpc: "2.0",
          id: "cloud",
          error: {
            code: -32006,
            message: "private",
            data: { remediation: {} },
          },
        }),
      ),
    );
    expect(
      await call("workdown.export", {}, true, -32006, { remediation: {} }),
    ).toEqual({ status: 200, errorCode: -32006 });
    await expect(
      createDeployedRpc(
        env,
        vi.fn<typeof fetch>().mockResolvedValue(response(envelope)),
      )("workdown.export", {}, true, -32006),
    ).rejects.toThrow(/Expected RPC failure/);
  });
  it("rejects an expected RPC error whose data does not match, without exposing it", async () => {
    const call = createDeployedRpc(
      env,
      vi.fn<typeof fetch>().mockResolvedValue(
        response({
          jsonrpc: "2.0",
          id: "cloud",
          error: { code: -32602, message: "private", data: "private data" },
        }),
      ),
    );
    await expect(
      call("workdown.export", {}, true, -32602, { remediation: {} }),
    ).rejects.toThrow(
      /^Deployed RPC error data did not match; response content suppressed$/,
    );
  });

  it("requires connection credentials and HTTPS before making requests", () => {
    const request = vi.fn<typeof fetch>();
    expect(() => createDeployedRpc({}, request)).toThrow(/WORKDOWN_RPC_URL/);
    for (const url of [
      "http://example.invalid",
      "https://user:secret@example.invalid",
      "invalid-private-url",
    ])
      expect(() =>
        createDeployedRpc({ ...env, WORKDOWN_RPC_URL: url }, request),
      ).toThrow(/HTTPS/);
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects an incomplete JSON-RPC error instead of accepting its code", async () => {
    const call = createDeployedRpc(
      env,
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          response({ jsonrpc: "2.0", id: "cloud", error: { code: -32006 } }),
        ),
    );
    await expect(call("workdown.export", {}, true, -32006)).rejects.toThrow(
      /response content suppressed/,
    );
  });

  it("returns HTTP status without exposing error bodies", async () => {
    const call = createDeployedRpc(
      env,
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response("private", { status: 401 })),
    );
    expect(await call("rpc.discover", {})).toEqual({
      status: 401,
      result: undefined,
    });
  });

  it.each([
    [
      "transport",
      () => Promise.reject(new Error("private token and URL")),
      /connection details suppressed/,
    ],
    [
      "invalid JSON",
      () => Promise.resolve(new Response("private malformed response")),
      /response content suppressed/,
    ],
    [
      "RPC failure",
      () =>
        Promise.resolve(
          response({
            jsonrpc: "2.0",
            id: "cloud",
            error: { code: -32004, message: "private" },
          }),
        ),
      /code -32004; response content suppressed/,
    ],
    [
      "missing result",
      () => Promise.resolve(response({ jsonrpc: "2.0", id: "cloud" })),
      /response content suppressed/,
    ],
    [
      "wrong envelope",
      () => Promise.resolve(response({ ...envelope, id: "private" })),
      /response content suppressed/,
    ],
  ] as const)("sanitizes %s failures", async (_name, request, message) => {
    await expect(
      createDeployedRpc(env, request)("workdown.export", {
        issue: "EXAMPLE-123",
      }),
    ).rejects.toThrow(message);
  });
});

describe("stale deployment gate", () => {
  const discovered = (status: number, result: unknown) =>
    vi.fn(async () => ({ status, result }));

  it("returns the verified digest for a deployment serving the library's published view", async () => {
    const call = discovered(200, publishedDocument(catalog));
    await expect(requireCurrentDeployment(call)).resolves.toEqual({
      digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    });
    expect(call).toHaveBeenCalledWith("rpc.discover", {});
  });

  it("rejects a different contract without exposing it", async () => {
    const stale = {
      ...publishedDocument(catalog),
      methods: [{ name: "private" }],
    };
    await expect(
      requireCurrentDeployment(discovered(200, stale)),
    ).rejects.toThrow(/differs from src\/rpc\/openrpc\.json.*suppressed/);
  });

  it("reports HTTP 424 as an infrastructure block without exposing the response", async () => {
    await expect(
      requireCurrentDeployment(discovered(424, "private response")),
    ).rejects.toThrow(
      /^Deployed verification blocked by infrastructure: rpc\.discover returned HTTP 424; discovery and dependent tests did not run; response content suppressed$/,
    );
  });

  it("reports a failed discovery by status only", async () => {
    await expect(
      requireCurrentDeployment(discovered(401, undefined)),
    ).rejects.toThrow("Deployed discovery returned HTTP 401");
  });
});

describe("sequence fixture record", () => {
  const cloudId = "00000000-0000-4000-8000-000000000001";

  it("accepts legacy and site-bound records", () => {
    for (const record of [
      { key: "EXAMPLE-19", restoration: "verified", sequences: [1, 2, 3] },
      { key: "EXAMPLE-19", cloudId, restoration: "pending" },
    ])
      expect(parseSequenceFixture(JSON.stringify(record))).toEqual(record);
  });

  it.each([
    "private malformed input",
    JSON.stringify({ key: "private/invalid", restoration: "verified" }),
    JSON.stringify({ key: "EXAMPLE-19", restoration: "unknown" }),
    JSON.stringify({
      key: "EXAMPLE-19",
      cloudId: "private",
      restoration: "pending",
    }),
    JSON.stringify({
      key: "EXAMPLE-19",
      restoration: "verified",
      sequences: [1, 2],
    }),
  ])("rejects an invalid record without its contents (case %#)", (text) => {
    expect(() => parseSequenceFixture(text)).toThrow(
      /delete it to create a new disposable Epic; content suppressed/,
    );
  });
});
