import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import Ajv from "ajv";
import standaloneCode from "ajv/dist/standalone/index.js";
import { generateContract, schemaType } from "./command-contract.mjs";

const contractPath = "src/rpc/openrpc.json";
const artifacts = generateContract(
  JSON.parse(readFileSync(contractPath, "utf8")),
  contractPath,
);
const ajv = new Ajv({ code: { source: true, esm: true } });
const frontmatterPath = "src/workdown/workdown-frontmatter.schema.json";
const schema = JSON.parse(readFileSync(frontmatterPath, "utf8"));
const frontmatterType = schemaType(
  schema,
  schema.definitions,
  "#/definitions/",
);
const frontmatter = standaloneCode(ajv, {
  validateFrontmatter: ajv.addSchema(schema).getSchema(schema.$id).schema.$id,
});
const outputs = {
  "src/rpc/generated/contract.ts": artifacts.contract,
  "src/rpc/generated/validators.js": artifacts.validators,
  "src/rpc/generated/validators.d.ts": artifacts.declarations,
  "src/rpc/generated/policy.ts": artifacts.policy,
  "src/generated/frontmatter.js": frontmatter,
  "src/generated/frontmatter.d.ts": `// Generated from ${frontmatterPath}; do not edit.\nexport type Frontmatter = ${frontmatterType};\nexport const validateFrontmatter: (value: unknown) => value is Frontmatter;\n`,
};
for (const [path, content] of Object.entries(outputs)) {
  if (process.argv.includes("--check")) {
    if (readFileSync(path, "utf8") !== content)
      throw new Error(`Contract drift: ${path}`);
  } else {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
}
