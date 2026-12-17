import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import type { LogLevel } from "../../packages/core/src/internal/logger.js";
import type { SimBlock } from "./chain.js";
import {
  diffObservables,
  getInvariantObservables,
  OBSERVABLES,
  type Observables,
  settles,
  stableStringify,
} from "./observables.js";
import {
  ELEMENTS,
  type Element,
  fuzzPlan,
  getFuzzableElements,
  makeCleanPlan,
  makePlan,
  type Plan,
} from "./plan.js";
import { Rng } from "./random.js";
import { runWorld, type WorldResult } from "./world.js";

/**
 * Usage:
 *   bun run test                          a random plan from SEED
 *   bun run test <plan files or dirs>     compare with snapshots/<name>.json
 *     --update                            record the snapshots instead
 *     --fuzz [--elements a,b]             regenerate elements from SEED
 *   --log-level <level> --print-plan --print-errors
 */
const args = process.argv.slice(2);
const option = (name: string) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};
const update = args.includes("--update");
const fuzz = args.includes("--fuzz");
const elements = option("--elements")?.split(",") as Element[] | undefined;
const seed = process.env.SEED ?? crypto.randomUUID().slice(0, 8);
const VALUE_OPTIONS = new Set(["--elements", "--log-level"]);
const files = args
  .filter(
    (arg, i) =>
      arg.startsWith("--") === false &&
      VALUE_OPTIONS.has(args[i - 1] ?? "") === false,
  )
  .flatMap((arg) =>
    fs.statSync(arg).isDirectory()
      ? fs
          .readdirSync(arg)
          .filter((f) => f.endsWith(".json"))
          .sort()
          .map((f) => path.join(arg, f))
      : [arg],
  );

const logLevel = (option("--log-level") ??
  (files.length > 0 ? "silent" : "warn")) as LogLevel;

const ROOT = path.join(import.meta.dirname, "..");
const SERVER_URL = (
  process.env.DATABASE_URL ?? "postgresql://postgres@localhost:5432"
).replace(/\/$/, "");

/** Run `plan` in a new database, kept if the simulation fails. */
const simulate = async (
  plan: Plan,
  name: string,
  canonical?: { [chainName: string]: SimBlock[] },
) => {
  const tag = name
    .replace(/[^a-z0-9]/gi, "_")
    .toLowerCase()
    .slice(0, 48);
  const database = `sim_${tag}`;
  const appsDir = path.join(ROOT, ".apps", tag);
  fs.mkdirSync(appsDir, { recursive: true });
  const admin = new pg.Client({ connectionString: `${SERVER_URL}/postgres` });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${database}"`);
    const result = await runWorld({
      plan,
      databaseUrl: `${SERVER_URL}/${database}`,
      appsDir,
      logLevel,
      canonical,
    });
    if (result.error === undefined) {
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    }
    if (args.includes("--print-errors") && canonical === undefined) {
      for (const { run, pretty } of result.observables.errors) {
        console.log(`[run ${run}]\n${pretty.join("\n")}\n`);
      }
    }
    const summary = `${result.wallMs.toFixed(0)}ms, ${(result.virtualMs / 1_000).toFixed(1)}s virtual, steps=${result.steps}`;
    return { ...result, database, summary };
  } finally {
    await admin.end();
  }
};

/**
 * Verify that the last run's user tables match a clean, zero-reorg, zero-fault
 * backfill over the surviving canonical blocks. Returns diff strings (empty if
 * equal, or `undefined` when an unsettled run hasn't reported `/status` yet).
 */
const verifyCanonicalTables = async (
  plan: Plan,
  result: WorldResult,
  name: string,
): Promise<string[] | undefined> => {
  const last = plan.runs[plan.runs.length - 1]!;
  const app = plan.apps[last.app]!;
  const schema = last.schema ?? app.id;
  const isSettled = settles(plan);

  let canonical = result.canonical;
  if (isSettled === false) {
    const statusMap = result.observables.status.status;
    if (typeof statusMap !== "object" || statusMap === null) return undefined;
    const sliced: { [chainName: string]: SimBlock[] } = {};
    for (const chain of plan.chains) {
      const blocks = result.canonical[chain.name]!;
      if (app.chains.includes(chain.name) === false) {
        sliced[chain.name] = blocks;
        continue;
      }
      const entry = (
        statusMap as Record<string, { block?: { number?: number } }>
      )[chain.name];
      const blockNumber = entry?.block?.number;
      if (typeof blockNumber !== "number") return undefined;
      sliced[chain.name] = blocks.slice(0, blockNumber + 1);
    }
    canonical = sliced;
  }

  const blockCounts = Object.fromEntries(
    Object.entries(canonical).map(([chainName, blocks]) => [
      chainName,
      blocks.length,
    ]),
  );
  const cleanPlan = makeCleanPlan(plan, blockCounts);
  const clean = await simulate(cleanPlan, `${name}_clean`, canonical);
  if (clean.error !== undefined) {
    return [
      `clean backfill reference failed: ${clean.error.name}: ${clean.error.message}`,
    ];
  }

  const pickSchema = (obs: Observables): Observables => ({
    ...obs,
    tables: { [schema]: obs.tables[schema] ?? {} },
  });
  const diffs = diffObservables(
    pickSchema(clean.observables),
    pickSchema(result.observables),
    ["tables"],
  );
  if (isSettled) {
    const expectedStatus = stableStringify(clean.observables.status.status);
    const actualStatus = stableStringify(result.observables.status.status);
    if (expectedStatus !== actualStatus) {
      diffs.push(`status.status: ${expectedStatus} -> ${actualStatus}`);
    }
  }
  return diffs;
};

/** Check one plan file against its snapshot. Returns whether it passed. */
const checkFile = async (file: string): Promise<boolean> => {
  const name = path.basename(file, ".json");
  const snapshotFile = path.join(ROOT, "snapshots", `${name}.json`);
  const golden = makePlan(name, JSON.parse(fs.readFileSync(file, "utf8")));

  let plan = golden;
  let checked = OBSERVABLES;
  let label = name;
  if (fuzz) {
    const fuzzable = getFuzzableElements(golden);
    const changed =
      elements ??
      new Rng(seed, `elements:${name}`)
        .subset(fuzzable, 1)
        .sort((a, b) => ELEMENTS.indexOf(a) - ELEMENTS.indexOf(b));
    const unfuzzable = changed.filter((e) => fuzzable.includes(e) === false);
    if (unfuzzable.length > 0) {
      console.error(`FAIL ${name}: can't fuzz ${unfuzzable.join(", ")}`);
      return false;
    }
    plan = fuzzPlan(golden, seed, changed);
    checked = getInvariantObservables(golden, changed);
    label = `${name} SEED=${seed} --elements ${changed.join(",")}`;
  }
  if (args.includes("--print-plan")) {
    console.log(JSON.stringify(plan, null, 2));
  }

  const result = await simulate(plan, fuzz ? `${name}_${seed}` : name);
  if (result.error !== undefined) {
    console.error(
      `FAIL ${label}: ${result.error.name}: ${result.error.message}`,
    );
    console.error(`  database "${result.database}" kept`);
    return false;
  }

  if (update) {
    const expectsFailure = plan.runs.some(
      (r) => r.expectError === true || r.expectShutdownTimeout === true,
    );
    if (expectsFailure === false && settles(plan)) {
      const oracleDiffs = await verifyCanonicalTables(plan, result, name);
      if (oracleDiffs !== undefined && oracleDiffs.length > 0) {
        console.error(`FAIL ${label} [canonical-backfill oracle]`);
        for (const diff of oracleDiffs) console.error(diff);
        return false;
      }
    }
    fs.mkdirSync(path.dirname(snapshotFile), { recursive: true });
    fs.writeFileSync(
      snapshotFile,
      `${stableStringify(result.observables, true)}\n`,
    );
    console.log(`UPDATED ${label} (${result.summary})`);
    return true;
  }
  if (fs.existsSync(snapshotFile) === false) {
    console.error(`FAIL ${label}: no snapshot, run with --update`);
    return false;
  }
  const expected = JSON.parse(
    fs.readFileSync(snapshotFile, "utf8"),
  ) as Observables;
  const diffs = diffObservables(expected, result.observables, checked);
  if (diffs.length > 0) {
    console.error(`FAIL ${label} [${checked.join(", ")}]`);
    for (const diff of diffs) console.error(diff);
    return false;
  }
  console.log(`PASS ${label} [${checked.join(", ")}] (${result.summary})`);
  return true;
};

if (update && fuzz) {
  console.error("--update records the golden plans, so it can't --fuzz");
  process.exit(1);
}

if (files.length > 0) {
  let failures = 0;
  for (const file of files) {
    if ((await checkFile(file)) === false) failures++;
  }
  console.log(`\n${files.length - failures}/${files.length} plans passed`);
  process.exit(failures === 0 ? 0 : 1);
}

// A random plan, verified against a clean backfill of its canonical blocks.
const plan = makePlan(seed);
if (args.includes("--print-plan")) console.log(JSON.stringify(plan, null, 2));
const result = await simulate(plan, seed);
let oracleDiffs: string[] | undefined;
if (result.error === undefined) {
  oracleDiffs = await verifyCanonicalTables(plan, result, seed);
}
const passed =
  result.error === undefined &&
  (oracleDiffs === undefined || oracleDiffs.length === 0);
console.log(
  `${passed ? "PASS" : "FAIL"} SEED=${seed} (${result.summary}, chains=${plan.chains.length}, apps=${plan.apps.length}, runs=${plan.runs.length}${oracleDiffs !== undefined ? ", oracle=checked" : ", oracle=skipped"})`,
);
for (const { hostname, stats } of result.rpc) {
  console.log(`  ${hostname} ${JSON.stringify(stats)}`);
}
console.log(`  database ${JSON.stringify(result.db)}`);
if (result.error !== undefined) {
  console.error(result.error);
  console.error(`  database "${result.database}" kept`);
  process.exit(1);
}
if (oracleDiffs !== undefined && oracleDiffs.length > 0) {
  console.error("FAIL [canonical-backfill oracle]");
  for (const diff of oracleDiffs) console.error(diff);
  process.exit(1);
}
process.exit(0);
