import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { parse } from "yaml";

const root = new URL("../../", import.meta.url);
const fallow = fileURLToPath(new URL("node_modules/.bin/fallow", root));

function report(args, allowedStatuses) {
  const { status, stdout, stderr, error } = spawnSync(
    fallow,
    [...args, "--format", "json", "--quiet"],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, FALLOW_TELEMETRY: "off" },
    },
  );
  if (error) throw error;
  expect(allowedStatuses, stderr || stdout).toContain(status);
  return JSON.parse(stdout);
}

it("classifies manifest-declared Forge handlers and UI resources as production entry points", () => {
  const manifest = parse(readFileSync(new URL("manifest.yml", root), "utf8"));
  const handlers = manifest.modules.function.map(({ handler }) => {
    const separator = handler.lastIndexOf(".");
    return [
      `src/${handler.slice(0, separator)}.ts`,
      handler.slice(separator + 1),
    ];
  });
  const resources = manifest.resources
    .map(({ path }) => path)
    .filter((path) => /\.[jt]sx?$/.test(path));
  const paths = [...new Set([...handlers.map(([path]) => path), ...resources])];

  const { entry_points } = report(["project", "info", "--entry-points"], [0]);
  const missing = paths.filter(
    (path) => !entry_points.some((entry) => entry.path === path),
  );
  expect(missing, "Files missing from Fallow entry points").toEqual([]);

  const { findings } = report(
    ["dead-code", "--production", "--include-entry-exports"],
    [0, 1],
  );
  const unused = findings.flatMap(({ rule, location: { path }, details }) => {
    if (rule === "unused-file" && paths.includes(path)) return [path];
    if (
      rule === "unused-export" &&
      handlers.some(
        ([file, name]) => file === path && name === details.export_name,
      )
    ) {
      return [`${path}:${details.export_name}`];
    }
    return [];
  });
  expect(unused, "Manifest entries reported as unused").toEqual([]);
});

it("reports exports used only by tests as warnings by default", () => {
  const { rules } = report(["config", "show"], [0]);
  expect(rules["test-only-export"]).toBe("warn");
});
