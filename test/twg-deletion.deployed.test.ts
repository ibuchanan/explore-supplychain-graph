import { randomUUID } from "node:crypto";
import { closeSync, openSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { outputValidators } from "../src/rpc/generated/validators.js";
import { createDeployedRpc, requireDeployedEpic } from "./deployed-harness";
import { createDeployedJira } from "./deployed-jira";

it("retains and publishes a fresh same-project Epic for TWG deletion observation", async () => {
  if (process.env["WORKDOWN_RUN_DELETION_FIXTURE"] !== "yes")
    throw new Error(
      "Explicit approval is required to create and publish a live fixture",
    );
  const target = requireDeployedEpic();
  const call = createDeployedRpc();
  const jira = await createDeployedJira();
  const { fields } = await jira<{
    fields: { project: { id: string }; issuetype: { id: string } };
  }>(`issue/${target}?fields=project,issuetype`);
  const phrase = `Workdown deletion ${randomUUID()}`;
  const receipt = new URL("./twg-deletion.local.json", import.meta.url);
  // Refuse to overwrite the previous fixture's cleanup record or retry creation blindly.
  closeSync(openSync(receipt, "wx", 0o600));
  writeFileSync(receipt, JSON.stringify({ phrase }, null, 2));
  const fixture = await jira<{ key: string; id: string }>("issue", "POST", {
    fields: {
      project: { id: fields.project.id },
      issuetype: { id: fields.issuetype.id },
      summary: phrase,
    },
  });
  const document = `ari:cloud:jira:${jira.cloudId}:issue/${fixture.id}`;
  writeFileSync(
    receipt,
    JSON.stringify({ key: fixture.key, phrase, document }, null, 2),
  );
  const connection = "development-loopback";
  const { result: start } = await call("exchange.start", {
    connection,
    profile: "jira-epic",
    issue: fixture.key,
  });
  if (!outputValidators["exchange.start"](start))
    throw new Error("Invalid Exchange acknowledgment; content suppressed");
  expect(
    start.loopback &&
      start.connection === connection &&
      start.document === document,
  ).toBe(true);
  expect(start.updateSequenceNumber).toBe(1);

  const { result: retained } = await call("document.get", {
    connection,
    document,
  });
  if (!outputValidators["document.get"](retained))
    throw new Error("Invalid retained Workdown; content suppressed");
  expect(
    retained.document === document && retained.workdown.includes(phrase),
  ).toBe(true);
  expect(retained.updateSequenceNumber).toBe(1);

  const { result: status } = await call("publication.status", {
    connection,
    document,
  });
  if (!outputValidators["publication.status"](status))
    throw new Error("Invalid Publication status; content suppressed");
  expect(
    status.document === document &&
      status.connection === connection &&
      status.loopback,
  ).toBe(true);
  expect(status.retainedSequence).toBe(1);
  expect(status.publishedSequence).toBe(1);
}, 90_000);
