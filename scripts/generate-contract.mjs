import { generateContractFiles } from "@forge-ahead/rpc/generator";

const result = generateContractFiles({
  mode: process.argv.includes("--check") ? "check" : "generate",
  spec: "src/rpc/openrpc.json",
  out: "src/rpc/generated",
  validators: {
    components: [
      "DocumentId",
      "RetryStageStatus",
      "StoredAuditEvent",
      "StoredOperationalEvent",
    ],
    schemas: {
      Frontmatter: {
        path: "src/workdown/workdown-frontmatter.schema.json",
        out: "src/generated/frontmatter",
      },
    },
  },
});

if (result.isErr()) {
  console.error(result.error.message);
  process.exitCode = 1;
}
