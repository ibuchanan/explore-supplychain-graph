import { expect } from "vitest";

type Row = {
  version: string;
  publication?: string;
  revision?: string;
  payload: unknown;
};

export const state = {
  records: new Map<string, Row>(),
  onRead: undefined as
    | ((key: string, value: Row | undefined) => Row | undefined)
    | undefined,
  fail: false,
  beforeExecute: undefined as (() => void) | undefined,
  afterCommit: false,
  expectedWrites: 5,
  lifecycle: new Map<string, { revision: string }>(),
};

// In-memory stand-in for Forge KVS that honors conditions and transactions.
export function fakeKvs<T extends object>(actual: T) {
  return {
    ...actual,
    kvs: {
      entity: () => ({
        get: async (key: string) => {
          const value = state.records.get(key);
          return state.onRead ? state.onRead(key, value) : value;
        },
      }),
      transact: () => {
        const writes: Array<{
          key: string;
          value: { version: string; payload: unknown };
          conditions?: {
            filters(): Array<{ value?: unknown; condition?: unknown }>;
          };
        }> = [];
        const checks: Array<{
          key: string;
          conditions: NonNullable<(typeof writes)[number]["conditions"]>;
        }> = [];
        const transaction = {
          check(
            key: string,
            options: {
              entityName: string;
              conditions: (typeof checks)[number]["conditions"];
            },
          ) {
            expect(options.entityName).toBe("peer-lifecycle");
            checks.push({ key, conditions: options.conditions });
            return transaction;
          },
          set(
            key: string,
            value: { version: string; payload: unknown },
            options: {
              conditions?: {
                filters(): Array<{ value?: unknown; condition?: unknown }>;
              };
            },
          ) {
            writes.push({ key, value, ...options });
            return transaction;
          },
          async execute() {
            state.beforeExecute?.();
            if (state.fail) throw new Error("storage offline");
            for (const write of [...checks, ...writes]) {
              if (!write.conditions) continue;
              const filters = write.conditions.filters();
              const current = (
                "value" in write
                  ? state.records.get(write.key)
                  : state.lifecycle.get(write.key)
              ) as Record<string, unknown> | undefined;
              for (const raw of filters) {
                const filter = raw as unknown as {
                  property: string;
                  condition: string;
                  values: unknown[];
                };
                const actual = current?.[filter.property];
                if (
                  filter.condition === "NOT_EXISTS"
                    ? actual !== undefined
                    : actual !== filter.values[0]
                )
                  throw new Error("condition failed");
              }
            }
            expect(writes).toHaveLength(state.expectedWrites);
            for (const write of writes) {
              expect(
                Buffer.byteLength(JSON.stringify(write.value)),
              ).toBeLessThan(240 * 1024);
              state.records.set(write.key, structuredClone(write.value));
            }
            if (state.afterCommit) throw new Error("acknowledgment lost");
          },
        };
        return transaction;
      },
    },
  };
}

export function resetMockStorage() {
  state.records.clear();
  state.lifecycle.clear();
  state.expectedWrites = 5;
  state.onRead = undefined;
  state.fail = false;
  state.beforeExecute = undefined;
  state.afterCommit = false;
}
