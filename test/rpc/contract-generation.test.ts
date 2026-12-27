import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("generates the library's Command artifacts and detects drift without rewriting", () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const cwd = mkdtempSync(join(root, "node_modules", "tmp_rovo_contract_"));
  const options = { cwd, encoding: "utf8" as const };
  try {
    cpSync(join(root, "package.json"), join(cwd, "package.json"));
    mkdirSync(join(cwd, "scripts"));
    cpSync(
      join(root, "scripts/generate-contract.mjs"),
      join(cwd, "scripts/generate-contract.mjs"),
    );
    for (const [dir, name] of [
      ["src/rpc", "openrpc.json"],
      ["src/workdown", "workdown-frontmatter.schema.json"],
    ] as const) {
      mkdirSync(join(cwd, dir), { recursive: true });
      cpSync(join(root, dir, name), join(cwd, dir, name));
    }

    execFileSync("npm", ["run", "contract:generate"], options);
    execFileSync("npm", ["run", "lint:check:contract"], options);

    const changed = "src/rpc/generated/validators.js";
    const missing = "src/generated/frontmatter.d.ts";
    const stale = "// stale artifact\n";
    writeFileSync(join(cwd, changed), stale);
    unlinkSync(join(cwd, missing));

    const check = spawnSync("npm", ["run", "lint:check:contract"], options);
    expect(check.status).toBe(1);
    expect(check.stderr).toContain(`${changed} differs`);
    expect(check.stderr).toContain(`${missing} is missing`);
    expect(readFileSync(join(cwd, changed), "utf8")).toBe(stale);
    expect(() => readFileSync(join(cwd, missing))).toThrow(/ENOENT/);
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}, 15_000);
