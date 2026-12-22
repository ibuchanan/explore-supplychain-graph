import { vi } from "vitest";

/**
 * Spies standing in for the Forge platform edges. Tests configure `read`,
 * `entity`, and `get`, and assert that `write` and `remote` stay untouched
 * when an operation must be read-only or local.
 *
 * - `read`: Jira REST calls made as the user (`asUser().requestJira`).
 * - `entity`: `kvs.entity(name)` factory; return `{ get, set }` per entity.
 * - `get`: `kvs.get`.
 * - `publish`: optional sink tests route log-event `set` calls to.
 * - `write`: storage and queue mutations (`kvs.set/transact/query`, `Queue.push`).
 * - `remote`: app-identity and network egress (`asApp`, `fetch`, secrets, Graph ingest).
 */
export const createBoundary = () => ({
  read: vi.fn(),
  entity: vi.fn(),
  get: vi.fn(),
  publish: vi.fn(),
  write: vi.fn(),
  remote: vi.fn(),
});

type Boundary = ReturnType<typeof createBoundary>;

// Use from `vi.mock` factories: the factory runs lazily, after imports resolve.
// vi.mock("@forge/api", async () => (await import("../support/forge-boundary")).forgeApi(boundary));

export const forgeApi = (boundary: Boundary) => ({
  default: {
    asUser: () => ({ requestJira: boundary.read }),
    asApp: boundary.remote,
    fetch: boundary.remote,
  },
  assumeTrustedRoute: (path: string) => path,
  getAppContext: () => ({
    installationAri: { installationId: "test-installation" },
    environmentAri: { environmentId: "test-environment" },
  }),
});

export const forgeKvs = (boundary: Boundary) => ({
  kvs: {
    entity: boundary.entity,
    get: boundary.get,
    set: boundary.write,
    delete: boundary.write,
    transact: boundary.write,
    query: boundary.write,
    setSecret: boundary.write,
    deleteSecret: boundary.write,
    getSecret: boundary.remote,
  },
});

export const forgeEvents = (boundary: Boundary) => ({
  Queue: class {
    push = boundary.write;
  },
});

export const forgeTeamworkGraph = (boundary: Boundary) => ({
  default: { ingest: boundary.remote },
});
