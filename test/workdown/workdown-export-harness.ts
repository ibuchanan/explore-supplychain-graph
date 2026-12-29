import "../logging/audit-runtime";
import { expect, vi } from "vitest";
import { runSync } from "../../src/index";
import {
  authorization,
  cloudId,
  harness,
  success,
} from "../support/installation";

export { failure } from "../support/installation";
export { cloudId, success };
export const epic = {
  id: "10042",
  key: "DEMO-42",
  fields: {
    summary: "Publish partner availability",
    issuetype: { name: "Epic", hierarchyLevel: 1, subtask: false },
    updated: "2026-11-15T10:30:00.000Z",
    description: null as unknown,
    security: null as unknown,
    project: { id: "10000", simplified: false } as unknown,
    status: null as unknown,
    resolution: null as unknown,
    priority: null as unknown,
    labels: [] as string[],
    created: null as string | null,
    duedate: null as string | null,
  },
};
export const startField = {
  id: "customfield_20017",
  name: "Start date",
  stableId: "sfid:jira-software:start-date",
  schema: {
    type: "date",
    custom: "com.atlassian.jira.plugin.system.customfieldtypes:datepicker",
  },
};
export const child = {
  id: "10043",
  key: "DEMO-43",
  fields: {
    summary: "Define availability response",
    issuetype: { name: "Story", subtask: false },
    parent: { id: epic.id },
    project: { simplified: false },
    security: null,
    status: null,
    resolution: null,
  },
};

type RouteOverride = (
  url: URL,
  options: RequestInit,
) => Response | Promise<Response> | undefined;
type ExportCallOptions = {
  issue?: typeof epic & { fields: Record<string, unknown> };
  params?: unknown;
  method?: "workdown.export" | "exchange.start";
  status?: number;
  catalog?: unknown[];
  site?: string;
  route?: RouteOverride;
};

/** Read a successful export from the real webtrigger against faked Jira. */
export const call = async (options?: ExportCallOptions): Promise<string> => {
  const value = await success(callResult(options));
  expect(typeof value).toBe("string");
  return value as string;
};

/** Preserve the RPC Result for scenarios that expect an export to fail. */
export function callResult({
  issue = epic,
  params = { issue: "DEMO-42" },
  method = "workdown.export",
  status = 200,
  catalog = [],
  site = cloudId,
  route,
}: ExportCallOptions = {}) {
  vi.stubGlobal("fetch", async (url: string, request: RequestInit) => {
    expect(request.headers).toMatchObject({ Authorization: authorization });
    expect(
      url.startsWith(`https://api.atlassian.com/ex/jira/${site}/rest/api/3/`),
    ).toBe(true);
    const overridden = route?.(new URL(url), request);
    if (overridden) return overridden;
    if (url.endsWith("/myself"))
      return Response.json({
        accountId: "reader",
        active: true,
        accountType: "atlassian",
      });
    if (url.includes("/mypermissions?"))
      return Response.json({
        permissions: { ADMINISTER: { havePermission: true } },
      });
    if (url.includes("/field/search?")) {
      const query = new URL(url).searchParams;
      expect(query.get("expand")).toBe("stableId");
      const startAt = Number(query.get("startAt"));
      const fields = query.has("id")
        ? catalog.filter(
            (field) => (field as { id: string }).id === query.get("id"),
          )
        : catalog;
      return Response.json({
        startAt,
        maxResults: 1,
        total: fields.length,
        isLast: startAt + 1 >= fields.length,
        values: fields.slice(startAt, startAt + 1),
      });
    }
    if (url.includes("/search/jql?"))
      return Response.json({ isLast: true, issues: [] });
    if (url.includes("/issue/")) {
      const fields = new URL(url).searchParams.get("fields");
      const body =
        fields === "issuetype"
          ? { fields: { issuetype: issue.fields.issuetype } }
          : issue;
      return Response.json(body, { status });
    }
    if (url.endsWith("/serverInfo"))
      return Response.json({ baseUrl: "https://source.example.com" });
    throw new Error("Unexpected Jira request");
  });
  return harness(runSync, site).call(
    method,
    params as Parameters<ReturnType<typeof harness>["call"]>[1],
  );
}
