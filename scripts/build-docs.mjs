import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

function* documentation(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name, "en"),
  )) {
    if (entry.name.startsWith(".")) continue;
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) yield* documentation(path);
    else if (entry.isFile() && /\.(?:md|markdown|txt)$/i.test(entry.name))
      yield [path, readFileSync(path, "utf8")];
  }
}

const output = "src/generated/docs.json";
const text = `${JSON.stringify(Object.fromEntries(documentation("docs")), null, 2)}\n`;
if (!existsSync(output) || readFileSync(output, "utf8") !== text) {
  mkdirSync(dirname(output), { recursive: true });
  // Build, lint, and tests can run in parallel; never expose a partial snapshot.
  const scratch = `${dirname(output)}/tmp_rovo_docs_${process.pid}.json`;
  try {
    writeFileSync(scratch, text, { flag: "wx" });
    renameSync(scratch, output);
  } finally {
    rmSync(scratch, { force: true });
  }
}
