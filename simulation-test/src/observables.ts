import crypto from "node:crypto";
import path from "node:path";
import pg from "pg";
import type { Element, Plan } from "./plan.js";

/** Everything a user can observe from the runs of a plan. */
export type Observables = {
  /** How each run ended. */
  exit: RunExit[];
  /** Every `error` and `fatal` log, as Ponder prints it. */
  errors: { run: number; pretty: string[] }[];
  /** Logs of lifecycle events, in {@link LOG_MESSAGES}. */
  logs: { run: number; level: string; msg: string; fields: Fields }[];
  /** `schema -> table -> digest` of the user tables. */
  tables: { [schema: string]: { [table: string]: TableDigest } };
  /** The HTTP endpoints at the end of the last run. */
  status: Status;
};

export type RunExit = {
  outcome: "stopped" | "killed" | "error";
  code: number;
  shutdownTimedOut: boolean;
};

type Fields = { [key: string]: string | number | boolean };

export type TableDigest = {
  rowCount: number;
  sha256: string;
  /** Rows of small tables, for readable diffs. */
  rows?: Record<string, unknown>[];
};

export type Status = {
  health?: number;
  ready?: number;
  /** The body of `/status`, or its status code if not 200. */
  status?: unknown;
  /** Gauges of `/metrics` that don't depend on timing. */
  metrics?: { [series: string]: number };
};

export type ObservableKey = keyof Observables;

export const OBSERVABLES: readonly ObservableKey[] = [
  "exit",
  "errors",
  "logs",
  "tables",
  "status",
];

/** The plan elements that can change each observable. */
export const AFFECTED_BY: Record<ObservableKey, readonly Element[]> = {
  exit: ["chains", "apps", "faults", "runs"],
  errors: ["chains", "apps", "faults", "runs"],
  logs: ["chains", "apps", "faults", "runs", "transport"],
  tables: ["chains", "apps", "faults"],
  status: ["chains", "apps", "faults"],
};

const TIMING: readonly Element[] = [
  "runs",
  "transport",
  "database",
  "scheduler",
];

/** Whether the last run outlasts the chains by a minute, so its final state doesn't depend on timing. */
export const settles = (plan: Plan) => {
  const last = plan.runs[plan.runs.length - 1]!;
  const start = plan.runs.length === 1 ? 0 : plan.runs.at(-2)!.stopAt;
  return (
    last.expectError !== true &&
    Math.max(start, plan.mineUntil) + 60_000 <= last.stopAt
  );
};

/** {@link AFFECTED_BY}, where the final state of an unsettled plan depends on timing. */
export const getAffectedBy = (
  plan: Plan,
): Record<ObservableKey, readonly Element[]> =>
  settles(plan)
    ? AFFECTED_BY
    : {
        ...AFFECTED_BY,
        tables: [...AFFECTED_BY.tables, ...TIMING],
        status: [...AFFECTED_BY.status, ...TIMING],
      };

/** The observables of `plan` that no element in `changed` can affect. */
export const getInvariantObservables = (
  plan: Plan,
  changed: readonly Element[],
) => {
  const affectedBy = getAffectedBy(plan);
  return OBSERVABLES.filter((key) =>
    affectedBy[key].every((element) => changed.includes(element) === false),
  );
};

/** Messages of the logs in {@link Observables.logs}. */
export const LOG_MESSAGES = new Set([
  "Configured chain ID does not match JSON-RPC response",
  "Started returning 200 responses",
  "Completed backfill indexing across all chains",
  "Completed indexing across all chains",
  "Detected crash recovery",
  "Schema is locked by a different Ponder app",
  "Received SIGINT",
  "Received SIGTERM",
  "Received SIGQUIT",
  "Started shutdown sequence",
  "Failed to shutdown within 5 seconds",
  "Build failed",
  "Database migration failed",
  "Failed to start HTTP server",
  "Error while processing event",
  "JSON-RPC error",
  "Database error",
  "Sync error",
  "Worker thread failed",
  "Unexpected error",
]);

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

/** Replace what changes between machines and runs; stack frames become `at <user-stack>` or `at <stack>`. */
export const makeNormalize =
  ({
    appsDir,
    port,
    database,
  }: {
    appsDir: string;
    port: number;
    database: string;
  }) =>
  (text: string) =>
    text
      .replaceAll(appsDir, "<app>")
      .replaceAll(REPO_ROOT, "<repo>")
      .replaceAll(database, "<db>")
      .replace(new RegExp(`(:|port=|port )${port}\\b`, "g"), "$1<port>")
      .replace(/^\d{2}:\d{2}:\d{2}\.\d{3} /gm, "")
      .replace(/ \(\d+(?:\.\d+)?(?:ms|s|m|h)\)$/gm, " (<duration>)")
      .replace(/(?:^[ \t]+at .*(?:\n|$))+/gm, (block) => {
        const isUser = block.includes("<app>/");
        const suffix = block.endsWith("\n") ? "\n" : "";
        return `    at ${isUser ? "<user-stack>" : "<stack>"}${suffix}`;
      });

/** Digests of the user tables in `schemas`. */
export const collectTables = async (
  databaseUrl: string,
  schemas: string[],
): Promise<Observables["tables"]> => {
  const result: Observables["tables"] = {};
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    for (const schema of [...new Set(schemas)].sort()) {
      const { rows: tables } = await client.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = $1 AND table_type = 'BASE TABLE' AND table_name NOT LIKE '\\_%'
         ORDER BY table_name`,
        [schema],
      );
      if (tables.length === 0) continue;
      result[schema] = {};
      for (const { table_name } of tables) {
        const { rows } = await client.query<Record<string, unknown>>(
          `SELECT * FROM "${schema}"."${table_name}"`,
        );
        const normalized = rows
          .map((row) => stableStringify(row))
          .sort()
          .map((row) => JSON.parse(row) as Record<string, unknown>);
        result[schema][table_name] = {
          rowCount: normalized.length,
          sha256: crypto
            .createHash("sha256")
            .update(stableStringify(normalized))
            .digest("hex"),
          ...(normalized.length <= 500 ? { rows: normalized } : {}),
        };
      }
    }
    return result;
  } finally {
    await client.end();
  }
};

const METRICS = [
  "ponder_indexing_has_error",
  "ponder_sync_is_realtime",
  "ponder_sync_is_complete",
];

/** The series of {@link METRICS} in the Prometheus text of `/metrics`. */
export const parseMetrics = (text: string) =>
  Object.fromEntries(
    text
      .split("\n")
      .filter((line) => METRICS.some((name) => line.startsWith(name)))
      .map((line) => {
        const i = line.lastIndexOf(" ");
        return [line.slice(0, i), Number(line.slice(i + 1))];
      }),
  );

/** JSON with sorted keys, bigints as strings, and buffers as hex. */
export const stableStringify = (value: unknown, pretty = false): string =>
  JSON.stringify(
    sortKeys(value),
    (_, v) => (typeof v === "bigint" ? v.toString() : v),
    pretty ? 2 : undefined,
  );

const sortKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `0x${value.toString("hex")}`;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
};

/** The paths and values of each observable in `keys` that differ. */
export const diffObservables = (
  expected: Observables,
  actual: Observables,
  keys: readonly ObservableKey[],
): string[] =>
  keys.flatMap((key) => {
    const a = flatten(
      JSON.parse(stableStringify(expected[key]) ?? "null"),
      key,
    );
    const b = flatten(JSON.parse(stableStringify(actual[key]) ?? "null"), key);
    const paths = [...new Set([...a.keys(), ...b.keys()])].filter(
      (path) => a.get(path) !== b.get(path),
    );
    return paths.length === 0
      ? []
      : [
          ...paths
            .slice(0, 10)
            .map((path) => `${path}: ${a.get(path)} -> ${b.get(path)}`),
          ...(paths.length > 10 ? [`... ${paths.length - 10} more`] : []),
        ].join("\n");
  });

/** The JSON of each leaf of `value`, by its path. */
const flatten = (
  value: unknown,
  path: string,
  leaves = new Map<string, string>(),
) => {
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      flatten(child, `${path}.${key}`, leaves);
    }
  } else {
    leaves.set(path, JSON.stringify(value));
  }
  return leaves;
};
