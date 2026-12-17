import { Context, Effect } from "effect";

export type TripwireHandler = (
  site: string,
  info?: Record<string, unknown>,
) => Effect.Effect<void, Error>;

/** Fails, dies, or hangs at a named site, in simulations only. */
export const Tripwire = Context.Reference<TripwireHandler | undefined>(
  "ponder/Tripwire",
  { defaultValue: () => undefined },
);

export const tripwire = (
  site: string,
  info?: Record<string, unknown>,
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const handler = yield* Tripwire;
    if (handler !== undefined) yield* handler(site, info);
  });
