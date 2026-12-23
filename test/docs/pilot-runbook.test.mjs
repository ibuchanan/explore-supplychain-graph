import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = (path) =>
  readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const pilot = "evaluate-a-two-site-workdown-pilot.md";
const setup = "configure-a-destination-automation-webhook.md";

it("hands Mode B off to the pilot runbook and uses a maintained webhook guide", () => {
  const demo = read("docs/tutorials/demo-a-shared-epic-in-development.md");
  const modeB = demo.match(/^## Mode B[^\n]*\n([\s\S]*?)(?=^## )/m)?.[1];
  expect(modeB).toContain("[two-site pilot checklist][pilot-checklist]");
  expect(modeB).not.toMatch(
    /Before scheduling|explicitly enabled|graph connection/,
  );
  expect(demo).toContain(`[pilot-checklist]: ../how-to/${pilot}`);

  const runbook = read(`docs/how-to/${pilot}`);
  expect(runbook).not.toContain(
    "../tutorials/demo-a-shared-epic-in-development.md",
  );
  expect(runbook).toContain(`[automation]: ${setup}`);
  const webhook = read(`docs/how-to/${setup}`);
  expect(webhook).toContain("`webhooks.set`");
  expect(webhook).toContain("`webhooks.get`");
});

it("requires separate evidence for app suppression and Automation handling", () => {
  const runbook = read(`docs/how-to/${pilot}`);
  const suppression = runbook.match(/\*\*P5a — ([\s\S]*?)(?=\n- \[ \])/);
  const handling = runbook.match(/\*\*P5b — ([\s\S]*?)(?=\n- \[ \])/);

  expect(suppression?.[1] ?? "").toMatch(
    /unchanged[\s\S]*no new notification/i,
  );
  expect(handling?.[1] ?? "").toMatch(/approved[\s\S]*duplicate or stale/i);
  expect(handling?.[1] ?? "").toMatch(/Automation run history[\s\S]*receipt/i);
  expect(handling?.[1]).toContain("**Unverified**");
  expect(runbook).toMatch(/P5a and P5b must both pass/);
});
