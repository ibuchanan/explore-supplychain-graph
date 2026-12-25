import { readFileSync } from "node:fs";
import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { validateWorkdown } from "../../src/workdown/workdown-validation";
import { call, child, cloudId, epic, failure } from "./workdown-export-harness";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("workdown.export", () => {
  const inlineText = fc
    .string({
      unit: fc.constantFrom(
        ...'abc XYZ09\\`*_{}[]<>()#+!|~>-"\t',
        "é",
        "中",
        "🙂",
      ),
      maxLength: 40,
    })
    .filter((text) => text.trim().length > 0);
  const fakeChild = fc
    .record({
      id: fc.integer({ min: 1, max: 9999 }).map(String),
      summary: inlineText,
      workType: inlineText,
      status: fc.option(inlineText, { nil: null }),
      resolution: fc.option(inlineText, { nil: null }),
    })
    .map(({ id, summary, workType, status, resolution }) => ({
      ...child,
      id,
      key: `DEMO-${id}`,
      fields: {
        ...child.fields,
        summary,
        issuetype: { name: workType, subtask: false },
        status: status === null ? null : { name: status },
        resolution: resolution === null ? null : { name: resolution },
      },
    }));
  const fakeChildren = fc.uniqueArray(fakeChild, {
    selector: (issue) => issue.id,
    maxLength: 10,
  });
  const childPages = fakeChildren.chain((issues) =>
    fc
      .shuffledSubarray(issues, {
        minLength: issues.length,
        maxLength: issues.length,
      })
      .chain((shuffled) =>
        fc
          .array(fc.boolean(), {
            minLength: shuffled.length,
            maxLength: shuffled.length,
          })
          .map((cuts) => {
            const pages: (typeof issues)[] = [[]];
            shuffled.forEach((issue, index) => {
              pages[pages.length - 1]?.push(issue);
              if (cuts[index]) pages.push([]);
            });
            return { issues, pages };
          }),
      ),
  );

  function routePages(pages: unknown[][], tokens: (string | null)[]) {
    return {
      route: (url: URL) => {
        if (!url.pathname.endsWith("/search/jql")) return undefined;
        expect(url.searchParams.get("jql")).toBe("parent = 10042");
        expect(url.searchParams.get("failFast")).toBe("true");
        expect(url.searchParams.get("maxResults")).toBe("100");
        expect(url.searchParams.get("fields")).toBe(
          "summary,issuetype,status,resolution,parent,project,security",
        );
        tokens.push(url.searchParams.get("nextPageToken"));
        const index = tokens.length - 1;
        if (index >= pages.length)
          throw new Error("Unexpected child page request");
        return Response.json({
          issues: pages[index],
          isLast: index === pages.length - 1,
          ...(index < pages.length - 1
            ? { nextPageToken: `page-${index + 1}` }
            : {}),
        });
      },
    };
  }

  async function exportPages(pages: unknown[][]) {
    const tokens: (string | null)[] = [];
    const workdown = await call(routePages(pages, tokens));
    return { workdown, tokens };
  }

  async function refusePages(pages: unknown[][]) {
    const tokens: (string | null)[] = [];
    const refused = await failure(call(routePages(pages, tokens)));
    return { refused, tokens };
  }

  it("caps eligible children across pages without counting excluded children or leaking content", async () => {
    const children = Array.from({ length: 101 }, (_, index) => ({
      ...child,
      id: String(20000 + index),
    }));
    const secured = {
      ...child,
      id: "99999",
      fields: { ...child.fields, summary: "RESTRICTED", security: { id: "1" } },
    };
    const baseline = await exportPages([children.slice(0, 100)]);
    const atLimit = await exportPages([
      children.slice(0, 50),
      [secured, ...children.slice(50, 100)],
    ]);
    expect(atLimit.workdown).toBe(baseline.workdown);
    expect(validateWorkdown(atLimit.workdown)).toBe(true);
    const logs = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const refused = await failure(
        call({
          route: (url) => {
            if (!url.pathname.endsWith("/search/jql")) return undefined;
            return url.searchParams.has("nextPageToken")
              ? Response.json({
                  issues: [secured, children[100]],
                  isLast: true,
                })
              : Response.json({
                  issues: children.slice(0, 100),
                  isLast: false,
                  nextPageToken: "next",
                });
          },
        }),
      );
      expect(refused.error).toEqual({
        code: -32009,
        message: "Too many children",
      });
      expect(JSON.stringify(logs.mock.calls)).not.toMatch(
        /RESTRICTED|Define availability|"childCount"|"excludedCount"/,
      );
    } finally {
      logs.mockRestore();
    }
  });
  it("never discloses secured children, regardless of their number, content or page", async () => {
    await fc.assert(
      fc.asyncProperty(
        childPages,
        fc.array(
          fc.record({
            id: fc.integer({ min: 100000, max: 999999 }).map(String),
            fields: fc.jsonValue(),
            page: fc.nat(),
          }),
          { minLength: 1, maxLength: 10 },
        ),
        async ({ pages }, secured) => {
          const logs = vi.spyOn(console, "info").mockImplementation(() => {});
          try {
            const baseline = await exportPages(pages);
            logs.mockClear();
            const mixed: unknown[][] = pages.map((page) => [...page]);
            for (const issue of secured) {
              mixed[issue.page % mixed.length]?.unshift({
                id: issue.id,
                key: `PRIVATE-${issue.id}`,
                fields: {
                  private: issue.fields,
                  summary: `PRIVATE-${issue.id}`,
                  security: { id: issue.id },
                },
              });
            }
            const filtered = await exportPages(mixed);
            expect(filtered.workdown).toBe(baseline.workdown);
            expect(JSON.stringify(logs.mock.calls)).not.toContain("PRIVATE-");
          } finally {
            logs.mockRestore();
          }
        },
      ),
    );
  });
  it("exports identical bytes in lexical native-ID order for any ordering or page split", async () => {
    await fc.assert(
      fc.asyncProperty(childPages, async ({ issues, pages }) => {
        const baseline = await exportPages([issues]);
        const paged = await exportPages(pages);
        expect(paged.workdown).toBe(baseline.workdown);
        expect(paged.tokens).toEqual([
          null,
          ...pages.slice(1).map((_, index) => `page-${index + 1}`),
        ]);
        const metadata = parse(paged.workdown.split("---\n")[1] ?? "");
        const ids = issues.map((issue) => issue.id).sort();
        expect(
          (metadata.children ?? []).map(
            (item: { source_id: string }) => item.source_id,
          ),
        ).toEqual(ids.map((id) => `ari:cloud:jira:${cloudId}:issue/${id}`));
        expect(metadata.sources.slice(1)).toEqual(
          (metadata.children ?? []).map(
            (item: { source_id: string; resource: string; title: string }) => ({
              id: item.source_id,
              resource: item.resource,
              title: item.title,
            }),
          ),
        );
        expect(validateWorkdown(paged.workdown)).toBe(true);
      }),
    );
  });
  it("exports one direct child with matching sources and an escaped Children table", async () => {
    const result = await call({
      route: (url) =>
        url.pathname.endsWith("/search/jql")
          ? Response.json({ isLast: true, issues: [child] })
          : undefined,
    });
    const metadata = parse(result.split("---\n")[1] ?? "");
    expect(metadata.children).toEqual([
      {
        source_id: `ari:cloud:jira:${cloudId}:issue/10043`,
        title: "Define availability response",
        resource: "https://source.example.com/browse/DEMO-43",
        work_type: "Story",
        key: "DEMO-43",
      },
    ]);
    expect(metadata).not.toHaveProperty("parent");
    expect(metadata.sources[1]).toEqual({
      id: `ari:cloud:jira:${cloudId}:issue/10043`,
      resource: "https://source.example.com/browse/DEMO-43",
      title: "Define availability response",
    });
    expect(result).toContain(
      "\n## Children\n\n| Work item | Type | Status | Resolution |\n| --- | --- | --- | --- |\n| [DEMO\\-43: Define availability response](https://source.example.com/browse/DEMO-43) | Story | — | — |\n",
    );
    expect(validateWorkdown(result)).toBe(true);
  });
  it("reads every page as the caller and sorts completed children by lexical native ID", async () => {
    const first = {
      ...child,
      id: "9",
      key: "DEMO-9",
      fields: {
        ...child.fields,
        summary: "Pipe | <text>",
        status: { name: "Done", statusCategory: { key: "done" } },
        resolution: { name: "Fixed" },
        description: "private-description",
        updated: "private-updated",
        comments: ["private-comment"],
      },
    };
    const second = { ...child, id: "10", key: "DEMO-10" };
    const paged = await exportPages([[first], [second]]);
    const unpaged = await exportPages([
      [
        second,
        {
          ...first,
          fields: { ...first.fields, updated: "other-private-update" },
        },
      ],
    ]);
    expect(paged.tokens).toEqual([null, "page-1"]);
    expect(paged.workdown).toBe(unpaged.workdown);
    const metadata = parse(paged.workdown.split("---\n")[1] ?? "");
    expect(metadata.children.map((item: { key: string }) => item.key)).toEqual([
      "DEMO-10",
      "DEMO-9",
    ]);
    expect(metadata.children[1].work_status).toEqual({
      name: "Done",
      category: "done",
    });
    expect(metadata.children[1].resolution).toBe("Fixed");
    expect(paged.workdown).not.toContain("private-");
    expect(paged.workdown).toContain("Pipe \\| \\<text\\>");
    expect(validateWorkdown(paged.workdown)).toBe(true);
  });
  const unreadableChildren = expect.objectContaining({
    code: -32007,
    message: "Children unreadable",
  });

  describe("child pagination failures", () => {
    const prefixLength = fc.nat(11);

    async function expectFailedPage(validPages: number, fail: () => Response) {
      const tokens: (string | null)[] = [];
      const refused = await failure(
        call({
          route: (url) => {
            if (!url.pathname.endsWith("/search/jql")) return undefined;
            const index = tokens.length;
            tokens.push(url.searchParams.get("nextPageToken"));
            if (index === validPages) return fail();
            if (index > validPages)
              throw new Error("Unexpected request after failed child page");
            return Response.json({
              issues: index === 0 ? [child] : [],
              isLast: false,
              nextPageToken: `page-${index + 1}`,
            });
          },
        }),
      );
      expect(tokens).toEqual([
        null,
        ...Array.from(
          { length: validPages },
          (_, index) => `page-${index + 1}`,
        ),
      ]);
      expect(refused).toMatchObject({ kind: "rpc", error: unreadableChildren });
      expect(JSON.stringify(refused)).not.toContain("private-");
    }

    it.each([
      [
        "a non-final page without a continuation token",
        fc.constant({ issues: [], isLast: false }),
      ],
      ["a page without a terminal marker", fc.constant({ issues: [] })],
      ["a null page", fc.constant(null)],
      [
        "a terminal page with a continuation token",
        inlineText.map((nextPageToken) => ({
          issues: [],
          isLast: true,
          nextPageToken,
        })),
      ],
      [
        "unexpected warnings",
        fc
          .jsonValue()
          .filter((warnings) => !Array.isArray(warnings) || warnings.length > 0)
          .map((warnings) => ({ issues: [], isLast: true, warnings })),
      ],
      [
        "a non-boolean terminal marker",
        fc
          .jsonValue()
          .filter((isLast) => typeof isLast !== "boolean")
          .map((isLast) => ({ issues: [], isLast })),
      ],
      [
        "a non-array issue list",
        fc
          .jsonValue()
          .filter((issues) => !Array.isArray(issues))
          .map((issues) => ({ issues, isLast: true })),
      ],
    ] as const)("rejects %s after a valid prefix", async (_label, page) => {
      await fc.assert(
        fc.asyncProperty(prefixLength, page, (length, malformed) =>
          expectFailedPage(length, () => Response.json(malformed)),
        ),
      );
    });

    it("returns no partial Workdown when any earlier continuation token repeats", async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 1, max: 11 }),
          fc.nat(),
          (length, index) =>
            expectFailedPage(length, () =>
              Response.json({
                issues: [],
                isLast: false,
                nextPageToken: `page-${1 + (index % length)}`,
              }),
            ),
        ),
      );
    });

    it.each([401, 403, 404, 429, 500, 503])(
      "rejects HTTP %i after a valid prefix without exposing the response body",
      async (status) => {
        await fc.assert(
          fc.asyncProperty(prefixLength, (length) =>
            expectFailedPage(
              length,
              () => new Response("private-upstream", { status }),
            ),
          ),
        );
      },
    );

    it("rejects invalid JSON after a valid prefix", async () => {
      await fc.assert(
        fc.asyncProperty(prefixLength, (length) =>
          expectFailedPage(length, () => new Response("private-invalid-json")),
        ),
      );
    });

    it("rejects a network failure after a valid prefix", async () => {
      await fc.assert(
        fc.asyncProperty(prefixLength, (length) =>
          expectFailedPage(length, () => {
            throw new Error("private-network-details");
          }),
        ),
      );
    });
  });
  it("silently excludes secured children without exposing their data or counts", async () => {
    const logs = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const result = await call({
        route: (url) =>
          url.pathname.endsWith("/search/jql")
            ? Response.json({
                isLast: true,
                issues: [
                  {
                    ...child,
                    id: "10099",
                    key: "PRIVATE-99",
                    fields: {
                      security: { id: "123", name: "private-level" },
                      summary: "private-summary",
                    },
                  },
                ],
              })
            : undefined,
      });
      expect(result).toBe(
        readFileSync(
          new URL(
            "../fixtures/workdown-export/epic-empty-description.workdown",
            import.meta.url,
          ),
          "utf8",
        ),
      );
      expect(JSON.stringify(logs.mock.calls)).not.toContain("private-");
      expect(JSON.stringify(logs.mock.calls)).not.toContain("PRIVATE-99");
    } finally {
      logs.mockRestore();
    }
  });
  it.each([
    { security: undefined },
    { security: {} },
    { project: { simplified: true } },
    { parent: { id: "99999" } },
    { parent: undefined },
    { issuetype: { name: "Subtask", subtask: true } },
    { summary: "" },
    { summary: "two\nlines" },
    { status: undefined },
    { status: { name: 123 } },
    { resolution: {} },
  ])(
    "fails closed on an indeterminate or invalid child (case %#)",
    async (fields) => {
      const refused = await failure(
        call({
          route: (url) =>
            url.pathname.endsWith("/search/jql")
              ? Response.json({
                  isLast: true,
                  issues: [
                    { ...child, fields: { ...child.fields, ...fields } },
                  ],
                })
              : undefined,
        }),
      );
      expect(refused).toMatchObject({ kind: "rpc", error: unreadableChildren });
    },
  );
  it.each([
    [child, child],
    [{ ...child, id: epic.id }],
    [{ ...child, id: "invalid" }],
  ])(
    "rejects duplicate, primary-equal or invalid child identities (case %#)",
    async (...issues) => {
      const refused = await failure(
        call({
          route: (url) =>
            url.pathname.endsWith("/search/jql")
              ? Response.json({ isLast: true, issues })
              : undefined,
        }),
      );
      expect(refused).toMatchObject({ kind: "rpc", error: unreadableChildren });
    },
  );
  it("rejects eligible identity conflicts across pages but ignores secured rows with the same IDs", async () => {
    await fc.assert(
      fc.asyncProperty(childPages, fakeChild, async ({ pages }, selected) => {
        const prefix = pages.map((page) =>
          page.filter((issue) => issue.id !== selected.id),
        );
        const firstPage = [selected, ...(prefix[0] ?? [])];
        const beforeConflict = [firstPage, ...prefix.slice(1)];
        const conflict = { ...selected, key: `OTHER-${selected.id}` };
        const { refused, tokens } = await refusePages([
          ...beforeConflict,
          [conflict],
          [],
        ]);
        expect(refused).toMatchObject({
          kind: "rpc",
          error: unreadableChildren,
        });
        expect(tokens).toHaveLength(beforeConflict.length + 1);

        const secured = { ...conflict, fields: { security: { id: "1" } } };
        const baseline = await exportPages(beforeConflict);
        const filtered = await exportPages([...beforeConflict, [secured], []]);
        expect(filtered.workdown).toBe(baseline.workdown);
        expect(filtered.tokens).toHaveLength(beforeConflict.length + 2);
      }),
    );
  });

  const atChildLimit = Array.from({ length: 100 }, (_, index) => ({
    ...child,
    id: String(20000 + index),
  }));
  it("accepts exactly 100 eligible children through empty and secured-only pages", async () => {
    const secured = { fields: { security: { id: "7" } } };
    const singlePage = await exportPages([atChildLimit]);
    const paged = await exportPages([[], atChildLimit, [secured], []]);
    expect(paged.tokens).toEqual([null, "page-1", "page-2", "page-3"]);
    expect(paged.workdown).toBe(singlePage.workdown);
    expect(parse(paged.workdown.split("---\n")[1] ?? "").children).toHaveLength(
      100,
    );
  });

  it("rejects an invalid page envelope before processing an overflowing row", async () => {
    const tokens: (string | null)[] = [];
    const refused = await failure(
      call({
        route: (url) => {
          if (!url.pathname.endsWith("/search/jql")) return undefined;
          tokens.push(url.searchParams.get("nextPageToken"));
          return tokens.length === 1
            ? Response.json({
                issues: atChildLimit,
                isLast: false,
                nextPageToken: "page +/=&1",
                warnings: [],
              })
            : Response.json({
                issues: [{ ...child, id: "20100" }],
                isLast: true,
                nextPageToken: "unexpected",
              });
        },
      }),
    );
    expect(tokens).toEqual([null, "page +/=&1"]);
    expect(refused).toMatchObject({ kind: "rpc", error: unreadableChildren });
  });

  const beyondChildLimit = { ...child, id: "20100" };
  it.each([
    [
      "duplicate",
      { ...child, id: "20000" },
      { code: -32007, message: "Children unreadable" },
    ],
    [
      "malformed",
      { ...beyondChildLimit, fields: { ...child.fields, summary: "" } },
      { code: -32007, message: "Children unreadable" },
    ],
    [
      "eligible",
      beyondChildLimit,
      { code: -32009, message: "Too many children" },
    ],
  ] as const)(
    "reports the %s row correctly after 100 eligible children",
    async (_label, row, error) => {
      const { refused, tokens } = await refusePages([atChildLimit, [row], []]);
      expect(refused).toMatchObject({
        kind: "rpc",
        error: expect.objectContaining(error),
      });
      expect(tokens).toEqual([null, "page-1"]);
    },
  );
});
