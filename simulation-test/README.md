# Simulation Test

A deterministic simulation of Ponder. A plan decides the chains, the apps, the faults, the runs, and the timing of the RPC providers, the database, and the scheduler, and the same plan reproduces the same run.

Requires Bun and a Postgres server in `DATABASE_URL` (no database name; defaults to `postgresql://postgres@localhost:5432`).

```sh
bun run build # the generated apps import `ponder`
cd simulation-test
bun run test                                    # a random plan, which must not fail unexpectedly
SEED=abc bun run test --log-level debug         # reproduce a seed, with logs
bun run snapshots                               # every plan in plans/ against snapshots/
bun run snapshots --update                      # record the snapshots
bun run test plans/error-indexing-setup.json --print-errors
SEED=abc bun run snapshots --fuzz               # regenerate unrelated elements, compare
SEED=abc bun run test plans/x.json --fuzz --elements runs,database
```

## Plans

`src/plan.ts` defines a plan. Its sections are the plan elements: `chains`, `apps`, `faults`, `runs`, `transport`, `database`, and `scheduler`. A plan file in `plans/` can leave out any field, and `makePlan` generates it from the seed.

`faults` inject errors: indexing functions that throw or break constraints, failing RPC methods or providers, an unreachable or failing database, transient database errors (`count` statements from the `hit`th), and tripwires, which fail, kill, or hang Ponder at named sites (`tripwire(site)` in `packages/core`). Every tripwire must fire.

## Observables

`src/observables.ts` records what a user can observe from a run: `exit` (how each run ended), `errors` (each error log as Ponder prints it, without stack frames), `logs` (lifecycle logs), `tables` (digests of the user tables, with full rows up to 500 rows per table), and `status` (`/health`, `/ready`, `/status`, and the timing-independent gauges of `/metrics` at the end of the last run).

`AFFECTED_BY` maps each observable to the plan elements that can change it. When the last run of a plan doesn't outlast the chains by a minute (`settles`), its `tables` and `status` also depend on timing.

On random plans and `--update` for settled non-error plans, the runner also checks the last run's `tables` against a clean, zero-reorg, zero-fault backfill of the surviving canonical blocks (`makeCleanPlan`), so reorg and crash-recovery bugs cannot slip into random runs or golden snapshots.

## Fuzzing

`--fuzz` regenerates the elements of each plan from `SEED` (a random subset of `transport`, `database`, `scheduler`, and `runs`, or `--elements`), and checks that every observable that none of them affects matches the golden snapshot. Fuzzing keeps the transport of a chain with an RPC fault, the transport of a plan with a transient database fault, the database of a plan with a database fault, and the runs of a plan with any fault.

Each simulation recreates a database `sim_<name>`, dropped on success and kept on failure, and writes its apps to `.apps/<name>/`.
