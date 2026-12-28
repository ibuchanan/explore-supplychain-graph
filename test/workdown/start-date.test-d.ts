import type { resolveStartDate } from "../../src/workdown/start-date";

type Resolution = Awaited<ReturnType<typeof resolveStartDate>>;
type Resolve<T extends Resolution> = T;

// @ts-expect-error A resolved ID cannot also be unreadable.
export type ConflictingResolution = Resolve<{
  id: "customfield_42";
  error: "field-unreadable";
}>;

// @ts-expect-error Only an unreadable catalog can be transient.
export type TransientUnresolved = Resolve<{
  error: "field-unresolved";
  transient: true;
}>;
