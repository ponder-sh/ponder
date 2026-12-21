import { Context, Data, Effect } from "effect";

/** Simulated failure; not a known Ponder error, so it prints a stack like a bug. */
export class TripwireError extends Data.TaggedError("TripwireError")<{
  readonly site: string;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export type TripwireHandler = (
  site: string,
  info?: Record<string, unknown>,
) => Effect.Effect<void, unknown>;

/** Fails, dies, or hangs at a named site, in simulations only. */
export const Tripwire = Context.Reference<TripwireHandler | undefined>(
  "ponder/Tripwire",
  { defaultValue: () => undefined },
);

export const tripwire = (
  site: string,
  info?: Record<string, unknown>,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const handler = yield* Tripwire;
    // Note: An injected failure is outside the typed errors, like the faults it simulates.
    if (handler !== undefined)
      yield* handler(site, info) as Effect.Effect<void>;
  });
