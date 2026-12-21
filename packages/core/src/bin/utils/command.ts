import { Effect } from "effect";
import { satisfies } from "semver";
import { getExitCode, LoggedError } from "../../internal/errors.js";
import { Metrics } from "../../internal/metrics.js";
import { Options } from "../../internal/options.js";

/**
 * Exit with code 1, without the shutdown sequence, if the Node.js version is
 * not supported.
 */
export const checkNodeVersion = Effect.gen(function* () {
  if (satisfies(process.versions.node, ">=22.12")) return;

  yield* Effect.logError({
    msg: "Invalid Node.js version",
    version: process.versions.node,
    expected: ">=22.12",
  });
  process.exit(1);
});

/** Set the `ponder_version_info` metric. */
export const setVersionInfo = Effect.gen(function* () {
  const options = yield* Options;
  const metrics = yield* Metrics;

  if (options.version) {
    metrics.ponder_version_info.set(
      {
        version: options.version.version,
        major: options.version.major,
        minor: options.version.minor,
        patch: options.version.patch,
      },
      1,
    );
  }
});

/** Log `Build failed` and fail with a {@link LoggedError}. */
export const failBuild =
  (stage: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, LoggedError, R> =>
    effect.pipe(
      Effect.catch((error) =>
        Effect.andThen(
          Effect.logError({ msg: "Build failed", stage, error }),
          Effect.fail(new LoggedError({ code: getExitCode(error) })),
        ),
      ),
    );
