import { type ConnectionPhase, connectionPhase } from "./connection-phase";
import type { Lifecycle } from "./connection-storage";

export type Payload = Lifecycle["payload"];
type Direction = Payload["record"]["direction"];
/** A phase name, or `inconsistent:<reason>` for an inconsistent phase. */
export type PhaseKey =
  | Exclude<ConnectionPhase["name"], "inconsistent">
  | `inconsistent:${Extract<ConnectionPhase, { name: "inconsistent" }>["reason"]}`;

const phaseKey = (phase: ConnectionPhase): PhaseKey =>
  phase.name === "inconsistent" ? `inconsistent:${phase.reason}` : phase.name;

/**
 * The next payload, or why the transition refused: the phase (or wrong
 * direction) it may not start from, or a named reason the phase alone does
 * not carry.
 */
export type TransitionResult<Reason extends string = never> =
  { payload: Payload } | { disallowed: PhaseKey | "wrong-direction" | Reason };

/** A pure lifecycle change that may start only from the listed phases. */
type Transition<Input, Reason extends string = never> = ((
  lifecycle: Lifecycle,
  now: number,
  input: Input,
) => TransitionResult<Reason>) & {
  /** Whether the direction and phase allow the transition at `now`. */
  allows: (lifecycle: Lifecycle, now: number) => boolean;
};

/**
 * Build a transition for one direction, or `either`. `apply` may still refuse
 * with a named reason for facts the phase does not carry; `allows` checks only
 * the direction and phase.
 */
export function transition<Input, Reason extends string = never>(
  direction: Direction | "either",
  from: readonly PhaseKey[],
  apply: (
    payload: Payload,
    input: Input,
    now: number,
  ) => Payload | { disallowed: Reason },
): Transition<Input, Reason> {
  const check = (
    lifecycle: Lifecycle,
    now: number,
  ): PhaseKey | "wrong-direction" =>
    direction === "either" || lifecycle.payload.record.direction === direction
      ? phaseKey(connectionPhase(lifecycle, now))
      : "wrong-direction";
  const allowed = (key: PhaseKey | "wrong-direction") =>
    key !== "wrong-direction" && from.includes(key);
  const run = (
    lifecycle: Lifecycle,
    now: number,
    input: Input,
  ): TransitionResult<Reason> => {
    const key = check(lifecycle, now);
    if (!allowed(key)) return { disallowed: key };
    const next = apply(lifecycle.payload, input, now);
    return "disallowed" in next ? next : { payload: next };
  };
  return Object.assign(run, {
    allows: (lifecycle: Lifecycle, now: number) =>
      allowed(check(lifecycle, now)),
  });
}
