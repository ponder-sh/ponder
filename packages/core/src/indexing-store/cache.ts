import {
  getTableColumns,
  getTableName,
  isTable,
  or,
  sql,
  type Table,
} from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import { Effect, Result } from "effect";
import type { DbClient } from "../database/db.js";
import { isTransactionAborted, toDbError } from "../database/transport.js";
import { getPrimaryKeyColumns } from "../drizzle/index.js";
import { getColumnCasing } from "../drizzle/kit/index.js";
import { getPartitionName } from "../drizzle/onchain.js";
import { toErrorMeta } from "../indexing/index.js";
import {
  addErrorMeta,
  type DbError,
  DbTransientError,
  DelayedInsertError,
} from "../internal/errors.js";
import { Metrics } from "../internal/metrics.js";
import { Options } from "../internal/options.js";
import type {
  CrashRecoveryCheckpoint,
  Event,
  SchemaBuild,
} from "../internal/types.js";
import { decodeCheckpoint } from "../utils/checkpoint.js";
import { dedupe } from "../utils/dedupe.js";
import { prettyPrint } from "../utils/print.js";
import { startClockEffect } from "../utils/timer.js";
import {
  getProfilePatternKey,
  recordProfilePattern,
  recoverProfilePattern,
} from "./profile.js";
import {
  getCacheKey,
  getPrimaryKeyCache,
  getWhereCondition,
  normalizeRow,
} from "./utils.js";

export type IndexingCache = {
  /**
   * Returns the entry for `table` with `key`.
   *
   * @dev Returns the entry when it is cached, and an Effect that reads it from
   * the database otherwise, so that cache hits don't run a fiber.
   */
  get: (params: {
    table: Table;
    key: object;
  }) => Row | null | Effect.Effect<Row | null, DbError>;
  /**
   * Sets the entry for `table` with `key` to `row`.
   */
  set: (params: {
    table: Table;
    key: object;
    row: Row;
    isUpdate: boolean;
  }) => Row;
  /**
   * Deletes the entry for `table` with `key`.
   */
  delete: (params: {
    table: Table;
    key: object;
  }) => Effect.Effect<boolean, DbError>;
  /**
   * Writes all temporary data to the database.
   *
   * @param params.tableNames - If provided, only flush the tables in the set.
   */
  flush: (params?: {
    tableNames?: Set<string>;
  }) => Effect.Effect<void, DbError | DelayedInsertError>;
  /**
   * Predict and load rows that will be accessed in the next event batch.
   */
  prefetch: (params: { events: Event[] }) => Effect.Effect<void, DbError>;
  /**
   * Marks the cache as incomplete.
   */
  invalidate: () => void;
  /**
   * Deletes all entries from the cache.
   */
  clear: () => void;
  event: Event | undefined;
  /** Client for reads and writes, such as the transaction of the current batch. */
  client: DbClient;
};

const SAMPLING_RATE = 10;
const PREDICTION_THRESHOLD = 0.25;
const LOW_BATCH_THRESHOLD = 20;

/**
 * Database row.
 *
 * @example
 * {
 *   "owner": "0x123",
 *   "spender": "0x456",
 *   "amount": 100n,
 * }
 */
export type Row = { [key: string]: unknown };
/**
 * Serialized primary key values for uniquely identifying a database row.
 *
 * @example
 * "0x123_0x456"
 */
type CacheKey = string;
/**
 * Event name.
 *
 * @example
 * "Erc20:Transfer"
 *
 * @example
 * "Erc20.mint()"
 */
type EventName = string;
/**
 * Recorded database access pattern.
 *
 * @example
 * {
 *   "owner": ["args", "from"],
 *   "spender": ["log", "address"],
 * }
 */
export type ProfilePattern = {
  [key: string]:
    | {
        type: "derived";
        value: string[];
        fn?: (value: unknown) => unknown;
      }
    | {
        type: "delimiter";
        values: { value: string[]; fn?: (value: unknown) => unknown }[];
        delimiter: string;
      };
};

/**
 * Serialized for uniquely identifying a {@link ProfilePattern}.
 *
 * @example
 * "{
 *   "owner": ["args", "from"],
 *   "spender": ["log", "address"],
 * }"
 */
type ProfileKey = string;
/**
 * Cache of database rows.
 */
type Cache = Map<
  Table,
  {
    cache: Map<CacheKey, Row | null>;
    /** Cached keys that were prefetched. */
    prefetched: Set<CacheKey>;
    /** Cached keys that were not prefetched but were accessed anyway. */
    spillover: Set<CacheKey>;
    /** `true` if the cache completely mirrors the database. */
    isCacheComplete: boolean;
    /**
     * Estimated size of the cache in bytes.
     *
     * Note: this stops getting updated once `isCacheComplete = false`.
     */
    bytes: number;
    /** Number of times `get` missed the cached and read from the database. */
    diskReads: number;
  }
>;
/**
 * Buffer of database rows that will be flushed to the database.
 */
type Buffer = Map<Table, Map<CacheKey, BufferEntry>>;
type BufferEntry = {
  row: Row;
  metadata: { event: Event | undefined };
};
/**
 * Metadata about database access patterns for each event.
 */
type Profile = Map<
  EventName,
  Map<Table, Map<ProfileKey, { pattern: ProfilePattern; count: number }>>
>;

const getBytes = (value: unknown) => {
  let size = 0;

  if (typeof value === "number") {
    size += 8;
  } else if (typeof value === "string") {
    size += 2 * value.length;
  } else if (typeof value === "boolean") {
    size += 4;
  } else if (typeof value === "bigint") {
    size += 48;
  } else if (value === null || value === undefined) {
    size += 8;
  } else if (Array.isArray(value)) {
    size += 24; // NodeJs object overhead (3 * 8 bytes)

    for (const e of value) {
      // value + 8 bytes for the key
      size += getBytes(e) + 8;
    }
  } else {
    size += 24; // NodeJs object overhead (3 * 8 bytes)
    for (const col of Object.values(value)) {
      // value + 8 bytes for the key
      size += getBytes(col) + 8;
    }
  }

  return size;
};

const ESCAPE_REGEX = /([\\\b\f\n\r\t\v])/g;

export const getCopyText = (table: Table, rows: Row[]) => {
  let result = "";
  const columns = Object.entries(getTableColumns(table));
  for (let i = 0; i < rows.length; i++) {
    const isLastRow = i === rows.length - 1;
    const row = rows[i]!;
    for (let j = 0; j < columns.length; j++) {
      const isLastColumn = j === columns.length - 1;
      const [columnName, column] = columns[j]!;
      let value = row[columnName];
      if (isLastColumn) {
        if (value === null || value === undefined) {
          result += "\\N";
        } else {
          if (column.mapToDriverValue !== undefined) {
            value = column.mapToDriverValue(value);
            if (value === null || value === undefined) {
              result += "\\N";
            } else if (Buffer.isBuffer(value)) {
              result += `\\\\x${value.toString("hex")}`;
            } else {
              result += String(value).replace(ESCAPE_REGEX, "\\$1");
            }
          }
        }
      } else {
        if (value === null || value === undefined) {
          result += "\\N\t";
        } else {
          if (column.mapToDriverValue !== undefined) {
            value = column.mapToDriverValue(value);
          }
          if (value === null || value === undefined) {
            result += "\\N\t";
          } else if (Buffer.isBuffer(value)) {
            result += `\\\\x${value.toString("hex")}\t`;
          } else {
            result += `${String(value).replace(ESCAPE_REGEX, "\\$1")}\t`;
          }
        }
      }
    }
    if (isLastRow === false) {
      result += "\n";
    }
  }

  return result;
};

/** Returns the quoted name of the table (or partition) to copy rows into. */
const getCopyTarget = (
  table: Table,
  chainId: number | undefined,
  includeSchema = true,
) => {
  const name =
    chainId === undefined
      ? getTableName(table)
      : getPartitionName(table, chainId);
  return includeSchema
    ? `"${getTableConfig(table).schema ?? "public"}"."${name}"`
    : `"${name}"`;
};

/**
 * Run `callback` with `values`. On failure, bisect `values` to find the first
 * value that fails.
 */
export const recoverBatchError = <T, E, R>(
  values: T[],
  callback: (values: T[]) => Effect.Effect<unknown, E, R>,
): Effect.Effect<
  { status: "success" } | { status: "error"; error: E; value: T },
  never,
  R
> =>
  Effect.gen(function* () {
    const result = yield* Effect.result(callback(values));
    if (Result.isSuccess(result)) return { status: "success" } as const;

    if (values.length === 1) {
      return {
        status: "error",
        error: result.failure,
        value: values[0]!,
      } as const;
    }
    const left = values.slice(0, Math.floor(values.length / 2));
    const right = values.slice(Math.floor(values.length / 2));
    const resultLeft = yield* recoverBatchError(left, callback);
    if (resultLeft.status === "error") {
      return resultLeft;
    }
    return yield* recoverBatchError(right, callback);
  });

export const createIndexingCache = ({
  schemaBuild: { schema },
  crashRecoveryCheckpoint,
  eventCount,
  chainId,
}: {
  schemaBuild: Pick<SchemaBuild, "schema">;
  crashRecoveryCheckpoint: CrashRecoveryCheckpoint;
  eventCount: { [eventName: string]: number };
  chainId?: number;
}): Effect.Effect<IndexingCache, never, Options | Metrics> =>
  Effect.gen(function* () {
    const options = yield* Options;
    const metrics = yield* Metrics;

    let event: Event | undefined;
    let client: DbClient = undefined!;

    const cache: Cache = new Map();
    const insertBuffer: Buffer = new Map();
    const updateBuffer: Buffer = new Map();
    /** Profiling data about access patterns for each event. */
    const profile: Profile = new Map();

    const tables = Object.values(schema).filter(isTable);
    const primaryKeyCache = getPrimaryKeyCache(tables);

    for (const table of tables) {
      cache.set(table, {
        cache: new Map(),
        prefetched: new Set(),
        spillover: new Set(),
        isCacheComplete: crashRecoveryCheckpoint === undefined,
        bytes: 0,
        diskReads: 0,
      });
      insertBuffer.set(table, new Map());
      updateBuffer.set(table, new Map());
    }

    /**
     * Copy `rows` into the table. Fails when a row can't be serialized, so
     * that the flush recovers from the error and finds the row.
     */
    const copy = (
      table: Table,
      rows: Row[],
      { includeSchema = true, isRecovery = false } = {},
    ) =>
      Effect.try({
        try: () => getCopyText(table, rows),
        catch: toDbError,
      }).pipe(
        Effect.tap(() => Effect.yieldNow),
        Effect.flatMap((text) => {
          const result = client.copy(
            getCopyTarget(table, chainId, includeSchema),
            text,
          );
          // Note: A failed copy is retried, unless the recovery finds the row that failed.
          return isRecovery
            ? result
            : Effect.mapError(
                result,
                (error): DbError =>
                  new DbTransientError({
                    message: error.message,
                    code: "code" in error ? error.code : undefined,
                    where: "where" in error ? error.where : undefined,
                    cause: error.cause,
                    meta: error.meta,
                  }),
              );
        }),
      );

    const indexingCache: IndexingCache = {
      get({ table, key }) {
        if (
          event &&
          eventCount[event.eventCallback.name]! % SAMPLING_RATE === 1
        ) {
          if (profile.has(event.eventCallback.name) === false) {
            profile.set(event.eventCallback.name, new Map());
            for (const table of tables) {
              profile.get(event.eventCallback.name)!.set(table, new Map());
            }
          }

          const pattern = recordProfilePattern(
            event,
            table,
            key,
            Array.from(
              profile.get(event.eventCallback.name)!.get(table)!.values(),
            ).map(({ pattern }) => pattern),
            primaryKeyCache,
          );
          if (pattern) {
            const key = getProfilePatternKey(pattern);
            if (profile.get(event.eventCallback.name)!.get(table)!.has(key)) {
              profile.get(event.eventCallback.name)!.get(table)!.get(key)!
                .count++;
            } else {
              profile
                .get(event.eventCallback.name)!
                .get(table)!
                .set(key, { pattern, count: 1 });
            }
          }
        }

        const ck = getCacheKey(table, key, primaryKeyCache);
        // Note: order is important, it is an invariant that update entries
        // are prioritized over insert entries
        const bufferEntry =
          updateBuffer.get(table)!.get(ck) ?? insertBuffer.get(table)!.get(ck);

        if (bufferEntry) {
          metrics.incrementIndexingCacheRequests(
            getTableName(table),
            cache.get(table)!.isCacheComplete ? "complete" : "hit",
          );
          return bufferEntry.row;
        }

        const entry = cache.get(table)!.cache.get(ck);

        if (entry !== undefined) {
          if (
            cache.get(table)!.prefetched.has(ck) === false &&
            cache.get(table)!.isCacheComplete === false
          ) {
            cache.get(table)!.spillover.add(ck);
          }

          metrics.incrementIndexingCacheRequests(
            getTableName(table),
            cache.get(table)!.isCacheComplete ? "complete" : "hit",
          );
          return entry;
        }

        cache.get(table)!.diskReads++;

        if (cache.get(table)!.isCacheComplete) {
          metrics.incrementIndexingCacheRequests(
            getTableName(table),
            "complete",
          );
          return null;
        }

        cache.get(table)!.spillover.add(ck);

        metrics.incrementIndexingCacheRequests(getTableName(table), "miss");

        return Effect.gen(function* () {
          const endClock = yield* startClockEffect;

          const rows = yield* client.query((db) =>
            db.select().from(table).where(getWhereCondition(table, key)),
          );
          const row: Row | null = rows.length === 0 ? null : rows[0]!;

          // Note: the size is not recorded because it is not possible
          // to miss the cache when in the "full in-memory" mode
          cache.get(table)!.cache.set(ck, row);

          metrics.ponder_indexing_cache_query_duration.observe(
            { table: getTableName(table), method: "find" },
            yield* endClock,
          );
          return row;
        });
      },
      set({ table, key, row: _row, isUpdate }) {
        const row = isUpdate ? _row : normalizeRow(table, _row, false);
        const ck = getCacheKey(table, key, primaryKeyCache);

        if (isUpdate) {
          updateBuffer.get(table)!.set(ck, { row, metadata: { event } });
        } else {
          insertBuffer.get(table)!.set(ck, { row, metadata: { event } });
        }

        return row;
      },
      delete: ({ table, key }) =>
        Effect.gen(function* () {
          const ck = getCacheKey(table, key, primaryKeyCache);

          const inInsertBuffer = insertBuffer.get(table)!.delete(ck);
          const inUpdateBuffer = updateBuffer.get(table)!.delete(ck);

          cache.get(table)!.cache.delete(ck);

          const rows = yield* client.query((db) =>
            db.delete(table).where(getWhereCondition(table, key)).returning(),
          );

          return inInsertBuffer || inUpdateBuffer || rows.length > 0;
        }),
      flush: ({ tableNames } = {}) =>
        Effect.gen(function* () {
          const context = {
            logAnnotations: { action: "flush_database_rows" },
          };
          const flushEndClock = yield* startClockEffect;

          const isFlushed = (table: Table) =>
            tableNames === undefined || tableNames.has(getTableName(table));

          const flushTable = (table: Table) =>
            Effect.gen(function* () {
              const shouldRecordBytes = cache.get(table)!.isCacheComplete;
              if (isFlushed(table) === false) return;

              const tableCache = cache.get(table)!;

              const target =
                chainId === undefined
                  ? getTableName(table)
                  : getPartitionName(table, chainId);

              const insertValues = Array.from(
                insertBuffer.get(table)!.values(),
              );
              const updateValues = Array.from(
                updateBuffer.get(table)!.values(),
              );

              if (insertValues.length > 0) {
                const endClock = yield* startClockEffect;

                if (insertValues.length > LOW_BATCH_THRESHOLD) {
                  yield* copy(
                    table,
                    insertValues.map(({ row }) => row),
                  );
                } else {
                  yield* client.query(
                    (db) =>
                      db
                        .insert(table)
                        .values(insertValues.map(({ row }) => row)),
                    context,
                  );
                }

                metrics.ponder_indexing_cache_query_duration.observe(
                  { table: getTableName(table), method: "flush" },
                  yield* endClock,
                );

                let bytes = 0;
                for (const [key, entry] of insertBuffer.get(table)!) {
                  if (
                    shouldRecordBytes &&
                    tableCache.cache.has(key) === false
                  ) {
                    bytes += getBytes(entry.row) + getBytes(key);
                  }
                  tableCache.cache.set(key, entry.row);
                }
                tableCache.bytes += bytes;
                insertBuffer.get(table)!.clear();

                yield* Effect.yieldNow;
              }

              if (updateValues.length > 0) {
                const primaryKeys = getPrimaryKeyColumns(table);

                const endClock = yield* startClockEffect;

                if (updateValues.length > LOW_BATCH_THRESHOLD) {
                  // Steps for flushing "update" entries:
                  // 1. Create temp table
                  // 2. Copy into temp table
                  // 3. Update target table with data from temp

                  const createTempTableQuery = `
              CREATE TEMP TABLE IF NOT EXISTS "${target}"
              AS SELECT * FROM "${getTableConfig(table).schema ?? "public"}"."${target}"
              WITH NO DATA;`;

                  const updateQuery = `
              UPDATE "${getTableConfig(table).schema ?? "public"}"."${target}" as target
              SET ${Object.values(getTableColumns(table))
                .map(
                  (column) =>
                    `"${getColumnCasing(
                      column,
                      "snake_case",
                    )}" = source."${getColumnCasing(column, "snake_case")}"`,
                )
                .join(",\n")}
              FROM "${target}" source
              WHERE ${primaryKeys
                .map(({ sql }) => `target."${sql}" = source."${sql}"`)
                .join(" AND ")};`;

                  yield* client.query(
                    (db) => db.execute(createTempTableQuery),
                    context,
                  );

                  yield* copy(
                    table,
                    updateValues.map(({ row }) => row),
                    { includeSchema: false },
                  );
                  yield* client.query((db) => db.execute(updateQuery), context);
                  yield* client.query(
                    (db) => db.execute(`TRUNCATE TABLE "${target}"`),
                    context,
                  );
                } else {
                  yield* client.query(
                    (db) =>
                      db
                        .insert(table)
                        .values(updateValues.map(({ row }) => row))
                        .onConflictDoUpdate({
                          // @ts-expect-error
                          target: primaryKeys.map(({ js }) => table[js]!),
                          set: Object.fromEntries(
                            Object.entries(getTableColumns(table)).map(
                              ([columnName, column]) => [
                                columnName,
                                sql.raw(
                                  `excluded."${getColumnCasing(column, "snake_case")}"`,
                                ),
                              ],
                            ),
                          ),
                        }),
                    context,
                  );
                }

                metrics.ponder_indexing_cache_query_duration.observe(
                  { table: getTableName(table), method: "flush" },
                  yield* endClock,
                );

                let bytes = 0;
                for (const [key, entry] of updateBuffer.get(table)!) {
                  if (
                    shouldRecordBytes &&
                    tableCache.cache.has(key) === false
                  ) {
                    bytes += getBytes(entry.row) + getBytes(key);
                  }
                  tableCache.cache.set(key, entry.row);
                }
                tableCache.bytes += bytes;
                updateBuffer.get(table)!.clear();

                yield* Effect.yieldNow;
              }

              if (insertValues.length > 0 || updateValues.length > 0) {
                yield* Effect.logDebug({
                  msg: "Wrote database rows",
                  table: target,
                  row_count: insertValues.length + updateValues.length,
                  duration: yield* flushEndClock,
                });
              }
            });

          /**
           * Find the row that failed the flush, after a delayed insert error.
           *
           * Note: The flush takes an optimized fast path, with support for small batch
           * sizes. When it fails, each table is copied again in bisected batches, to
           * find the exact row that caused the error. PGlite always takes the fast path
           * because it doesn't support delayed insert errors.
           */
          const recoverFlushError = (flushError: DbError) =>
            Effect.gen(function* () {
              yield* client.query(
                (db) => db.execute("ROLLBACK to flush"),
                context,
              );

              for (const table of cache.keys()) {
                if (isFlushed(table) === false) continue;

                const target =
                  chainId === undefined
                    ? getTableName(table)
                    : getPartitionName(table, chainId);

                const insertValues = Array.from(
                  insertBuffer.get(table)!.values(),
                );
                const updateValues = Array.from(
                  updateBuffer.get(table)!.values(),
                );

                if (insertValues.length > 0) {
                  const endClock = yield* startClockEffect;

                  yield* client.query(
                    (db) => db.execute("SAVEPOINT flush"),
                    context,
                  );

                  const result = yield* recoverBatchError(
                    insertValues,
                    (values) =>
                      Effect.gen(function* () {
                        yield* client.query(
                          (db) => db.execute("ROLLBACK to flush"),
                          context,
                        );
                        yield* copy(
                          table,
                          values.map(({ row }) => row),
                          { isRecovery: true },
                        );

                        yield* client.query(
                          (db) => db.execute("SAVEPOINT flush"),
                          context,
                        );
                      }),
                  );

                  if (result.status === "error") {
                    return yield* failDelayedInsert({
                      type: "insert",
                      table,
                      row: result.value,
                      cause: result.error,
                      rowCount: insertValues.length,
                      duration: yield* endClock,
                    });
                  }
                }

                if (updateValues.length > 0) {
                  // Steps for flushing "update" entries:
                  // 1. Create temp table
                  // 2. Copy into temp table
                  // 3. Update target table with data from temp

                  const createTempTableQuery = `
              CREATE TEMP TABLE IF NOT EXISTS "${target}"
              AS SELECT * FROM "${getTableConfig(table).schema ?? "public"}"."${target}"
              WITH NO DATA;
            `;

                  const endClock = yield* startClockEffect;

                  yield* client.query(
                    (db) => db.execute(createTempTableQuery),
                    context,
                  );
                  yield* client.query(
                    (db) => db.execute("SAVEPOINT flush"),
                    context,
                  );

                  const result = yield* recoverBatchError(
                    updateValues,
                    (values) =>
                      Effect.gen(function* () {
                        yield* client.query(
                          (db) => db.execute("ROLLBACK to flush"),
                          context,
                        );
                        yield* copy(
                          table,
                          values.map(({ row }) => row),
                          { includeSchema: false, isRecovery: true },
                        );

                        yield* client.query(
                          (db) => db.execute("SAVEPOINT flush"),
                          context,
                        );
                      }),
                  );

                  if (result.status === "error") {
                    return yield* failDelayedInsert({
                      type: "update",
                      table,
                      row: result.value,
                      cause: result.error,
                      rowCount: updateValues.length,
                      duration: yield* endClock,
                    });
                  }

                  yield* client.query(
                    (db) => db.execute(`TRUNCATE TABLE "${target}"`),
                    context,
                  );
                }
              }

              // Note: if we weren't able to find the exact row that caused the error,
              // fail with the original error.
              return yield* Effect.fail(flushError);
            });

          if (client.dialect === "postgres") {
            yield* Effect.gen(function* () {
              yield* client.query(
                (db) => db.execute("SAVEPOINT flush"),
                context,
              );

              // Note: Every table finishes before the flush fails with the first error,
              // so that no statement runs after the rollback.
              const results = yield* Effect.forEach(
                cache.keys(),
                (table) => Effect.result(flushTable(table)),
                { concurrency: "unbounded" },
              );
              const failures = results
                .filter(Result.isFailure)
                .map((result) => result.failure);
              if (failures.length > 0) {
                return yield* Effect.fail(
                  failures.find(
                    (error) => isTransactionAborted(error) === false,
                  ) ?? failures[0]!,
                );
              }

              yield* client.query((db) => db.execute("RELEASE flush"), context);
            }).pipe(Effect.catch(recoverFlushError));
          } else {
            // Note: pglite must run sequentially
            yield* Effect.forEach(cache.keys(), flushTable, { discard: true });
          }
        }),
      prefetch: ({ events }) =>
        Effect.gen(function* () {
          const context = {
            logAnnotations: { action: "prefetch_database_rows" },
          };

          let totalBytes = 0;
          for (const table of tables) {
            totalBytes += cache.get(table)!.bytes;
          }

          // If data from the cache needs to be evicted, start with the
          // table with the least disk reads.

          if (totalBytes > options.indexingCacheMaxBytes) {
            for (const table of tables.sort(
              (a, b) => cache.get(a)!.diskReads - cache.get(b)!.diskReads,
            )) {
              if (cache.get(table)!.isCacheComplete === false) continue;

              totalBytes -= cache.get(table)!.bytes;
              const rowCount = cache.get(table)!.cache.size;

              cache.get(table)!.bytes = 0;
              cache.get(table)!.cache.clear();
              cache.get(table)!.isCacheComplete = false;
              // Note: spillover is not cleared because it is an invariant
              // it is empty

              yield* Effect.logDebug({
                msg: "Evicted cached database rows",
                table: getTableName(table),
                row_count: rowCount,
              });

              if (totalBytes < options.indexingCacheMaxBytes) break;
            }
          }

          if (tables.every((table) => cache.get(table)!.isCacheComplete)) {
            return;
          }

          // Use historical accesses + next event batch to determine which
          // rows are going to be accessed, and preload them into the cache.

          const prediction = new Map<Table, Map<CacheKey, Row>>();

          for (const table of tables) {
            prediction.set(table, new Map());
          }

          for (const event of events) {
            if (profile.has(event.eventCallback.name)) {
              for (const table of tables) {
                if (cache.get(table)!.isCacheComplete) continue;
                for (const [, { count, pattern }] of profile
                  .get(event.eventCallback.name)!
                  .get(table)!) {
                  // Expected value of times the prediction will be used.
                  const ev =
                    (count * SAMPLING_RATE) /
                    eventCount[event.eventCallback.name]!;
                  if (ev > PREDICTION_THRESHOLD) {
                    const row = recoverProfilePattern(pattern, event);
                    const key = getCacheKey(table, row, primaryKeyCache);
                    prediction.get(table)!.set(key, row);
                  }
                }
              }
            }
          }

          for (const [table, tableCache] of cache) {
            if (cache.get(table)!.isCacheComplete) continue;
            for (const key of tableCache.cache.keys()) {
              if (
                tableCache.spillover.has(key) ||
                prediction.get(table)!.has(key)
              ) {
                prediction.get(table)!.delete(key);
              } else {
                tableCache.cache.delete(key);
              }
            }
          }

          for (const table of tables) {
            cache.get(table)!.spillover.clear();
            cache.get(table)!.prefetched.clear();
          }

          for (const [table, tablePredictions] of prediction) {
            metrics.incrementIndexingCacheRequests(
              getTableName(table),
              "prefetch",
              tablePredictions.size,
            );
          }

          yield* Effect.forEach(
            Array.from(prediction.entries()).filter(
              ([, tablePredictions]) => tablePredictions.size > 0,
            ),
            ([table, tablePredictions]) =>
              Effect.gen(function* () {
                for (const [key] of tablePredictions) {
                  cache.get(table)!.prefetched.add(key);
                }

                const conditions = dedupe(
                  Array.from(tablePredictions),
                  ([key]) => key,
                ).map(([, prediction]) => getWhereCondition(table, prediction));

                if (conditions.length === 0) return;
                const endClock = yield* startClockEffect;

                const results = yield* client.query(
                  (db) =>
                    db
                      .select()
                      .from(table)
                      .where(or(...conditions)),
                  context,
                );

                const resultsPerKey = new Map<CacheKey, Row>();
                for (const result of results) {
                  const ck = getCacheKey(table, result, primaryKeyCache);
                  resultsPerKey.set(ck, result);
                }

                const tableCache = cache.get(table)!;
                for (const key of tablePredictions.keys()) {
                  if (resultsPerKey.has(key)) {
                    tableCache.cache.set(key, resultsPerKey.get(key)!);
                  } else {
                    tableCache.cache.set(key, null);
                  }
                }

                yield* Effect.logDebug({
                  msg: "Pre-queried database rows",
                  table: getTableName(table),
                  row_count: results.length,
                  duration: yield* endClock,
                });

                metrics.ponder_indexing_cache_query_duration.observe(
                  { table: getTableName(table), method: "load" },
                  yield* endClock,
                );
              }),
            { concurrency: "unbounded", discard: true },
          );
        }),
      invalidate() {
        for (const tableCache of cache.values()) {
          tableCache.isCacheComplete = false;
        }
      },
      clear() {
        for (const tableCache of cache.values()) {
          tableCache.cache.clear();
          tableCache.spillover.clear();
        }

        for (const tableBuffer of insertBuffer.values()) {
          tableBuffer.clear();
        }

        for (const tableBuffer of updateBuffer.values()) {
          tableBuffer.clear();
        }
      },
      get event() {
        return event;
      },
      set event(_event: Event | undefined) {
        event = _event;
      },
      get client() {
        return client;
      },
      set client(_client: DbClient) {
        client = _client;
      },
    };

    return indexingCache;
  });

/**
 * Log and fail with a {@link DelayedInsertError} for the row that failed to flush.
 */
const failDelayedInsert = ({
  type,
  table,
  row,
  cause,
  rowCount,
  duration,
}: {
  type: "insert" | "update";
  table: Table;
  row: BufferEntry;
  cause: DbError;
  rowCount: number;
  duration: number;
}) =>
  Effect.gen(function* () {
    const eventContext = row.metadata.event
      ? {
          event: row.metadata.event.eventCallback.name,
          chain: row.metadata.event.chain.name,
          chainId: row.metadata.event.chain.id,
          blockNumber: Number(
            decodeCheckpoint(row.metadata.event.checkpoint).blockNumber,
          ),
        }
      : undefined;

    const error = new DelayedInsertError({
      message: `Failed to ${type} row in table "${getTableName(table)}"`,
      cause,
      eventContext,
      meta: [],
    });

    addErrorMeta(
      error,
      `db.${type} arguments:\n${prettyPrint(row.row, { truncate: false })}`,
    );

    if (row.metadata.event) {
      addErrorMeta(error, toErrorMeta(row.metadata.event));
    }

    yield* Effect.logWarning({
      msg: "Failed to write cached database rows",
      ...(row.metadata.event
        ? { event: row.metadata.event.eventCallback.name }
        : {}),
      type,
      table: getTableName(table),
      row_count: rowCount,
      duration,
      error,
    });

    return yield* Effect.fail(error);
  });
