import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { createDeployedRpc, loadDeployedScenarios } from "../deployed-harness";
import { createDeployedJira } from "../deployed-jira";

it("allocates one next sequence for concurrent changed-content starts on a disposable Epic", async () => {
  const scenarios = loadDeployedScenarios();
  const sample = Object.values(scenarios.issues).find(
    (issue) =>
      issue.projectType === "company-managed" &&
      !("errorCode" in issue.expected),
  );
  if (!sample)
    throw new Error("Configure a successful company-managed Epic scenario");
  const jira = await createDeployedJira();
  const source = await jira<{
    fields: { project: { id: string }; issuetype: { id: string } };
  }>(`issue/${sample.key}?fields=project,issuetype`);
  const original = "Disposable sequence baseline";
  const changed = "Disposable sequence changed";
  const adf = (text: string) => ({
    type: "doc",
    version: 1,
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
  const created = await jira<{ key: string }>("issue", "POST", {
    fields: {
      project: { id: source.fields.project.id },
      issuetype: { id: source.fields.issuetype.id },
      summary: "Disposable Workdown sequence verification",
      description: adf(original),
    },
  });
  // Keep the identity locally for inspection/recovery, never in committed output.
  writeFileSync(
    new URL("../exchange-sequence.local.json", import.meta.url),
    JSON.stringify({ key: created.key, restoration: "pending" }, null, 2),
  );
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
    issue: created.key,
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
  let restored = false;
  try {
    const baseline = await start();
    expect(baseline.updateSequenceNumber).toBe(1);
    await retained(baseline, original, 1);
    await jira(`issue/${created.key}`, "PUT", {
      fields: { description: adf(changed) },
    });
    const updated = await jira<{ fields: { description: unknown } }>(
      `issue/${created.key}?fields=description`,
    );
    expect(
      JSON.stringify(updated.fields.description) ===
        JSON.stringify(adf(changed)),
    ).toBe(true);
    const attempts = await Promise.all([start(), start()]);
    for (const ack of attempts) {
      expect(ack.document === baseline.document).toBe(true);
      expect(ack.updateSequenceNumber).toBe(2);
    }
    await retained(baseline, changed, 2);
    expect((await start()).updateSequenceNumber).toBe(2);
    await jira(`issue/${created.key}`, "PUT", {
      fields: { description: adf(original) },
    });
    const restoredSource = await jira<{ fields: { description: unknown } }>(
      `issue/${created.key}?fields=description`,
    );
    expect(
      JSON.stringify(restoredSource.fields.description) ===
        JSON.stringify(adf(original)),
    ).toBe(true);
    const finalAttempts = await Promise.all([start(), start()]);
    for (const ack of finalAttempts) {
      expect(ack.document === baseline.document).toBe(true);
      expect(ack.updateSequenceNumber).toBe(3);
    }
    await retained(baseline, original, 3);
    restored = true;
    expect((await start()).updateSequenceNumber).toBe(3);
    writeFileSync(
      new URL("../exchange-sequence.local.json", import.meta.url),
      JSON.stringify(
        { key: created.key, restoration: "verified", sequences: [1, 2, 3] },
        null,
        2,
      ),
    );
  } finally {
    if (!restored) {
      await jira(`issue/${created.key}`, "PUT", {
        fields: { description: adf(original) },
      });
      const ack = await start();
      await retained(ack, original, ack.updateSequenceNumber);
    }
  }
}, 180_000);
