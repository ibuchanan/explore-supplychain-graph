import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateContract } from "@forge-ahead/rpc/generator";
import { expect, it } from "vitest";
import catalog from "../../src/rpc/openrpc.json";

it("generates the library's Command artifacts and detects drift without rewriting", () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const cwd = mkdtempSync(join(root, "node_modules", "tmp_rovo_contract_"));
  const options = { cwd, encoding: "utf8" as const };
  try {
    cpSync(join(root, "package.json"), join(cwd, "package.json"));
    mkdirSync(join(cwd, "scripts"));
    for (const script of ["generate-contract.mjs", "schema-type.mjs"]) {
      cpSync(join(root, "scripts", script), join(cwd, "scripts", script));
    }
    for (const [dir, name] of [
      ["src/rpc", "openrpc.json"],
      ["src/workdown", "workdown-frontmatter.schema.json"],
    ] as const) {
      mkdirSync(join(cwd, dir), { recursive: true });
      cpSync(join(root, dir, name), join(cwd, dir, name));
    }

    execFileSync("npm", ["run", "contract:generate"], options);
    for (const [name, content] of Object.entries(
      generateContract(catalog, "openrpc.json"),
    )) {
      if (name === "validators.js") continue;
      expect(
        readFileSync(join(cwd, "src/rpc/generated", name), "utf8"),
        name,
      ).toBe(content);
    }
    execFileSync("npm", ["run", "lint:check:contract"], options);
    expect(
      readFileSync(join(cwd, "src/rpc/generated/extensions.d.ts"), "utf8"),
    ).toContain(
      "validatePublicationNotification: (value: unknown) => value is PublicationNotification",
    );

    const artifact = join(cwd, "src/rpc/generated/validators.js");
    const stale = "// stale artifact\n";
    writeFileSync(artifact, stale);
    const check = spawnSync("npm", ["run", "lint:check:contract"], options);
    expect(check.status).toBe(1);
    expect(check.stderr).toMatch(/drift:.*validators\.js/i);
    expect(readFileSync(artifact, "utf8")).toBe(stale);
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}, 15_000);
