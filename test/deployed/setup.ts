import { beforeAll } from "vitest";
import { requireCurrentDeployment } from "./harness";

// Every deployed suite stops before side effects on a stale installation.
beforeAll(() => requireCurrentDeployment(), 45_000);
