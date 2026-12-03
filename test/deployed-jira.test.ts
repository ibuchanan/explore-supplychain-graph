import { expect, it, vi } from "vitest";
import {
  appendChangelog,
  createDeployedJira,
  recordJiraChangelog,
} from "./deployed-jira";

const timestamp = new Date("2026-12-03T15:00:00.000Z");
const paragraph = (text: string) => ({
  type: "paragraph",
  content: [{ type: "text", text }],
});
const heading = (text: string) => ({
  type: "heading",
  attrs: { level: 1 },
  content: [{ type: "text", text }],
});
const bullet = (text: string) => ({
  type: "listItem",
  content: [paragraph(text)],
});
const list = (...items: string[]) => ({
  type: "bulletList",
  content: items.map(bullet),
});
const doc = (...content: object[]) => ({ type: "doc", version: 1, content });
const entry = `${timestamp.toISOString()}: verifies logging`;

it("creates a Changelog after existing rich content or in an empty description", () => {
  const existing = {
    type: "paragraph",
    content: [
      { type: "text", text: "Epic brief", marks: [{ type: "strong" }] },
    ],
  };
  expect(appendChangelog(doc(existing), "verifies logging", timestamp)).toEqual(
    doc(existing, heading("Changelog"), list(entry)),
  );
  expect(appendChangelog(null, "verifies logging", timestamp)).toEqual(
    doc(heading("Changelog"), list(entry)),
  );
});

it("appends to the existing Changelog list without changing other sections", () => {
  const content = doc(
    heading("Changelog"),
    paragraph("Fixture history"),
    list("Dec 3, 2026: test logging"),
    heading("Notes"),
    list("Other notes"),
  );
  const before = structuredClone(content);
  expect(appendChangelog(content, "verifies logging", timestamp)).toEqual(
    doc(
      heading("Changelog"),
      paragraph("Fixture history"),
      list("Dec 3, 2026: test logging", entry),
      heading("Notes"),
      list("Other notes"),
    ),
  );
  expect(content).toEqual(before);
});

it("starts a list under an existing heading rather than appending to the next section", () => {
  expect(
    appendChangelog(
      doc(heading("Changelog"), heading("Notes"), list("Other notes")),
      "verifies logging",
      timestamp,
    ),
  ).toEqual(
    doc(
      heading("Changelog"),
      list(entry),
      heading("Notes"),
      list("Other notes"),
    ),
  );
});

it("updates only the description of the requested Jira fixture", async () => {
  const cloudId = "12345678-0000-0000-0000-123456789abc";
  const url = `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3/issue/DEMO-1`;
  const description = doc(paragraph("Fixture brief"));
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ cloudId }))
    .mockResolvedValueOnce(Response.json({ fields: { description } }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json({ fields: {} }));
  const jira = await createDeployedJira(
    {
      FORGE_SITE: "example.atlassian.net",
      WORKDOWN_TEST_EMAIL: "test@example.invalid",
      WORKDOWN_TEST_API_TOKEN: "fake",
    },
    request,
  );
  await recordJiraChangelog(jira, "DEMO-1", "verifies logging", timestamp);
  expect(request.mock.calls[0]?.[1]).not.toHaveProperty("headers");
  expect(request.mock.calls[1]?.[0]).toBe(`${url}?fields=description`);
  expect(request.mock.calls[2]?.[0]).toBe(url);
  expect(request.mock.calls[2]?.[1]).toMatchObject({
    method: "PUT",
    body: JSON.stringify({
      fields: {
        description: doc(
          paragraph("Fixture brief"),
          heading("Changelog"),
          list(entry),
        ),
      },
    }),
  });
  await expect(
    recordJiraChangelog(jira, "DEMO-1", "verifies logging", timestamp),
  ).rejects.toThrow(/Expected Jira description in ADF/);
  expect(request).toHaveBeenCalledTimes(4);
});
