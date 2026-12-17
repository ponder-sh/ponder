import path from "node:path";
import {
  Cause,
  Clock,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Option,
  Random,
  References,
  Scheduler,
  Scope,
} from "effect";
import packageJson from "../../packages/core/package.json" with {
  type: "json",
};
import {
  buildApp,
  runApp,
} from "../../packages/core/src/bin/commands/start.js";
import { isBuildFailed } from "../../packages/core/src/bin/utils/command.js";
import { getExitCode } from "../../packages/core/src/bin/utils/exit.js";
import {
  Db,
  makeDb,
  makeDbTransports,
} from "../../packages/core/src/database/db.js";
import { ExternalIo } from "../../packages/core/src/internal/io.js";
import {
  createLogger,
  type LogLevel,
} from "../../packages/core/src/internal/logger.js";
import {
  Metrics,
  MetricsService,
} from "../../packages/core/src/internal/metrics.js";
import {
  buildOptions,
  Options,
} from "../../packages/core/src/internal/options.js";
import {
  Tripwire,
  type TripwireHandler,
} from "../../packages/core/src/internal/tripwire.js";
import { createRpc } from "../../packages/core/src/rpc/index.js";
import type { Server } from "../../packages/core/src/server/index.js";
import { writeApp } from "./app.js";
import { setIndexingFaultListener } from "./app-runtime.js";
import { type SimBlock, SimChain } from "./chain.js";
import { makeSimClock } from "./clock.js";
import { type DbStats, makeDbGate, makeSimDb } from "./db.js";
import {
  collectTables,
  LOG_MESSAGES,
  makeNormalize,
  type Observables,
  parseMetrics,
  type RunExit,
  type Status,
  stableStringify,
} from "./observables.js";
import type { Fault, Plan, RpcFault, TripwireFault } from "./plan.js";
import { Rng } from "./random.js";
import { makeSimRpc, type RpcStats } from "./rpc.js";
import { makeSimScheduler } from "./scheduler.js";

const SHUTDOWN_GRACE_PERIOD_MS = 5_000;

export type WorldResult = {
  /** `undefined` if the simulation completed as expected. */
  error: Error | undefined;
  virtualMs: number;
  wallMs: number;
  steps: number;
  /**
   * The virtual time (ms) from the start of each run of `plan.runs` until its
   * app was ready, or `undefined` if it never was.
   */
  runs: { app: string; readyMs: number | undefined }[];
  chains: { name: string; head: number; reorgs: number }[];
  /** Surviving canonical blocks of each chain at the end of the simulation. */
  canonical: { [chainName: string]: SimBlock[] };
  rpc: { hostname: string; stats: RpcStats }[];
  db: DbStats;
  /** I/O released out of the seeded order, which a rerun may not repeat. */
  lockWaits: number;
  observables: Observables;
};

/** The simulation ran into something that is not a Ponder failure. */
export class SimulationError extends Error {
  override name = "SimulationError";
}

/** Ponder failed. */
export class PonderFailure extends Error {
  override name = "PonderFailure";
}

const log = (msg: string, fields: Record<string, unknown> = {}) =>
  Effect.logDebug({ msg, service: "simulation", ...fields });

/** Build an Effect TripwireHandler from top-level `tripwire` faults for a run. */
const makeTripwireHandler = (
  tripwires: TripwireFault[],
  triggered: Set<TripwireFault>,
  isKilled: () => boolean,
): TripwireHandler | undefined => {
  if (tripwires.length === 0) return undefined;
  const counts = new Map<number, number>();
  return (site, info) =>
    Effect.suspend(() => {
      if (isKilled()) return Effect.void;
      for (let i = 0; i < tripwires.length; i++) {
        const t = tripwires[i]!;
        if (t.site !== site) continue;
        if (
          t.match !== undefined &&
          Object.entries(t.match).some(([k, v]) => info?.[k] !== v)
        ) {
          continue;
        }
        const count = (counts.get(i) ?? 0) + 1;
        counts.set(i, count);
        if (count !== (t.hit ?? 1)) continue;

        triggered.add(t);
        const msg = t.message ?? `Tripwire triggered at "${site}"`;
        const cause = t.causeMessage ? new Error(t.causeMessage) : undefined;
        const err = new Error(msg, cause ? { cause } : undefined);
        err.name = "TripwireError";

        if (t.action === "hang") return Effect.never;
        if (t.action === "die") return Effect.die(err);
        return Effect.fail(err);
      }
      return Effect.void;
    });
};

/**
 * Run the apps of `plan` against simulated chains and providers, with a
 * virtual clock and a seeded scheduler.
 */
export const runWorld = async ({
  plan,
  databaseUrl,
  appsDir,
  logLevel,
  canonical,
}: {
  plan: Plan;
  databaseUrl: string;
  appsDir: string;
  /** The log level of Ponder and the simulation. */
  logLevel: LogLevel;
  /** Optional pre-built canonical blocks per chain (skips live mining). */
  canonical?: { [chainName: string]: SimBlock[] };
}): Promise<WorldResult> => {
  const wallStart = performance.now();
  const mineEndTime = plan.startTime + plan.mineUntil;

  /** State of the current run. */
  let runIndex = 0;
  let readyAt: number | undefined;
  let currentServer: Server | undefined;
  const triggeredFaults = new Set<string>();
  const recordFault = (fault: Fault) => {
    triggeredFaults.add(stableStringify(fault));
  };

  // Chains and providers

  const chains = plan.chains.map(
    (chainPlan) =>
      new SimChain(
        chainPlan,
        plan.seed,
        plan.startTime,
        canonical?.[chainPlan.name],
      ),
  );
  const providers = new Map(
    plan.chains.map((chainPlan, i) => [
      chainPlan.id,
      plan.transport.chains[chainPlan.name]!.rpcs.map((rpcPlan, j) =>
        makeSimRpc({
          chain: chains[i]!,
          plan: rpcPlan,
          index: j,
          rng: new Rng(plan.transport.seed, `rpc:${chainPlan.id}:${j}`),
          startTime: plan.startTime,
          faults: plan.faults.filter(
            (f): f is RpcFault =>
              f.kind === "rpc" &&
              (f.chain === undefined || f.chain === chainPlan.name) &&
              (f.rpcIndex === undefined || f.rpcIndex === j),
          ),
          isReady: () => readyAt !== undefined,
          onFault: recordFault,
        }),
      ),
    ]),
  );

  // Apps

  const appDirs = plan.apps.map((app) => {
    const dir = path.join(appsDir, app.id);
    writeApp({ plan, app, dir, databaseUrl });
    return dir;
  });

  const port = 40_000 + new Rng(plan.seed, "port").int(0, 20_000);
  const normalize = makeNormalize({
    appsDir,
    port,
    database: databaseUrl.split("/").pop()!,
  });

  // Scheduler and clock

  let isShuttingDown = false;
  let probing = false;
  const jumpRng = new Rng(plan.scheduler.seed, "jumps");
  const scheduler = makeSimScheduler({
    random: new Rng(plan.scheduler.seed, "scheduler"),
    jumpRate: plan.scheduler.jumpRate,
    jump: () => {
      if (isShuttingDown || probing) return;
      // Note: Not to the next wakeup, which can skip woken but unrun tasks.
      const now = clock.currentTimeMillisUnsafe();
      clock.advanceTo(now + jumpRng.pick(plan.scheduler.jumps));
    },
  });
  const clock = makeSimClock(plan.startTime, scheduler.schedule);
  const gate = makeDbGate();
  const simDb = makeSimDb({
    plan,
    scheduler,
    gate,
    isReady: () => readyAt !== undefined,
    onFault: recordFault,
  });

  // Observables

  const observables: Observables = {
    exit: [],
    errors: [],
    logs: [],
    tables: {},
    status: {},
  };
  const runResults: WorldResult["runs"] = [];

  /** The last line of Ponder's pretty logger, for the next log event. */
  let pretty: string | undefined;
  const prettyLogger = createLogger({
    level: "info",
    mode: "pretty",
    color: false,
    write: (line) => {
      pretty = line;
    },
  });

  /** Records observables and the ready time. */
  const observer = Logger.make(({ message, logLevel, date }) => {
    const line = pretty;
    pretty = undefined;
    const [first] = message as [unknown];
    const { msg, ...fields } =
      typeof first === "object" && first !== null
        ? (first as Record<string, unknown>)
        : { msg: first };
    if (fields.service === "simulation") return;

    if (
      readyAt === undefined &&
      msg === "Started returning 200 responses" &&
      fields.endpoint === "/ready"
    ) {
      readyAt = date.getTime();
    }

    if ((logLevel === "Error" || logLevel === "Fatal") && line !== undefined) {
      observables.errors.push({
        run: runIndex,
        pretty: normalize(line).trimEnd().split("\n"),
      });
    }
    if (typeof msg === "string" && LOG_MESSAGES.has(msg)) {
      observables.logs.push({
        run: runIndex,
        level: logLevel.toLowerCase(),
        msg,
        fields: Object.fromEntries(
          Object.entries(fields)
            .filter(
              ([key, value]) =>
                ["duration", "retry_delay", "build_id", "last_active"].includes(
                  key,
                ) === false &&
                ["string", "number", "boolean"].includes(typeof value),
            )
            .map(([key, value]) => [
              key,
              typeof value === "string" ? normalize(value) : value,
            ]),
        ) as Observables["logs"][number]["fields"],
      });
    }
  });

  // The world

  /** Mine a block of `chain` at the time of its timestamp, until `mineEndTime`. */
  const mine = (chain: SimChain) =>
    Effect.gen(function* () {
      const rng = new Rng(plan.seed, `miner:${chain.plan.id}`);
      for (
        let n = chain.plan.historicalBlocks;
        chain.time(n) <= mineEndTime;
        n++
      ) {
        yield* sleepUntil(chain.time(n));
        const now = yield* Clock.currentTimeMillis;
        if (rng.bool(chain.plan.reorgRate)) {
          const depth = rng.int(1, chain.plan.maxReorgDepth);
          chain.reorg(depth, now);
          yield* log("Reorged simulated chain", {
            chain: chain.plan.name,
            depth,
          });
        }
        chain.mine(now);
      }
    });

  /** The HTTP endpoints of `server`, or only `/metrics` after an exit. */
  const probe = (server: Server | undefined, exited: boolean) =>
    Effect.gen(function* () {
      const status: Status = {};
      if (server === undefined) return status;
      const request = (path: string) =>
        Effect.promise(async () => server.hono.request(path));
      if (exited === false) {
        status.health = (yield* request("/health")).status;
        status.ready = (yield* request("/ready")).status;
        const response = yield* request("/status");
        status.status =
          response.status === 200
            ? yield* Effect.promise(() => response.json())
            : response.status;
      }
      const metrics = yield* request("/metrics");
      if (metrics.status === 200) {
        status.metrics = parseMetrics(
          yield* Effect.promise(() => metrics.text()),
        );
      }
      return status;
    });

  /** Run `plan.runs[index]`: start its app, and stop it at `stopAt` unless it exits first. */
  const runPlannedApp = (index: number) =>
    Effect.gen(function* () {
      const run = plan.runs[index]!;
      const app = plan.apps[run.app]!;
      const schema = run.schema ?? app.id;
      const cliOptions = {
        command: "start" as const,
        version: packageJson.version,
        root: appDirs[run.app]!,
        config: "ponder.config.ts",
        schema,
        logLevel,
        logFormat: "pretty",
        port,
      };

      const options = buildOptions({ cliOptions });
      const metricsService = new MetricsService();
      let killed = false;
      const runTripwires = plan.faults.filter(
        (f): f is TripwireFault =>
          f.kind === "tripwire" && (f.run === undefined || f.run === index),
      );
      const triggered = new Set<TripwireFault>();
      const tripwireHandler = makeTripwireHandler(
        runTripwires,
        triggered,
        () => killed,
      );

      const start = Effect.gen(function* () {
        const build = yield* buildApp({ cliOptions });
        const transports = yield* makeDbTransports({
          namespace: build.namespaceBuild,
          preBuild: build.preBuild,
          schemaBuild: build.schemaBuild,
        });
        const db = yield* makeDb(simDb.wrap(transports));
        const rpcs = yield* Effect.forEach(build.chains, (chain) => {
          const chainPlan = plan.chains.find((c) => c.id === chain.id)!;
          const chainProviders = providers.get(chain.id)!;
          const { subscribe } = plan.transport.chains[chainPlan.name]!;
          return createRpc({
            chain,
            concurrency: Math.floor(
              options.rpcMaxConcurrency / build.chains.length,
            ),
            transports: chainProviders.map((p) => p.transport),
            subscribe: subscribe
              ? chainProviders[
                  new Rng(plan.transport.seed, `ws:${chain.id}`).int(
                    0,
                    chainProviders.length - 1,
                  )
                ]!.connect
              : undefined,
          });
        });
        return yield* runApp({
          ...build,
          rpcs,
          onServer: (server) => {
            currentServer = server;
          },
        }).pipe(Effect.provideService(Db, db));
      }).pipe(
        Effect.catchIf(isBuildFailed, ({ code }) => Effect.succeed(code)),
      );

      yield* log("Started app", { run: index, app: app.id });
      const startedAt = yield* Clock.currentTimeMillis;
      runIndex = index;
      readyAt = undefined;
      currentServer = undefined;
      const result: WorldResult["runs"][number] = {
        app: app.id,
        readyMs: undefined,
      };
      runResults.push(result);

      const scope = yield* Scope.make();
      const scopedStart = start.pipe(
        Scope.provide(scope),
        Effect.provideService(Options, options),
        Effect.provideService(Metrics, metricsService),
      );
      const fiber = yield* Effect.forkDetach(
        tripwireHandler !== undefined
          ? Effect.provideService(scopedStart, Tripwire, tripwireHandler)
          : scopedStart,
      );

      let exit = yield* Effect.raceFirst(
        Fiber.await(fiber),
        sleepUntil(plan.startTime + run.stopAt).pipe(Effect.as(undefined)),
      );
      if (readyAt !== undefined) result.readyMs = readyAt - startedAt;

      /** Close the run's scope with Ponder's 5-second grace period. */
      const closeWithTimeout = (code: number) =>
        Effect.gen(function* () {
          isShuttingDown = true;
          try {
            const shutdown = yield* Effect.forkDetach(
              Fiber.interrupt(fiber).pipe(
                Effect.andThen(Scope.close(scope, Exit.void)),
              ),
            );
            const finished = yield* Fiber.await(shutdown).pipe(
              Effect.timeoutOption(SHUTDOWN_GRACE_PERIOD_MS),
            );
            const timedOut = Option.isNone(finished);
            if (timedOut) {
              yield* Effect.logError({
                msg: "Failed to shutdown within 5 seconds",
                code,
              });
            }
            return timedOut;
          } finally {
            isShuttingDown = false;
          }
        });

      // Note: No clock jumps while probing, so a healthy handler can't time out.
      probing = true;
      const status = yield* probe(currentServer, exit !== undefined).pipe(
        Effect.timeoutOption(1_000),
        Effect.exit,
      );
      probing = false;
      exit ??= fiber.pollUnsafe();
      if (Exit.isFailure(status) || Option.isNone(status.value)) {
        yield* closeWithTimeout(1);
        return yield* Effect.fail(
          new SimulationError(
            `Run ${index} HTTP probe ${Exit.isFailure(status) ? Cause.pretty(status.cause) : "timed out"}`,
          ),
        );
      }
      observables.status = status.value.value;

      const validateExit = (outcome: RunExit) => {
        observables.exit.push(outcome);
        for (const t of triggered) recordFault(t);
        const missed = runTripwires.find((t) => !triggered.has(t));
        if (missed)
          return Effect.fail(
            new SimulationError(
              `Run ${index} missed tripwire ${missed.site} (hit ${missed.hit ?? 1})`,
            ),
          );
        if (
          run.expectError &&
          (outcome.outcome !== "error" || outcome.code === 0)
        ) {
          return Effect.fail(
            new PonderFailure(
              `Run ${index} (${app.id}) expected a non-zero app exit, got ${outcome.outcome} with code ${outcome.code}`,
            ),
          );
        }
        if (outcome.shutdownTimedOut !== (run.expectShutdownTimeout ?? false)) {
          return Effect.fail(
            new PonderFailure(
              `Run ${index} (${app.id}) ${outcome.shutdownTimedOut ? "unexpected" : "missing"} shutdown timeout`,
            ),
          );
        }
        return Effect.void;
      };

      // Early exit: extract the error and exit code, then shut down the scope.
      if (exit !== undefined) {
        let code: number;
        if (Exit.isSuccess(exit)) {
          code = exit.value;
        } else {
          const err = Cause.squash(exit.cause);
          yield* Effect.logError({ msg: "uncaughtException", error: err });
          code = getExitCode(err);
        }

        const shutdownTimedOut = yield* closeWithTimeout(code);
        yield* validateExit({
          outcome: "error",
          code,
          shutdownTimedOut,
        });

        if (!run.expectError) {
          return yield* Effect.fail(
            new PonderFailure(
              Exit.isSuccess(exit)
                ? `App exited with code ${exit.value}`
                : `App failed: ${Cause.pretty(exit.cause)}`,
            ),
          );
        }
        return;
      }

      // Planned stop at `stopAt`.
      yield* log(run.stop === "kill" ? "Killed app" : "Stopped app", {
        run: index,
        app: app.id,
      });

      if (run.stop === "kill") {
        // Like a killed process, the app doesn't run statements anymore.
        // Its schema stays locked until the heartbeat times out.
        killed = true;
        simDb.kill();
        yield* Fiber.interrupt(fiber);
        yield* Scope.close(scope, Exit.void);
        simDb.revive();
        yield* validateExit({
          outcome: "killed",
          code: 137,
          shutdownTimedOut: false,
        });
        return;
      }

      const shutdownTimedOut = yield* closeWithTimeout(0);
      yield* validateExit({
        outcome: "stopped",
        code: 0,
        shutdownTimedOut,
      });
    });

  const world = Effect.gen(function* () {
    const miners =
      canonical === undefined
        ? yield* Effect.forkChild(
            Effect.all(chains.map(mine), { concurrency: "unbounded" }),
          )
        : undefined;
    for (let i = 0; i < plan.runs.length; i++) {
      yield* runPlannedApp(i);
    }
    if (miners !== undefined) yield* Fiber.interrupt(miners);
  });

  const services = Layer.mergeAll(
    Logger.layer([createLogger({ level: logLevel }), prettyLogger, observer]),
    Layer.succeed(
      References.MinimumLogLevel,
      logLevel === "debug" ? "Debug" : logLevel === "trace" ? "Trace" : "Info",
    ),
    Layer.succeed(Clock.Clock, clock),
    Layer.succeed(Scheduler.Scheduler, scheduler),
    Layer.succeed(
      Random.Random,
      new Rng(plan.scheduler.seed, "ponder").toRandom(),
    ),
    Layer.succeed(ExternalIo, { run: (effect) => scheduler.io(effect) }),
  );

  // The step loop: run every fiber that can run, then move the clock to the
  // next sleep, until the world exits.
  let exit: Exit.Exit<void, unknown> | undefined;
  let error: Error | undefined;
  setIndexingFaultListener(recordFault);
  try {
    const fiber = Effect.runFork(Effect.provide(world, services), {
      scheduler,
    });
    fiber.addObserver((e) => {
      exit = e;
    });

    while (exit === undefined) {
      await scheduler.runUntilIdle();
      const next = clock.nextWakeup();
      if (next !== undefined) clock.advanceTo(next);
      // Note: I/O that waits on a lock finishes later.
      else if (exit === undefined && scheduler.inFlight() === 0) {
        error = new SimulationError(
          "Deadlock: no fiber can run and no sleep is pending",
        );
        break;
      }
    }
  } finally {
    setIndexingFaultListener(undefined);
  }

  if (exit !== undefined && Exit.isFailure(exit)) {
    const cause = Cause.squash(exit.cause);
    error = cause instanceof Error ? cause : new Error(String(cause));
  }

  const missedFault = plan.faults.find(
    (f) => triggeredFaults.has(stableStringify(f)) === false,
  );
  if (error === undefined && missedFault !== undefined) {
    error = new SimulationError(
      `Simulation missed fault: ${stableStringify(missedFault)}`,
    );
  }

  // Note: A rerun of the seed may not repeat the run, including a failure of
  // Ponder.
  const lockWaits = scheduler.lockWaits() + gate.lockWaits();
  if (error === undefined && lockWaits > 0) {
    error = new SimulationError(
      `Nondeterministic: ${lockWaits} I/O waited on wall-clock time instead of the seeded order`,
    );
  }

  // Note: An unreachable database has no tables to collect.
  if (!plan.faults.some((f) => f.kind === "db" && f.error === "unreachable")) {
    observables.tables = await collectTables(
      databaseUrl,
      plan.runs.map((run) => run.schema ?? plan.apps[run.app]!.id),
    );
  }

  return {
    error,
    virtualMs: clock.currentTimeMillisUnsafe() - plan.startTime,
    wallMs: performance.now() - wallStart,
    steps: scheduler.steps(),
    runs: runResults,
    chains: chains.map((c) => ({
      name: c.plan.name,
      head: c.head.number,
      reorgs: c.reorgCount,
    })),
    canonical: Object.fromEntries(
      chains.map((c) => [c.plan.name, c.canonical]),
    ),
    rpc: [...providers.values()].flat().map((rpc) => ({
      hostname: rpc.hostname,
      stats: rpc.stats,
    })),
    db: simDb.stats,
    lockWaits,
    observables,
  };
};

const sleepUntil = (at: number) =>
  Effect.flatMap(Clock.currentTimeMillis, (now) =>
    at > now ? Effect.sleep(at - now) : Effect.void,
  );
