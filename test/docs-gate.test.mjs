import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";

function withDocsRepository(test) {
  const scratch = resolve("node_modules/.cache");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "tmp_rovo_docs_gate_"));
  const git = (...args) => execFileSync("git", args, { cwd: root });
  const write = (path, contents) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
  };
  try {
    for (const file of [
      "package.json",
      ".markdownlint-cli2.jsonc",
      ".cspell.jsonc",
    ]) {
      copyFileSync(file, join(root, file));
    }
    write("scripts/lint-docs.mjs", readFileSync("scripts/lint-docs.mjs"));
    symlinkSync(
      resolve("node_modules"),
      join(root, "node_modules"),
      "junction",
    );
    git("init", "--quiet");
    write("docs/old.md", "## A historrical notee\n");
    git("add", "docs/old.md");
    git(
      "-c",
      "user.name=Docs Gate",
      "-c",
      "user.email=docs@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=.",
      "commit",
      "--quiet",
      "-m",
      "Historical baseline",
    );
    const lint = () => {
      const result = spawnSync("npm", ["run", "lint:docs", "--", "HEAD"], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { status: result.status, output: result.stdout + result.stderr };
    };
    test({ git, lint, root, write });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

it("reports Markdown and spelling errors in the same changed maintained guide", () => {
  withDocsRepository(({ git, lint, write }) => {
    const guide = "docs/how-to/new guide.md";
    write(guide, "## A zzyzxspelingmistake\n");
    git("add", guide);

    const { status, output } = lint();
    expect(status, output).toBe(1);
    expect(output).toMatch(/new guide\.md.*MD041/);
    expect(output).toMatch(/new guide\.md.*Unknown word.*zzyzxspelingmistake/);
    expect(output).not.toContain("old.md");
  });
});

it("ignores local artifacts and archives while checking a new maintained guide", () => {
  withDocsRepository(({ git, lint, root, write }) => {
    const defect = "## A zzyzxspelingmistake\n";
    write(".gitignore", "audit-output/\n.scratch/\n");
    write(".scratch/notes.md", defect);
    write("docs/audit-output/generated.md", defect);
    write("specs/evidence/old-run.md", defect);
    write("specs/design-history/old-design.md", defect);
    write("CHANGELOG.md", defect);
    write("vendor/skills/SKILL.md", defect);
    symlinkSync(
      join(root, "vendor/skills"),
      join(root, "docs/linked-skills"),
      "junction",
    );
    git("add", "specs", "CHANGELOG.md", "docs/linked-skills");
    write("docs/how-to/fresh guide.md", "# A fresh guide\n");

    const { status, output } = lint();
    expect(status, output).toBe(0);
    expect(output).toContain("Linting: 1 file");
    expect(output).toContain("Files checked: 1");
  });
});
