import { readFileSync } from "node:fs";
import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { call, epic, failure, startField } from "./workdown-export-harness";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("workdown.export", () => {
  it("resolves a positive Start date match when unrelated fields omit stableId", async () => {
    const result = await call({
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
    expect(result).toContain('start_date: "2026-11-20"\n');
  });
  it("omits readable empty optional name values", async () => {
    const result = await call({
      issue: {
        ...epic,
        fields: {
          ...epic.fields,
          priority: { name: "" },
          resolution: { name: "   " },
        },
      },
    });
    expect(result).toBeTypeOf("string");
    expect(result).not.toContain("priority:");
    expect(result).not.toContain("resolution:");
  });
  it("does not infer absence from an empty stable-ID discriminator", async () => {
    const refused = await failure(
      call({ catalog: [{ ...startField, stableId: "" }] }),
    );
    expect(refused.code).toBe(-32004);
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
    expect(first).toBeTypeOf("string");
    expect(first).toBe(second);
  });
  it.each([
    [[startField, { ...startField, id: "customfield_20018" }], -32003],
    [[{ ...startField, schema: { type: "string" } }], -32003],
    [[{ ...startField, stableId: undefined }], -32004],
  ])(
    "fails whole export for ambiguous, incompatible, or incomplete catalogs",
    async (fields, code) => {
      expect((await failure(call({ catalog: fields as unknown[] }))).code).toBe(
        code,
      );
    },
  );
  it.each([403, 429, 500])(
    "fails unreadable catalog requests (%s) without fallback",
    async (status) => {
      expect(
        (
          await failure(
            call({
              route: (url) =>
                url.pathname.endsWith("/field/search")
                  ? Response.json({}, { status })
                  : undefined,
            }),
          )
        ).code,
      ).toBe(-32004);
    },
  );
  it("fails whole export when a Start date catalog ends before its total", async () => {
    const serverInfo = vi.fn(() =>
      Response.json({ baseUrl: "https://source.example.com" }),
    );
    const refused = await failure(
      call({
        route: (url) => {
          if (url.pathname.endsWith("/serverInfo")) return serverInfo();
          if (!url.pathname.endsWith("/field/search")) return undefined;
          return Response.json({
            startAt: 0,
            total: 2,
            isLast: true,
            values: [startField],
          });
        },
      }),
    );
    expect(refused).toMatchObject({
      kind: "rpc",
      error: { code: -32004, message: "Field unreadable" },
    });
    expect(serverInfo).not.toHaveBeenCalled();
  });
  it.each([null, ""])("omits a readable unset Start date %j", async (value) => {
    const result = await call({
      issue: { ...epic, fields: { ...epic.fields, [startField.id]: value } },
      catalog: [startField],
    });
    expect(result).toBeTypeOf("string");
    expect(result).not.toContain("start_date:");
  });
  it("omits Start date when the complete catalog has no semantic match", async () => {
    const result = await call({
      catalog: [{ ...startField, stableId: "sfid:other" }],
    });
    expect(result).toBeTypeOf("string");
    expect(result).not.toContain("start_date:");
  });
  it("exports Start date using only its resolved ID in the project lookup", async () => {
    let projectRequests = 0;
    const result = await call({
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
    expect(parse(result.split("---\n")[1] ?? "").start_date).toBe("2026-11-20");
    expect(projectRequests).toBe(1);
  });
  it("omits a field proven inapplicable by the complete project-filtered catalog", async () => {
    const result = await call({
      catalog: [startField],
      route: (url) =>
        url.searchParams.has("projectIds")
          ? Response.json({ startAt: 0, total: 0, isLast: true, values: [] })
          : undefined,
    });
    expect(result).toBeTypeOf("string");
    expect(result).not.toContain("start_date:");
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
      const pending = call({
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
      if (expectedError) {
        expect(await failure(pending)).toMatchObject({
          kind: "rpc",
          error: expectedError,
        });
        expect(valueRead).not.toHaveBeenCalled();
        return undefined;
      }
      const result = await pending;
      expect(valueRead).not.toHaveBeenCalled();
      return result;
    }

    it("only omits Start date if nonmatching project pages have complete custom identities", async () => {
      const baseline = await call();
      expect(baseline).toBeTypeOf("string");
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
      async (_label, broken) => {
        const fields = [startField, decoy(40001)];
        await lookup(
          (url) =>
            url.searchParams.get("startAt") === "0"
              ? projectPage(url, fields)
              : broken(),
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
        const refused = await failure(
          call({
            issue: issue,
            catalog: [startField],
            route: (url) =>
              url.searchParams.has("projectIds") ? projectSearch() : undefined,
          }),
        );
        expect(refused).toMatchObject({ kind: "rpc", error: unreadable });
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
        const refused = await failure(
          call({
            catalog: [field],
            route: (url) =>
              url.searchParams.has("projectIds") ? projectSearch() : undefined,
          }),
        );
        expect(refused.kind).toBe("rpc");
        expect(refused.error).toEqual(unresolved);
        expect(projectSearch).not.toHaveBeenCalled();
      },
    );
  });
  it("ignores unrelated schema-less system fields across catalog pages", async () => {
    const result = await call({
      issue: {
        ...epic,
        fields: { ...epic.fields, [startField.id]: "2026-11-17" },
      },
      catalog: [{ id: "systemWithoutSchema" }, startField],
    });
    expect(result).toBeTypeOf("string");
    const { parse } = await import("yaml");
    expect(parse(result.split("---\n")[1] ?? "").start_date).toBe("2026-11-17");
  });
  it("does not treat a missing requested Start date value as unset", async () => {
    expect((await failure(call({ catalog: [startField] }))).code).toBe(-32004);
  });
  it.each([403, 404, 500])(
    "fails a separately unreadable Start date value (%s)",
    async (status) => {
      const refused = await failure(
        call({
          catalog: [startField],
          route: (url) =>
            url.searchParams.get("fields") === startField.id
              ? Response.json({}, { status })
              : undefined,
        }),
      );
      expect(refused.code).toBe(-32004);
    },
  );
  it("preserves source identity across key changes but not site changes", async () => {
    const { parse } = await import("yaml");
    const metadata = (text: string) => parse(text.split("---\n")[1] ?? "");
    const original = metadata(await call());
    const moved = metadata(await call({ issue: { ...epic, key: "MOVED-9" } }));
    const other = metadata(
      await call({ site: "00000000-0000-4000-8000-000000000002" }),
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
      await call({
        issue: { ...epic, fields: { ...epic.fields, ...change } },
      }),
    ).not.toBe(await call());
  });
  it("does not treat a conflicting project catalog as proof of field absence", async () => {
    const refused = await failure(
      call({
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
      }),
    );
    expect(refused.error).toEqual({
      code: -32003,
      message: "Field unresolved",
    });
  });
  it("reports invalid Start date values as field-unreadable", async () => {
    const refused = await failure(
      call({
        issue: {
          ...epic,
          fields: { ...epic.fields, [startField.id]: "2026-02-30" },
        },
        catalog: [startField],
      }),
    );
    expect(refused.error).toMatchObject({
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
      const refused = await failure(
        call({
          issue: {
            ...epic,
            fields: { ...epic.fields, ...extra },
          } as typeof epic,
        }),
      );
      expect(refused.error).toMatchObject({
        code: -32004,
        message: "Field unreadable",
      });
    },
  );
  it("fails rather than silently omitting a requested unreadable scalar field", async () => {
    const refused = await failure(
      call({
        route: (url) =>
          url.pathname.includes("/issue/")
            ? Response.json({
                ...epic,
                fields: { ...epic.fields, labels: undefined },
              })
            : undefined,
      }),
    );
    expect(refused.error).toMatchObject({
      code: -32004,
      message: "Field unreadable",
    });
  });
});
