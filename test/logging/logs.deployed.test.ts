import { expect, it } from "vitest";
import type { Commands } from "../../src/rpc/generated/contract";
import { outputValidators } from "../../src/rpc/generated/validators.js";
import { createDeployedRpc, requireDeployedEpic } from "../deployed-harness";
import { createDeployedJira, recordJiraChangelog } from "../deployed-jira";

type Query = Commands["logs.list"]["params"];
const call = createDeployedRpc();

async function list(query: Query) {
  const { status, result } = await call("logs.list", query);
  expect(status).toBe(200);
  if (!outputValidators["logs.list"](result))
    throw new Error("Invalid logs.list result; content suppressed");
  expect(result.kind).toBe(query.kind);
  expect(result.order).toBe("newest-first");
  expect(result.events.length).toBeLessThanOrEqual(query.limit ?? 20);
  return result;
}

it("rejects unauthenticated access and browses recent audit events newest-first across pages", async () => {
  expect((await call("logs.list", { kind: "audit" }, false)).status).toBe(401);
  const query = {
    kind: "audit",
    limit: 1,
    from: new Date(Date.now() - 60_000).toISOString(),
  } as const;
  // Discovery leaves ordinary authentication audit records without changing Jira content.
  for (let attempt = 0; attempt < 2; attempt++)
    expect((await call("rpc.discover", {})).status).toBe(200);
  const bounds = { ...query, to: new Date().toISOString() };
  await expect
    .poll(
      async () => {
        const first = await list(bounds);
        if (!first.nextCursor || !first.events[0]) return false;
        const second = await list({ ...bounds, cursor: first.nextCursor });
        const older = second.events[0];
        const newer = first.events[0];
        if (!older) return false;
        expect(
          older.id !== newer.id,
          "Continuation repeated an audit event",
        ).toBe(true);
        expect(
          `${newer.time}#${newer.id}` > `${older.time}#${older.id}`,
          "Audit events are not in descending timestamp/ID order",
        ).toBe(true);
        return [newer, older].some(
          (event) =>
            event.source === "urn:workdown:audit" &&
            event.type === "com.forge-ahead.rpc.authentication",
        );
      },
      { timeout: 15_000, interval: 500 },
    )
    .toBe(true);
}, 60_000);

async function recordPublicationFixture(title: string) {
  const issue = requireDeployedEpic();
  const jira = await createDeployedJira();
  const connection = "development-loopback";
  const started = (
    await call("exchange.start", { connection, profile: "jira-epic", issue })
  ).result;
  if (
    !outputValidators["exchange.start"](started) ||
    !started.loopback ||
    started.connection !== connection ||
    !started.document.startsWith(`ari:cloud:jira:${jira.cloudId}:issue/`)
  )
    throw new Error(
      "Expected a development loopback Exchange; content suppressed",
    );

  const timestamp = new Date();
  await recordJiraChangelog(jira, issue, title, timestamp);
  await expect
    .poll(
      async () => {
        const { result } = await call("publication.status", {
          connection,
          document: started.document,
        });
        if (!outputValidators["publication.status"](result))
          throw new Error("Invalid Publication status; content suppressed");
        return (result.publishedSequence ?? 0) > started.updateSequenceNumber;
      },
      { timeout: 60_000, interval: 1_000 },
    )
    .toBe(true);
  return timestamp.toISOString();
}

it("reads back a genuine publication summary from installed operational storage", async ({
  task,
}) => {
  const from = await recordPublicationFixture(task.name);
  const query = {
    kind: "operational",
    type: "com.workdown.log.info",
    from,
  } as const;
  async function hasPublicationSummary() {
    let cursor: string | undefined;
    for (let pageNumber = 0; pageNumber < 5; pageNumber++) {
      const page = await list({ ...query, ...(cursor && { cursor }) });
      if (
        page.events.some(
          (event) =>
            "event" in event.data &&
            event.data.event === "workdown.publication.summary",
        )
      )
        return true;
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    return false;
  }
  await expect
    .poll(hasPublicationSummary, { timeout: 15_000, interval: 1_000 })
    .toBe(true);
}, 180_000);
