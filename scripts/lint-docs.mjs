import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Only maintained Markdown. Historical evidence and design notes are archives.
const scope = [
  "AGENTS.md",
  "CODE_OF_CONDUCT.md",
  "CONTRIBUTING.md",
  "DEVELOPMENT.md",
  "GLOSSARY-MAP.md",
  "README.md",
  "SECURITY.md",
  ":(glob)docs/**/*.md",
  ":(glob)specs/**/*.md",
  ":(exclude)specs/design-history/",
  ":(exclude)specs/evidence/",
  "resources/scg-scout/guidance.md",
  ":(glob)test/exploratory/**/*.md",
];

const base = process.argv[2] ?? "HEAD";
const gitPaths = (command, ...args) =>
  execFileSync("git", [command, "-z", ...args, "--", ...scope], {
    encoding: "utf8",
  }).split("\0");
const changed = gitPaths(
  "diff",
  "--name-only",
  "--diff-filter=ACMRT",
  "--end-of-options",
  base,
);
const untracked = gitPaths("ls-files", "--others", "--exclude-standard");
const files = [...new Set([...changed, ...untracked])].filter(
  (file) => file && lstatSync(file, { throwIfNoEntry: false })?.isFile(),
);

if (files.length === 0) {
  console.log("No changed maintained Markdown files.");
} else {
  const markdown = spawnSync(
    "markdownlint-cli2",
    files.map((file) => `:${file}`),
    { stdio: "inherit" },
  );
  const spelling = spawnSync(
    "cspell",
    ["lint", ...files.map((file) => pathToFileURL(file).href)],
    { stdio: "inherit" },
  );
  for (const result of [markdown, spelling]) {
    if (result.error) console.error(result.error.message);
    if (result.status !== 0) process.exitCode = 1;
  }
}
