import { expect, it } from "vitest";
import {
  createDeployedRpc,
  loadDeployedScenarios,
  loadSequenceFixture,
  saveSequenceFixture,
} from "../deployed/harness";
import { createDeployedJira } from "../deployed/jira";

const summary = "Disposable Workdown sequence verification";
const original = "Disposable sequence baseline";
const changed = "Disposable sequence changed";
const adf = (text: string) => ({
  type: "doc",
  version: 1,
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});

type Jira = Awaited<ReturnType<typeof createDeployedJira>>;

async function createDisposableEpic(jira: Jira) {
  const scenarios = loadDeployedScenarios();
  const sample = Object.values(scenarios.issues).find(
    (issue) =>
      issue.projectType === "company-managed" &&
      !("errorCode" in issue.expected),
  );
  if (!sample)
    throw new Error("Configure a successful company-managed Epic scenario");
  const source = await jira<{
    fields: { project: { id: string }; issuetype: { id: string } };
  }>(`issue/${sample.key}?fields=project,issuetype`);
  const created = await jira<{ key: string }>("issue", "POST", {
    fields: {
      project: { id: source.fields.project.id },
      issuetype: { id: source.fields.issuetype.id },
      summary,
      description: adf(original),
    },
  });
  return created.key;
}

// Reuse only an Epic this suite created on this site; never edit other issues.
async function reuseDisposableEpic(
  jira: Jira,
  recorded: { key: string; cloudId?: string },
) {
  if (recorded.cloudId !== undefined && recorded.cloudId !== jira.cloudId)
    throw new Error(
      "The recorded disposable Epic belongs to another site; delete test/exchange-sequence.local.json to create one on this site",
    );
  let issue: { fields: { summary: unknown } };
  try {
    issue = await jira(`issue/${recorded.key}?fields=summary`);
  } catch {
    throw new Error(
      "Cannot read the recorded disposable Epic; delete test/exchange-sequence.local.json to create a new one",
    );
  }
  if (issue.fields.summary !== summary)
    throw new Error(
      "The recorded issue is not the disposable sequence Epic; content suppressed",
    );
  return recorded.key;
}

it("allocates one next sequence for concurrent changed-content starts on the disposable Epic", async () => {
  const jira = await createDeployedJira();
  const recorded = loadSequenceFixture();
  const key = recorded
    ? await reuseDisposableEpic(jira, recorded)
    : await createDisposableEpic(jira);
  saveSequenceFixture({ key, cloudId: jira.cloudId, restoration: "pending" });
  const call = createDeployedRpc();
  type Ack = {
    connection: string;
    loopback: boolean;
    document: string;
    updateSequenceNumber: number;
  };
  const params = {
    connection: "development-loopback",
    profile: "jira-epic",
    issue: key,
  };
  async function start() {
    const response = await call("exchange.start", params);
    expect(response.status).toBe(200);
    return response.result as Ack;
  }
  async function retained(ack: Ack, text: string, sequence: number) {
    const response = await call("document.get", {
      connection: params.connection,
      document: ack.document,
    });
    expect(response.status).toBe(200);
    const value = response.result as Ack & { workdown: string };
    expect(value.document === ack.document && value.loopback === true).toBe(
      true,
    );
    expect(value.updateSequenceNumber).toBe(sequence);
    expect(value.workdown.includes(`## Description\n\n${text}\n`)).toBe(true);
  }
  async function setDescription(text: string) {
    const current = await jira<{ fields: { description: unknown } }>(
      `issue/${key}?fields=description`,
    );
    if (
      JSON.stringify(current.fields.description) === JSON.stringify(adf(text))
    )
      return;
    await jira(`issue/${key}`, "PUT", { fields: { description: adf(text) } });
    const updated = await jira<{ fields: { description: unknown } }>(
      `issue/${key}?fields=description`,
    );
    expect(
      JSON.stringify(updated.fields.description) === JSON.stringify(adf(text)),
    ).toBe(true);
  }
  let restored = false;
  try {
    // A previous interrupted run may have left the changed description.
    await setDescription(original);
    const baseline = await start();
    const n = baseline.updateSequenceNumber;
    expect(Number.isSafeInteger(n) && n > 0).toBe(true);
    if (!recorded) expect(n).toBe(1);
    await retained(baseline, original, n);
    await setDescription(changed);
    const attempts = await Promise.all([start(), start()]);
    for (const ack of attempts) {
      expect(ack.document === baseline.document).toBe(true);
      expect(ack.updateSequenceNumber).toBe(n + 1);
    }
    await retained(baseline, changed, n + 1);
    expect((await start()).updateSequenceNumber).toBe(n + 1);
    await setDescription(original);
    const finalAttempts = await Promise.all([start(), start()]);
    for (const ack of finalAttempts) {
      expect(ack.document === baseline.document).toBe(true);
      expect(ack.updateSequenceNumber).toBe(n + 2);
    }
    await retained(baseline, original, n + 2);
    restored = true;
    expect((await start()).updateSequenceNumber).toBe(n + 2);
    saveSequenceFixture({
      key,
      cloudId: jira.cloudId,
      restoration: "verified",
      sequences: [n, n + 1, n + 2],
    });
  } finally {
    if (!restored) {
      await setDescription(original);
      const ack = await start();
      await retained(ack, original, ack.updateSequenceNumber);
    }
  }
}, 180_000);
