import { readFileSync } from "node:fs";
import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { call, epic, startField } from "./workdown-export-harness";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("workdown.export", () => {
  it("resolves a positive Start date match when unrelated fields omit stableId", async () => {
    const response = await call({
      issue: {
        ...epic,
        fields: { ...epic.fields, [startField.id]: "2026-11-20" },
      },
      catalog: [
        {
          id: "customfield_999",
          name: "Unrelated custom field",
          schema: { type: "string" },
        },
        startField,
      ],
    });
    expect(response.result).toContain('start_date: "2026-11-20"\n');
  });
  it("omits readable empty optional name values", async () => {
    const response = await call({
      issue: {
        ...epic,
        fields: {
          ...epic.fields,
          priority: { name: "" },
          resolution: { name: "   " },
        },
      },
    });
    expect(response.result).toBeTypeOf("string");
    expect(response.result).not.toContain("priority:");
    expect(response.result).not.toContain("resolution:");
  });
  it("does not infer absence from an empty stable-ID discriminator", async () => {
    const response = await call({ catalog: [{ ...startField, stableId: "" }] });
    expect(response.error.code).toBe(-32004);
  });
  it("emits byte-equivalent content for portable fixtures with different local field IDs", async () => {
    const a = JSON.parse(
      readFileSync(
        new URL(
          "../fixtures/workdown-export/start-date-site-a.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const b = JSON.parse(
      readFileSync(
        new URL(
          "../fixtures/workdown-export/start-date-site-b.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const first = await call({
      issue: { ...epic, fields: { ...epic.fields, ...a.fields } },
      catalog: a.catalog,
    });
    const second = await call({
      issue: { ...epic, fields: { ...epic.fields, ...b.fields } },
      catalog: b.catalog,
    });
    expect(first.result).toBeTypeOf("string");
    expect(first.result).toBe(second.result);
  });
  it.each([
    [[startField, { ...startField, id: "customfield_20018" }], -32003],
    [[{ ...startField, schema: { type: "string" } }], -32003],
    [[{ ...startField, stableId: undefined }], -32004],
  ])(
    "fails whole export for ambiguous, incompatible, or incomplete catalogs",
    async (fields, code) => {
      expect((await call({ catalog: fields as unknown[] })).error.code).toBe(
        code,
      );
    },
  );
  it.each([403, 429, 500])(
    "fails unreadable catalog requests (%s) without fallback",
    async (status) => {
      expect(
        (
          await call({
            route: (url) =>
              url.pathname.endsWith("/field/search")
                ? Response.json({}, { status })
                : undefined,
          })
        ).error.code,
      ).toBe(-32004);
    },
  );
  it.each([
    { startAt: 0, total: 2, isLast: true, values: [startField] },
    { startAt: 1, total: 0, isLast: true, values: [] },
    { startAt: 0, total: 2, isLast: false, values: [] },
  ])("rejects inconsistent or incomplete catalog pagination", async (page) => {
    expect(
      (
        await call({
          route: (url) =>
            url.pathname.endsWith("/field/search")
              ? Response.json(page)
              : undefined,
        })
      ).error.code,
    ).toBe(-32004);
  });
  describe("catalog pagination", () => {
    async function expectUnreadablePage(first: unknown, second?: unknown) {
      const offsets: string[] = [];
      const serverInfo = vi.fn(() =>
        Response.json({ baseUrl: "https://source.example.com" }),
      );
      const response = await call({
        route: (url) => {
          if (url.pathname.endsWith("/serverInfo")) return serverInfo();
          if (!url.pathname.endsWith("/field/search")) return undefined;
          expect(url.searchParams.get("expand")).toBe("stableId");
          expect(url.searchParams.get("maxResults")).toBe("100");
          offsets.push(url.searchParams.get("startAt") ?? "missing");
          if (offsets.length === 1) return Response.json(first);
          if (offsets.length === 2 && second !== undefined)
            return Response.json(second);
          throw new Error("Unexpected catalog page request");
        },
      });
      expect(response).toEqual({
        jsonrpc: "2.0",
        id: 1,
        error: expect.objectContaining({
          code: -32004,
          message: "Field unreadable",
        }),
      });
      expect(offsets).toEqual(second === undefined ? ["0"] : ["0", "1"]);
      expect(serverInfo).not.toHaveBeenCalled();
    }

    const first = { startAt: 0, total: 2, isLast: false, values: [startField] };
    it.each([
      ["a changed total", { total: 3, values: [{ id: "summary" }] }],
      [
        "a duplicate ID",
        { values: [{ ...startField, stableId: "sfid:other" }] },
      ],
      [
        "more rows than declared",
        { values: [{ id: "summary" }, { id: "status" }] },
      ],
      ["a non-final page at the total", { isLast: false }],
    ] as const)(
      "rejects %s after a valid first page",
      async (_label, change) => {
        await expectUnreadablePage(first, {
          startAt: 1,
          total: 2,
          isLast: true,
          values: [{ id: "summary" }],
          ...change,
        });
      },
    );

    it.each([
      ["fractional total", { total: 0.5 }],
      ["negative total", { total: -1 }],
      ["non-array rows", { values: {} }],
      ["non-boolean terminal marker", { isLast: "true" }],
      ["null row", { values: [null] }],
      ["non-string field ID", { values: [{ id: 1 }] }],
      ["custom field without schema", { values: [{ id: "customfield_1" }] }],
      [
        "system field with invalid schema",
        { values: [{ id: "summary", schema: {} }] },
      ],
    ] as const)("rejects a page with %s", async (_label, change) => {
      await expectUnreadablePage({ ...first, ...change });
    });

    it("rejects duplicate IDs within a page regardless of their position", async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.uniqueArray(fc.nat(), { minLength: 1, maxLength: 8 }),
          fc.nat(),
          async (ids, index) => {
            const fields = ids.map((id) => ({ id: `system_${id}` }));
            fields.splice(
              index % (fields.length + 1),
              0,
              fields.slice(index % fields.length)[0] as (typeof fields)[number],
            );
            await expectUnreadablePage({
              startAt: 0,
              total: fields.length,
              isLast: true,
              values: fields,
            });
          },
        ),
      );
    });
  });
  it.each([null, ""])("omits a readable unset Start date %j", async (value) => {
    const response = await call({
      issue: { ...epic, fields: { ...epic.fields, [startField.id]: value } },
      catalog: [startField],
    });
    expect(response.result).toBeTypeOf("string");
    expect(response.result).not.toContain("start_date:");
  });
  it("omits Start date when the complete catalog has no semantic match", async () => {
    const response = await call({
      catalog: [{ ...startField, stableId: "sfid:other" }],
    });
    expect(response.result).toBeTypeOf("string");
    expect(response.result).not.toContain("start_date:");
  });
  it("exports Start date using only its resolved ID in the project lookup", async () => {
    let projectRequests = 0;
    const response = await call({
      issue: {
        ...epic,
        fields: { ...epic.fields, [startField.id]: "2026-11-20" },
      },
      catalog: [{ id: "unrelatedSystemField" }, startField],
      route: (url) => {
        if (!url.searchParams.has("projectIds")) return;
        projectRequests++;
        const query = url.searchParams;
        if (
          query.get("id") !== startField.id ||
          query.get("projectIds") !== "10000" ||
          query.get("expand") !== "stableId"
        )
          return Response.json({}, { status: 400 });
        return Response.json({
          startAt: 0,
          total: 1,
          isLast: true,
          values: [startField],
        });
      },
    });
    expect(response.error).toBeUndefined();
    expect(parse(response.result.split("---\n")[1]).start_date).toBe(
      "2026-11-20",
    );
    expect(projectRequests).toBe(1);
  });
  it("omits a field proven inapplicable by the complete project-filtered catalog", async () => {
    const response = await call({
      catalog: [startField],
      route: (url) =>
        url.searchParams.has("projectIds")
          ? Response.json({ startAt: 0, total: 0, isLast: true, values: [] })
          : undefined,
    });
    expect(response.result).toBeTypeOf("string");
    expect(response.result).not.toContain("start_date:");
  });
  describe("Start date resolution", () => {
    const resolved = {
      ...epic,
      fields: { ...epic.fields, [startField.id]: "2026-11-20" },
    };
    const decoy = (id: number) => ({
      ...startField,
      id: `customfield_${id}`,
      stableId: `sfid:unrelated:${id}`,
    });
    const decoys = fc
      .uniqueArray(fc.integer({ min: 30000, max: 40000 }), {
        minLength: 1,
        maxLength: 4,
      })
      .map((ids) => ids.map(decoy));
    const missingIdentity = fc.constantFrom(undefined, null, "", " \t", 42);
    const unreadable = { code: -32004, message: "Field unreadable" };
    const unresolved = { code: -32003, message: "Field unresolved" };

    function projectPage(url: URL, fields: unknown[]) {
      const startAt = Number(url.searchParams.get("startAt"));
      return Response.json({
        startAt,
        total: fields.length,
        isLast: startAt + 1 >= fields.length,
        values: fields.slice(startAt, startAt + 1),
      });
    }

    async function lookup(
      projectCatalog: (url: URL) => Response,
      expectedError?: typeof unreadable,
    ) {
      const valueRead = vi.fn(() =>
        Response.json({ fields: { [startField.id]: "2026-11-20" } }),
      );
      const response = await call({
        issue: resolved,
        catalog: [startField],
        route: (url) => {
          if (
            url.pathname.endsWith("/field/search") &&
            url.searchParams.has("projectIds")
          )
            return projectCatalog(url);
          if (url.searchParams.get("fields") === startField.id)
            return valueRead();
          return undefined;
        },
      });
      expect(valueRead).not.toHaveBeenCalled();
      if (expectedError)
        expect(response).toEqual({
          jsonrpc: "2.0",
          id: 1,
          error: expect.objectContaining(expectedError),
        });
      return response;
    }

    it("only omits Start date if nonmatching project pages have complete custom identities", async () => {
      const baseline = await call();
      expect(baseline.result).toBeTypeOf("string");
      await fc.assert(
        fc.asyncProperty(decoys, missingIdentity, async (fields, stableId) => {
          expect(await lookup((url) => projectPage(url, fields))).toEqual(
            baseline,
          );
          const ambiguous = { ...decoy(40001), stableId };
          await lookup(
            (url) => projectPage(url, [...fields, ambiguous]),
            unreadable,
          );
        }),
      );
    });

    it.each([
      ["same local ID only", [{ ...startField, stableId: "sfid:other" }]],
      ["same stable ID only", [{ ...startField, id: "customfield_40001" }]],
      [
        "wrong custom type",
        [{ ...startField, schema: { ...startField.schema, custom: "other" } }],
      ],
      [
        "second candidate on a later page",
        [startField, { ...startField, id: "customfield_40001" }],
      ],
    ] as const)("reports a project conflict for %s", async (_label, fields) => {
      await lookup((url) => projectPage(url, [...fields]), unresolved);
    });

    it.each([
      [
        "HTTP failure",
        () => new Response("synthetic failure", { status: 503 }),
      ],
      ["invalid JSON", () => new Response("synthetic invalid JSON")],
    ] as const)(
      "rejects a project catalog with %s after a valid first page",
      async (_label, failure) => {
        const fields = [startField, decoy(40001)];
        await lookup(
          (url) =>
            url.searchParams.get("startAt") === "0"
              ? projectPage(url, fields)
              : failure(),
          unreadable,
        );
      },
    );

    it.each([undefined, 10000, "not-numeric"])(
      "requires a numeric project ID only after finding a global match (%j)",
      async (id) => {
        const issue = {
          ...epic,
          fields: { ...epic.fields, project: { id, simplified: false } },
        };
        const projectSearch = vi.fn(() =>
          Response.json({ startAt: 0, total: 0, isLast: true, values: [] }),
        );
        const response = await call({
          issue: issue,
          catalog: [startField],
          route: (url) =>
            url.searchParams.has("projectIds") ? projectSearch() : undefined,
        });
        expect(response).toEqual({
          jsonrpc: "2.0",
          id: 1,
          error: expect.objectContaining(unreadable),
        });
        expect(projectSearch).not.toHaveBeenCalled();
        expect(await call({ issue: issue })).toEqual(await call());
      },
    );

    it.each([
      { ...startField, id: "customfield_not_numeric" },
      { ...startField, schema: { ...startField.schema, custom: "other" } },
    ])(
      "rejects an incompatible global identity without a project lookup (%j)",
      async (field) => {
        const projectSearch = vi.fn(() =>
          Response.json({ startAt: 0, total: 0, isLast: true, values: [] }),
        );
        const response = await call({
          catalog: [field],
          route: (url) =>
            url.searchParams.has("projectIds") ? projectSearch() : undefined,
        });
        expect(response).toEqual({ jsonrpc: "2.0", id: 1, error: unresolved });
        expect(projectSearch).not.toHaveBeenCalled();
      },
    );
  });
  it("ignores unrelated schema-less system fields across catalog pages", async () => {
    const response = await call({
      issue: {
        ...epic,
        fields: { ...epic.fields, [startField.id]: "2026-11-17" },
      },
      catalog: [{ id: "systemWithoutSchema" }, startField],
    });
    expect(response.result).toBeTypeOf("string");
    const { parse } = await import("yaml");
    expect(parse(response.result.split("---\n")[1]).start_date).toBe(
      "2026-11-17",
    );
  });
  it("does not treat a missing requested Start date value as unset", async () => {
    expect((await call({ catalog: [startField] })).error.code).toBe(-32004);
  });
  it.each([403, 404, 500])(
    "fails a separately unreadable Start date value (%s)",
    async (status) => {
      const response = await call({
        catalog: [startField],
        route: (url) =>
          url.searchParams.get("fields") === startField.id
            ? Response.json({}, { status })
            : undefined,
      });
      expect(response.error.code).toBe(-32004);
    },
  );
  it("preserves source identity across key changes but not site changes", async () => {
    const { parse } = await import("yaml");
    const metadata = (text: string) => parse(text.split("---\n")[1] ?? "");
    const original = metadata((await call()).result);
    const moved = metadata(
      (await call({ issue: { ...epic, key: "MOVED-9" } })).result,
    );
    const other = metadata(
      (await call({ site: "00000000-0000-4000-8000-000000000002" })).result,
    );
    expect(moved.source_id).toBe(original.source_id);
    expect(moved.resource).not.toBe(original.resource);
    expect(other.source_id).not.toBe(original.source_id);
  });
  it.each([
    { summary: "Changed" },
    { updated: "2026-11-16T10:30:00.000Z" },
    { labels: ["new"] },
  ])("changes bytes for a supported field change %j", async (change) => {
    expect(
      (
        await call({
          issue: { ...epic, fields: { ...epic.fields, ...change } },
        })
      ).result,
    ).not.toBe((await call()).result);
  });
  it("does not treat a conflicting project catalog as proof of field absence", async () => {
    const response = await call({
      catalog: [startField],
      route: (url) =>
        url.searchParams.has("projectIds")
          ? Response.json({
              startAt: 0,
              total: 1,
              isLast: true,
              values: [{ ...startField, schema: { type: "string" } }],
            })
          : undefined,
    });
    expect(response.error).toEqual({
      code: -32003,
      message: "Field unresolved",
    });
  });
  it("reports invalid Start date values as field-unreadable", async () => {
    const response = await call({
      issue: {
        ...epic,
        fields: { ...epic.fields, [startField.id]: "2026-02-30" },
      },
      catalog: [startField],
    });
    expect(response.error).toMatchObject({
      code: -32004,
      message: "Field unreadable",
    });
  });
  it.each([
    { priority: {} },
    { labels: ["ok", 4] },
    { created: "2026-02-30T10:30:00.000Z" },
  ])(
    "fails for malformed scalar values without returning partial content: %j",
    async (extra) => {
      const response = await call({
        issue: {
          ...epic,
          fields: { ...epic.fields, ...extra },
        } as typeof epic,
      });
      expect(response.error).toMatchObject({
        code: -32004,
        message: "Field unreadable",
      });
    },
  );
  it("fails rather than silently omitting a requested unreadable scalar field", async () => {
    const response = await call({
      route: (url) =>
        url.pathname.includes("/issue/")
          ? Response.json({
              ...epic,
              fields: { ...epic.fields, labels: undefined },
            })
          : undefined,
    });
    expect(response.error).toMatchObject({
      code: -32004,
      message: "Field unreadable",
    });
  });
});
