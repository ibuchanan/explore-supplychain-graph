import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { generateContract } from "@forge-ahead/rpc/generator";
import Ajv from "ajv";
import standaloneCode from "ajv/dist/standalone/index.js";
import { minifySync } from "rolldown/utils";
import { schemaType } from "./schema-type.mjs";

const check = process.argv.includes("--check");
const contractPath = "src/rpc/openrpc.json";
const generated = "src/rpc/generated";
const catalog = JSON.parse(readFileSync(contractPath, "utf8"));
const components = [
  "DocumentId",
  "RetryStageStatus",
  "StoredAuditEvent",
  "StoredOperationalEvent",
];
const schemas = catalog.components.schemas;
const prefix = "#/components/schemas/";
const notification = catalog["x-notifications"].find(
  ({ name }) => name === "publication.published",
);
const notificationSchema = {
  type: "object",
  additionalProperties: false,
  required: ["jsonrpc", "method", "params"],
  properties: {
    jsonrpc: { const: "2.0" },
    method: { const: notification.name },
    params: notification.payload,
  },
};
const auxSchemaId = "urn:workdown:command-extensions";
const aux = new Ajv({ code: { source: true, esm: true }, strict: true });
aux.addSchema(
  JSON.parse(
    JSON.stringify({
      $id: auxSchemaId,
      definitions: { ...schemas, PublicationNotification: notificationSchema },
    }).replaceAll(prefix, "#/definitions/"),
  ),
);
const extensions = [...components, "PublicationNotification"];
const auxCode = standaloneCode(
  aux,
  Object.fromEntries(
    extensions.map((name) => [
      `validate${name}`,
      `${auxSchemaId}#/definitions/${name}`,
    ]),
  ),
).replaceAll(
  'require("ajv/dist/runtime/ucs2length").default',
  "(str => Array.from(str).length)",
);
if (auxCode.includes("require("))
  throw new Error("Unsupported Ajv runtime helper in ESM output");
const auxDeclarations = extensions
  .map((name) => {
    const type = schemaType(
      name === "PublicationNotification" ? notificationSchema : schemas[name],
      schemas,
      prefix,
    );
    return `export type ${name} = ${type};\nexport const validate${name}: (value: unknown) => value is ${name};\n`;
  })
  .join("");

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
const commandArtifacts = generateContract(catalog, basename(contractPath));
const outputs = {
  // npm installs this upstream package under the app's scoped alias.
  [join(generated, "contract.ts")]: commandArtifacts["contract.ts"].replace(
    'from "forge-ahead-rpc/client"',
    'from "@forge-ahead/rpc/client"',
  ),
  [join(generated, "validators.js")]: minifyValidator(
    "validators.js",
    commandArtifacts["validators.js"],
    contractPath,
  ),
  [join(generated, "validators.d.ts")]: commandArtifacts["validators.d.ts"],
  [join(generated, "web-policy.ts")]: commandArtifacts["web-policy.ts"],
  [join(generated, "remediation.ts")]: commandArtifacts["remediation.ts"],
  [`${generated}/extensions.js`]: minifyValidator(
    "extensions.js",
    auxCode,
    contractPath,
  ),
  [`${generated}/extensions.d.ts`]: `// Generated from ${contractPath}; do not edit.\n${auxDeclarations}`,
  "src/generated/frontmatter.js": minifyValidator(
    "frontmatter.js",
    frontmatter,
    frontmatterPath,
  ),
  "src/generated/frontmatter.d.ts": `// Generated from ${frontmatterPath}; do not edit.\nexport type Frontmatter = ${frontmatterType};\nexport const validateFrontmatter: (value: unknown) => value is Frontmatter;\n`,
};
function minifyValidator(filename, code, source) {
  const result = minifySync(filename, code, { sourceType: "module" });
  if (result.errors.length > 0) {
    throw new Error(
      `Cannot minify ${filename}: ${JSON.stringify(result.errors)}`,
    );
  }
  return `// Generated from ${source}; do not edit.\n${result.code.trimEnd()}\n`;
}

for (const [path, content] of Object.entries(outputs)) {
  if (check) {
    if (readFileSync(path, "utf8") !== content)
      throw new Error(`Contract drift: ${path}`);
  } else {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
}
