import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";
import { validateWorkdown } from "../../src/workdown/workdown-validation";
import { call, child, epic } from "./workdown-export-harness";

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
  it("shares the 60-request invocation budget across metadata and secured-child pages", async () => {
    let pages = 0;
    const result = await call({
      route: (url) => {
        if (url.pathname.endsWith("/field/search")) {
          const startAt = Number(url.searchParams.get("startAt"));
          return Response.json({
            startAt,
            total: 20,
            isLast: startAt === 19,
            values: [{ id: `field_${startAt}`, stableId: `field:${startAt}` }],
          });
        }
        if (url.pathname.endsWith("/search/jql")) {
          pages++;
          return Response.json({
            isLast: pages === 100,
            ...(pages < 100 ? { nextPageToken: `page-${pages}` } : {}),
            issues: [{ fields: { security: { id: "7" } } }],
          });
        }
        return undefined;
      },
    });
    expect(result).toMatchObject({ error: { code: -32007 } });
    expect(result).not.toHaveProperty("result");
    // 2 admission + 1 Subject + 20 catalog + 1 server + 36 child requests.
    expect(pages).toBe(36);
    expect(await call()).toHaveProperty("result");
  });

  it("stops metadata pagination at 35 seconds including admission time", async () => {
    vi.useFakeTimers();
    let pages = 0;
    const result = await call({
      route: (url) => {
        if (url.pathname.endsWith("/myself")) vi.advanceTimersByTime(7_000);
        if (url.pathname.endsWith("/field/search")) {
          const startAt = pages++;
          vi.advanceTimersByTime(7_000);
          return Response.json({
            startAt,
            total: 10,
            isLast: startAt === 9,
            values: [{ id: `field_${startAt}`, stableId: `field:${startAt}` }],
          });
        }
        return undefined;
      },
    });
    expect(result).toMatchObject({ error: { code: -32004 } });
    expect(result).not.toHaveProperty("result");
    expect(pages).toBe(4);
  });

  it("cancels a stalled child response body when only 2 seconds remain", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    let entered!: () => void;
    const reading = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const pending = call({
      route: (url, options) => {
        if (url.pathname.endsWith("/search/jql")) {
          signal = options.signal ?? undefined;
          // Previous completed calls consume the invocation's time, not this call's timeout.
          const body = new ReadableStream({
            start() {
              entered();
            },
          });
          return new Response(body);
        }
        vi.advanceTimersByTime(6_600);
        return undefined;
      },
    });
    await reading;
    const observed = pending.then((result) => ({ result }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(signal?.aborted).toBe(true);
    expect(await observed).toMatchObject({
      result: { error: { code: -32007 } },
    });
  });

  it("rejects a document whose rendering crosses the invocation deadline", async () => {
    vi.useFakeTimers();
    const result = await call({
      route: (url) => {
        if (!url.pathname.endsWith("/search/jql")) return;
        const response = Response.json({ isLast: true, issues: [] });
        const json = response.json.bind(response);
        Object.defineProperty(response, "json", {
          value: async () => {
            const page = await json();
            Object.defineProperty(page, "issues", {
              get() {
                vi.advanceTimersByTime(20_000);
                return [];
              },
            });
            return page;
          },
        });
        return response;
      },
    });
    expect(result).toMatchObject({ error: { code: -32007 } });
    expect(result).not.toHaveProperty("result");
  });

  it("reports unreadable site metadata without returning a partial document", async () => {
    const result = await call({
      route: (url) => {
        if (url.pathname.endsWith("/serverInfo"))
          throw new Error("Jira deadline exhausted");
        return undefined;
      },
    });
    expect(result).toMatchObject({ error: { code: -32004 } });
  });
  it("enforces the canonical UTF-8 byte boundary without returning a partial document", async () => {
    const description = (text: string) => ({
      type: "doc",
      version: 1,
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    });
    const baseline = (
      await call({
        issue: {
          ...epic,
          fields: { ...epic.fields, description: description("é") },
        },
      })
    ).result as string;
    const padding = 262144 - Buffer.byteLength(baseline, "utf8");
    const atLimit = await call({
      issue: {
        ...epic,
        fields: {
          ...epic.fields,
          description: description(`é${"a".repeat(padding)}`),
        },
      },
    });
    expect(atLimit.error).toBeUndefined();
    expect(Buffer.byteLength(atLimit.result, "utf8")).toBe(262144);
    expect(validateWorkdown(atLimit.result)).toBe(true);
    const overLimit = await call({
      issue: {
        ...epic,
        fields: {
          ...epic.fields,
          description: description(`é${"a".repeat(padding)}b`),
        },
      },
    });
    expect(overLimit).not.toHaveProperty("result");
    expect(overLimit.error).toEqual({
      code: -32008,
      message: "Document too large",
    });
  });
  it.each([
    { summary: "   " },
    { issuetype: { name: "", hierarchyLevel: 1 } },
    { updated: "2026-11-15" },
  ])(
    "never returns a successful invalid candidate for required values %j",
    async (fields) => {
      const response = await call({
        issue: {
          ...epic,
          fields: { ...epic.fields, ...fields },
        },
      });
      expect(response).not.toHaveProperty("result");
      expect(response.error).toEqual({
        code: -32603,
        message: "Internal error",
      });
    },
  );

  it("round-trips Markdown-sensitive text through export, YAML parsing and validateWorkdown", async () => {
    const description = fc
      .array(
        fc.oneof(
          inlineText,
          fc.constantFrom(
            "\n",
            "\r\n",
            "\r",
            "## Children",
            "```",
            "~~~",
            "---",
            "| a | b |",
          ),
        ),
        { maxLength: 10 },
      )
      .map((parts) => parts.join(""));
    const escaped = (text: string) =>
      [...text]
        .map((character) =>
          "\\`*_{}[]<>()#+!|~>-".includes(character)
            ? `\\${character}`
            : character,
        )
        .join("");
    await fc.assert(
      fc.asyncProperty(
        inlineText,
        description,
        fakeChildren,
        async (title, text, issues) => {
          const response = await call({
            issue: {
              ...epic,
              fields: {
                ...epic.fields,
                summary: title,
                description: {
                  type: "doc",
                  version: 1,
                  content: [
                    { type: "paragraph", content: [{ type: "text", text }] },
                  ],
                },
              },
            },
            route: (url) =>
              url.pathname.endsWith("/search/jql")
                ? Response.json({ issues, isLast: true })
                : undefined,
          });
          expect(response.error).toBeUndefined();
          const document: string = response.result;
          expect(validateWorkdown(document)).toBe(true);
          const end = document.indexOf("\n---\n", 4);
          const metadata = parse(document.slice(4, end));
          const body = document.slice(end + 5);
          expect(metadata.title).toBe(title);
          expect(metadata.sources[0].title).toBe(title);
          expect(
            (metadata.children ?? []).map(
              (item: { title: string }) => item.title,
            ),
          ).toEqual(
            [...issues]
              .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
              .map((issue) => issue.fields.summary),
          );
          const normalized =
            escaped(text.replace(/\r\n?/g, "\n")).trim() ||
            "No description provided.";
          const sorted = [...issues].sort((a, b) =>
            a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
          );
          const table = sorted.length
            ? [
                "",
                "## Children",
                "",
                "| Work item | Type | Status | Resolution |",
                "| --- | --- | --- | --- |",
                ...sorted.map(
                  (issue) =>
                    `| [${escaped(`${issue.key}: ${issue.fields.summary}`)}](https://source.example.com/browse/${issue.key}) | ${escaped(issue.fields.issuetype.name)} | ${issue.fields.status ? escaped(issue.fields.status.name) : "—"} | ${issue.fields.resolution ? escaped(issue.fields.resolution.name) : "—"} |`,
                ),
                "",
              ].join("\n")
            : "";
          expect(body).toBe(
            `\n# ${escaped(title)}\n\n## Description\n\n${normalized}\n${table}`,
          );
          const reserialized = `---\n${stringify(metadata, { defaultStringType: "QUOTE_DOUBLE", defaultKeyType: "PLAIN" })}---\n${body}`;
          expect(validateWorkdown(reserialized)).toBe(true);
          expect(
            validateWorkdown(
              document.replace(
                `\n# ${escaped(title)}\n`,
                `\n# changed ${escaped(title)}\n`,
              ),
            ),
          ).toBe(false);
          if (issues.length)
            expect(
              validateWorkdown(
                document.replace("| Work item |", "| Changed |"),
              ),
            ).toBe(false);
        },
      ),
    );
  });
  it("validates standalone parent records and rejects identity or Children table mismatches", async () => {
    const response = await call({
      route: (url) =>
        url.pathname.endsWith("/search/jql")
          ? Response.json({ isLast: true, issues: [child] })
          : undefined,
    });
    const metadata = parse(response.result.split("---\n")[1]);
    const body = response.result.slice(
      response.result.indexOf("\n---\n", 4) + 5,
    );
    const document = (data: unknown, content = body) =>
      `---\n${stringify(data, { defaultStringType: "QUOTE_DOUBLE", defaultKeyType: "PLAIN" })}---\n${content}`;
    expect(validateWorkdown(document(metadata))).toBe(true);
    expect(
      validateWorkdown(
        document(metadata, body.replace(" | Story |", " | Bug |")),
      ),
    ).toBe(false);
    expect(
      validateWorkdown(
        document(metadata, `${body.slice(0, body.indexOf("\n## Children"))}\n`),
      ),
    ).toBe(false);
    expect(
      validateWorkdown(document(metadata, `${body}\n## Children\n\nextra\n`)),
    ).toBe(false);
    const standalone = {
      ...metadata,
      children: undefined,
      sources: [metadata.sources[0]],
      parent: metadata.children[0],
    };
    const noTable = `${body.slice(0, body.indexOf("\n## Children")).trimEnd()}\n`;
    delete standalone.children;
    expect(validateWorkdown(document(standalone, noTable))).toBe(true);
    expect(validateWorkdown(document(standalone))).toBe(false);
    expect(
      validateWorkdown(
        document(
          {
            ...standalone,
            parent: { ...standalone.parent, source_id: metadata.source_id },
          },
          noTable,
        ),
      ),
    ).toBe(false);
    expect(
      validateWorkdown(document({ ...metadata, parent: metadata.children[0] })),
    ).toBe(false);
    expect(
      validateWorkdown(
        document({
          ...metadata,
          children: [metadata.children[0], metadata.children[0]],
          sources: [...metadata.sources, metadata.sources[1]],
        }),
      ),
    ).toBe(false);
    expect(
      validateWorkdown(
        document({
          ...metadata,
          sources: [
            metadata.sources[0],
            { ...metadata.sources[1], title: "Wrong source" },
          ],
        }),
      ),
    ).toBe(false);
  });
});
