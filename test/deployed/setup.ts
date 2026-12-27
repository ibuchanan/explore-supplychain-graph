import { beforeAll } from "vitest";
import { requireCurrentDeployment } from "./harness";

declare module "vitest" {
  interface TaskMeta {
    contractSha256?: string;
  }
}

// Every deployed suite stops before side effects on a stale installation.
// biome-ignore lint/correctness/noEmptyPattern: Vitest requires a destructured context to access the suite argument.
beforeAll(async ({}, suite) => {
  const { digest } = await requireCurrentDeployment();
  suite.meta.contractSha256 = digest;
}, 45_000);
