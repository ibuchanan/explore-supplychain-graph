import "../logging/audit-runtime";

import { readFileSync } from "node:fs";
import { err, ok } from "@forge-ahead/errors";
import { createReviewedDispatcher, type UserReader } from "@forge-ahead/rpc";
import { afterEach, describe, expect, it, vi } from "vitest";
import { options } from "../../src/rpc";
import { descriptionText } from "../../src/workdown/workdown-description";
import {
  call,
  callResult,
  cloudId,
  epic,
  failure,
} from "./workdown-export-harness";

const checkReference = {
  remediation: {
    action: "check_reference_and_access",
    message: "Check the local Jira issue reference and your access to it.",
  },
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const reader: UserReader = async () => ({ status: 200, body: undefined });
const jiraAuthorization = async () =>
  Response.json({ permissions: { ADMINISTER: { havePermission: true } } });
const correctInput = {
  remediation: {
    action: "correct_input",
    message: "Provide a local Jira issue key, ID, or canonical issue URL.",
  },
};

describe("workdown.export", () => {
  it("exports a same-site browse link without an explicit profile", async () => {
    const workdown = await call({
      params: { issue: "https://source.example.com/browse/DEMO-42" },
    });
    expect(workdown).toContain("Publish partner availability");
  });

  it("rejects an off-site browse link before reading its issue", async () => {
    const issueRead = vi.fn();
    const refused = await failure(
      callResult({
        params: { issue: "https://other.example.com/browse/DEMO-42" },
        route: (url) => {
          if (url.pathname.includes("/issue/")) issueRead();
          return undefined;
        },
      }),
    );
    expect(refused.code).toBe(-32602);
    expect(issueRead).not.toHaveBeenCalled();
  });

  it("returns corrective guidance directly from the Command dispatcher", async () => {
    const response = await createReviewedDispatcher(options).dispatch(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "workdown.export",
        params: {},
      },
      {
        installation: { cloudId, apiBase: "https://api.atlassian.com" },
        principal: { accountId: "reader", authorization: jiraAuthorization },
        callPath: "web",
      },
      undefined,
      { reader },
    );
    expect(response).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32602, message: "Invalid params", data: correctInput },
    });
  });
  it("returns retry guidance directly from the Command dispatcher after a transient Jira read", async () => {
    const response = await createReviewedDispatcher(options).dispatch(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "workdown.export",
        params: { issue: "DEMO-42" },
      },
      {
        installation: { cloudId, apiBase: "https://api.atlassian.com" },
        principal: {
          accountId: "reader",
          authorization: async (path) =>
            path.startsWith("mypermissions?")
              ? jiraAuthorization()
              : new Response(null, { status: 503 }),
        },
        callPath: "web",
      },
      undefined,
      { reader },
    );
    expect(response).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: {
        code: -32006,
        message: "Eligibility undetermined",
        data: {
          remediation: {
            action: "retry_later",
            message: "Jira could not complete the read. Try again later.",
          },
        },
      },
    });
  });
  it("returns corrective guidance without changing the invalid params envelope", async () => {
    const refused = await failure(
      callResult({ params: { issue: "/browse/DEMO-42" } }),
    );
    expect(refused.kind).toBe("rpc");
    expect(refused.error).toEqual({
      code: -32602,
      message: "Invalid params",
      data: correctInput,
    });
  });
  it.each([
    ["root content", "unreadable"],
    ["nested content", [{ type: "paragraph", content: "unreadable" }]],
    ["nested node", [{ type: "paragraph", content: [null] }]],
    ["text node", [{ type: "paragraph", content: [{ type: "text" }] }]],
  ])("fails closed for malformed description %s", async (_label, content) => {
    const description = { type: "doc", version: 1, content };
    expect(
      descriptionText(description, "https://example.atlassian.net"),
    ).toEqual(err("invalid-description"));
    const refused = await failure(
      callResult({
        issue: {
          ...epic,
          fields: {
            ...epic.fields,
            description,
          },
        },
      }),
    );
    expect(refused.kind).toBe("rpc");
    expect(refused.error).toEqual({ code: -32603, message: "Internal error" });
  });
  it("returns identical bytes with reordered fields and labels", async () => {
    const a = { ...epic, fields: { ...epic.fields, labels: ["b", "a"] } };
    const b = {
      ...epic,
      fields: {
        ...Object.fromEntries(Object.entries(epic.fields).reverse()),
        labels: ["a", "b"],
      },
    } as typeof epic;
    expect(await call({ issue: a })).toEqual(await call({ issue: b }));
    expect(await call({ issue: a })).toEqual(await call({ issue: a }));
  });
  it("rejects invalid produced Frontmatter at the Command boundary", async () => {
    const fixture = readFileSync(
      new URL(
        "../fixtures/workdown-export/epic-empty-description.workdown",
        import.meta.url,
      ),
      "utf8",
    );
    const dispatcher = createReviewedDispatcher({
      ...options,
      handlers: {
        "workdown.export": async () =>
          ok(fixture.replace("format_version: 1", "format_version: 2")),
      },
    });
    const response = await dispatcher.dispatch(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "workdown.export",
        params: { issue: "DEMO-42" },
      },
      {
        installation: { cloudId, apiBase: "https://api.atlassian.com" },
        principal: { accountId: "reader", authorization: jiraAuthorization },
        callPath: "web",
      },
      undefined,
      { reader },
    );
    expect(response).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32603, message: "Internal error" },
    });
  });
  it.each(["", "   "])("rejects a blank issue %j", async (issue) => {
    expect((await failure(callResult({ params: { issue } }))).code).toBe(
      -32602,
    );
  });
  it("rejects a caller-supplied profile", async () => {
    const refused = await failure(
      callResult({ params: { profile: "jira-epic", issue: "DEMO-42" } }),
    );
    expect(refused.code).toBe(-32602);
  });
  it.each([403, 404])(
    "does not reveal an unreadable or missing issue (%s)",
    async (status) => {
      const refused = await failure(
        callResult({
          route: (url) =>
            url.pathname.includes("/issue/")
              ? new Response("private Jira diagnostics", { status })
              : undefined,
        }),
      );
      expect(refused.error).toEqual({
        code: -32001,
        message: "Not permitted",
        data: {
          remediation: {
            action: "check_reference_and_access",
            message:
              "Check the local Jira issue reference and your access to it.",
          },
        },
      });
    },
  );
  it("rejects a readable issue-secured Epic without disclosing its content", async () => {
    const output = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const refused = await failure(
        callResult({
          issue: {
            ...epic,
            fields: {
              ...epic.fields,
              summary: "private-secured-summary",
              security: { id: "10001", name: "private-security-level" },
            },
          },
        }),
      );
      expect(refused.kind).toBe("rpc");
      expect(refused.error).toEqual({
        code: -32005,
        message: "Issue ineligible",
        data: checkReference,
      });
      expect(JSON.stringify(output.mock.calls)).not.toContain("private-");
    } finally {
      output.mockRestore();
    }
  });
  it.each([undefined, {}, [], "", { id: 12 }, { id: "" }])(
    "fails closed when security is absent or ambiguous (case %#)",
    async (security) => {
      const refused = await failure(
        callResult({
          issue: {
            ...epic,
            fields: { ...epic.fields, security },
          },
        }),
      );
      expect(refused.kind).toBe("rpc");
      expect(refused.error).toEqual({
        code: -32006,
        message: "Eligibility undetermined",
        data: checkReference,
      });
    },
  );
  it("requests security explicitly and fails fast as the caller", async () => {
    const fieldsRead: string[][] = [];
    await call({
      route: (url) => {
        if (url.pathname.endsWith("/issue/DEMO-42")) {
          const fields = url.searchParams.get("fields")?.split(",") ?? [];
          expect(url.searchParams.get("failFast")).toBe("true");
          fieldsRead.push(fields);
        }
        return undefined;
      },
    });
    expect(fieldsRead).toEqual([
      ["issuetype"],
      expect.arrayContaining(["issuetype", "security"]),
    ]);
  });
  it.each([{}, { simplified: true }, { simplified: "false" }])(
    "does not authorize an unverified project type (case %#)",
    async (project) => {
      const refused = await failure(
        callResult({
          issue: {
            ...epic,
            fields: { ...epic.fields, project: { id: "10000", ...project } },
          },
        }),
      );
      expect(refused.error).toEqual({
        code: -32006,
        message: "Eligibility undetermined",
        data: checkReference,
      });
    },
  );
  it.each([429, 503, 400])(
    "only suggests retry for a classified transient eligibility read (%s)",
    async (status) => {
      let reads = 0;
      const refused = await failure(
        callResult({
          route: (url) => {
            if (!url.pathname.includes("/issue/")) return undefined;
            reads++;
            return new Response("private-upstream-error", { status });
          },
        }),
      );
      expect(refused.error).toEqual({
        code: -32006,
        message: "Eligibility undetermined",
        data: {
          remediation:
            status === 400
              ? {
                  action: "check_reference_and_access",
                  message:
                    "Check the local Jira issue reference and your access to it.",
                }
              : {
                  action: "retry_later",
                  message: "Jira could not complete the read. Try again later.",
                },
        },
      });
      expect(reads).toBe(1);
    },
  );
  it.each(["transport", "json", "fields"])(
    "fails closed on an invalid eligibility response (%s)",
    async (broken) => {
      const refused = await failure(
        callResult({
          route: (url) => {
            if (!url.pathname.includes("/issue/")) return undefined;
            if (broken === "transport")
              throw new Error("private-transport-detail");
            return broken === "json"
              ? new Response("private-invalid-json")
              : Response.json({ fields: null });
          },
        }),
      );
      expect(refused.error).toEqual({
        code: -32006,
        message: "Eligibility undetermined",
        data: checkReference,
      });
    },
  );
  it("returns profile guidance for a readable but unsupported issue type", async () => {
    const refused = await failure(
      callResult({
        issue: {
          ...epic,
          fields: {
            ...epic.fields,
            issuetype: { name: "Task", hierarchyLevel: 0, subtask: false },
          },
        },
      }),
    );
    expect(refused.error).toEqual({
      code: -32021,
      message: "Profile mismatch",
      data: {
        remediation: {
          action: "review_profile",
          message:
            "The work item did not match a supported Workdown profile. Choose another eligible local work item.",
        },
      },
    });
  });
});
