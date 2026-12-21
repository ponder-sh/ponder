import crypto from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  lt,
  lte,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import {
  type PgColumn,
  type PgSelectBase,
  unionAll,
} from "drizzle-orm/pg-core";
import { Effect } from "effect";
import { type Address, hexToNumber, isHex } from "viem";
import type { DbClient } from "../database/db.js";
import { extractBlockNumberParam } from "../indexing/client.js";
import type { DbError } from "../internal/errors.js";
import { Metrics } from "../internal/metrics.js";
import { Options } from "../internal/options.js";
import type {
  BlockFilter,
  Factory,
  FactoryFragmentId,
  Filter,
  Fragment,
  FragmentId,
  InternalBlock,
  InternalLog,
  InternalTrace,
  InternalTransaction,
  InternalTransactionReceipt,
  LightBlock,
  LogFilter,
  RequiredInternalBlockColumns,
  RequiredInternalTraceColumns,
  RequiredInternalTransactionColumns,
  RequiredInternalTransactionReceiptColumns,
  SyncBlock,
  SyncBlockHeader,
  SyncLog,
  SyncTrace,
  SyncTransaction,
  SyncTransactionReceipt,
  TraceFilter,
  TransactionFilter,
  TransferFilter,
} from "../internal/types.js";
import type { RequestParameters } from "../rpc/index.js";
import {
  getFilterFactories,
  isAddressFactory,
  unionFilterIncludeBlock,
  unionFilterIncludeTrace,
  unionFilterIncludeTransaction,
  unionFilterIncludeTransactionReceipt,
} from "../runtime/filter.js";
import {
  encodeFragment,
  getFactoryFragmentIds,
  getFactoryFragments,
  getFragments,
} from "../runtime/fragments.js";
import type {
  IntervalWithFactory,
  IntervalWithFilter,
} from "../runtime/index.js";
import type { Interval } from "../utils/interval.js";
import { toLowerCase } from "../utils/lowercase.js";
import { orderObject } from "../utils/order.js";
import { startClockEffect } from "../utils/timer.js";
import {
  encodeBlock,
  encodeLog,
  encodeTrace,
  encodeTransaction,
  encodeTransactionReceipt,
} from "./encode.js";
import * as PONDER_SYNC from "./schema.js";

export type SyncStore = {
  insertIntervals(
    args: {
      intervals: IntervalWithFilter[];
      factoryIntervals: IntervalWithFactory[];
      chainId: number;
    },
    context?: { logAnnotations?: Record<string, unknown> },
  ): Effect.Effect<void, DbError>;
  getIntervals(
    args: { filters: Filter[] },
    context?: { logAnnotations?: Record<string, unknown> },
  ): Effect.Effect<
    Map<Filter | Factory, { fragment: Fragment; intervals: Interval[] }[]>,
    DbError
  >;
  insertChildAddresses(
    args: {
      /** Child addresses and block numbers per `factory_log` fragment ID. */
      childAddresses: Map<FactoryFragmentId, Map<Address, number>>;
      chainId: number;
    },
    context?: { logAnnotations?: Record<string, unknown> },
  ): Effect.Effect<void, DbError>;
  getChildAddresses(
    args: { factory: Factory },
    context?: { logAnnotations?: Record<string, unknown> },
  ): Effect.Effect<Map<Address, number>, DbError>;
  getSafeCrashRecoveryBlock(
    args: {
      chainId: number;
      timestamp: number;
    },
    context?: { logAnnotations?: Record<string, unknown> },
  ): Effect.Effect<{ number: bigint; timestamp: bigint } | undefined, DbError>;
  insertLogs(
    args: { logs: SyncLog[]; chainId: number },
    context?: { logAnnotations?: Record<string, unknown> },
  ): Effect.Effect<void, DbError>;
  insertBlocks(
    args: {
      blocks: (SyncBlock | SyncBlockHeader)[];
      chainId: number;
    },
    context?: { logAnnotations?: Record<string, unknown> },
  ): Effect.Effect<void, DbError>;
  insertTransactions(
    args: {
      transactions: SyncTransaction[];
      chainId: number;
    },
    context?: { logAnnotations?: Record<string, unknown> },
  ): Effect.Effect<void, DbError>;
  insertTransactionReceipts(
    args: {
      transactionReceipts: SyncTransactionReceipt[];
      chainId: number;
    },
    context?: { logAnnotations?: Record<string, unknown> },
  ): Effect.Effect<void, DbError>;
  insertTraces(
    args: {
      traces: {
        trace: SyncTrace;
        block: SyncBlock;
        transaction: SyncTransaction;
      }[];
      chainId: number;
    },
    context?: { logAnnotations?: Record<string, unknown> },
  ): Effect.Effect<void, DbError>;
  getEventData(
    args: {
      filters: Filter[];
      fromBlock: number;
      toBlock: number;
      chainId: number;
      limit: number;
    },
    context?: { logAnnotations?: Record<string, unknown> },
  ): Effect.Effect<
    {
      blocks: InternalBlock[];
      logs: InternalLog[];
      transactions: InternalTransaction[];
      transactionReceipts: InternalTransactionReceipt[];
      traces: InternalTrace[];
      cursor: number;
    },
    DbError
  >;
  insertRpcRequestResults(
    args: {
      requests: {
        request: RequestParameters;
        blockNumber: number | undefined;
        result: string;
      }[];
      chainId: number;
    },
    context?: { logAnnotations?: Record<string, unknown> },
  ): Effect.Effect<void, DbError>;
  getRpcRequestResults(
    args: {
      requests: RequestParameters[];
      chainId: number;
    },
    context?: { logAnnotations?: Record<string, unknown> },
  ): Effect.Effect<(string | undefined)[], DbError>;
  pruneRpcRequestResults(
    args: {
      blocks: Pick<LightBlock, "number">[];
      chainId: number;
    },
    context?: { logAnnotations?: Record<string, unknown> },
  ): Effect.Effect<void, DbError>;
  pruneByChain(
    args: { chainId: number },
    context?: { logAnnotations?: Record<string, unknown> },
  ): Effect.Effect<void, DbError>;
};

/**
 * Create a sync store that reads and writes the `ponder_sync` schema with `db`,
 * such as `Db.sync` or a transaction client.
 */
export const createSyncStore = (
  db: DbClient<typeof PONDER_SYNC>,
): Effect.Effect<SyncStore, never, Options | Metrics> =>
  Effect.gen(function* () {
    const options = yield* Options;
    const metrics = yield* Metrics;

    const syncStore: SyncStore = {
      insertIntervals: ({ intervals, factoryIntervals, chainId }, context) =>
        Effect.gen(function* () {
          if (intervals.length === 0 && factoryIntervals.length === 0) return;

          const perFragmentIntervals = new Map<FragmentId, Interval[]>();
          const values: (typeof PONDER_SYNC.intervals.$inferInsert)[] = [];

          // dedupe and merge matching fragments

          for (const { filter, interval } of intervals) {
            for (const fragment of getFragments(filter)) {
              const fragmentId = encodeFragment(fragment.fragment);
              if (perFragmentIntervals.has(fragmentId) === false) {
                perFragmentIntervals.set(fragmentId, []);
              }

              perFragmentIntervals.get(fragmentId)!.push(interval);
            }
          }

          for (const { factory, interval } of factoryIntervals) {
            for (const fragment of getFactoryFragments(factory)) {
              const fragmentId = encodeFragment(fragment);
              if (perFragmentIntervals.has(fragmentId) === false) {
                perFragmentIntervals.set(fragmentId, []);
              }

              perFragmentIntervals.get(fragmentId)!.push(interval);
            }
          }

          // NOTE: In order to force proper range union behavior, `interval[1]` must
          // be rounded up.

          for (const [fragmentId, intervals] of perFragmentIntervals) {
            const numranges = intervals
              .map((interval) => {
                const start = interval[0];
                const end = interval[1] + 1;
                return `numrange(${start}, ${end}, '[]')`;
              })
              .join(", ");

            values.push({
              fragmentId: fragmentId,
              chainId: BigInt(chainId),
              // @ts-expect-error
              blocks: sql.raw(`nummultirange(${numranges})`),
            });
          }

          const batchSize = Math.floor(options.databaseMaxQueryParameters / 3);

          for (let i = 0; i < values.length; i += batchSize) {
            yield* db.query(
              (db) =>
                db
                  .insert(PONDER_SYNC.intervals)
                  .values(values.slice(i, i + batchSize))
                  .onConflictDoUpdate({
                    target: PONDER_SYNC.intervals.fragmentId,
                    set: { blocks: sql`intervals.blocks + excluded.blocks` },
                  }),
              { label: "insert_intervals", ...context },
            );
          }
        }),
      getIntervals: ({ filters }, context) =>
        Effect.gen(function* () {
          const queries: PgSelectBase<
            "unnested",
            {
              mergedBlocks: SQL.Aliased<string>;
              fragment: SQL.Aliased<unknown>;
            },
            "partial"
          >[] = [];
          let index = 0;

          for (const filter of filters) {
            const fragments = getFragments(filter);

            for (const fragment of fragments) {
              queries.push(
                db.drizzle
                  .select({
                    mergedBlocks: sql<string>`range_agg(unnested.blocks)`.as(
                      "merged_blocks",
                    ),
                    fragment: sql.raw(`'${index++}'`).as("fragment"),
                  })
                  .from(
                    db.drizzle
                      .select({
                        blocks: sql.raw("unnest(blocks)").as("blocks"),
                      })
                      .from(PONDER_SYNC.intervals)
                      .where(
                        sql.raw(
                          `fragment_id IN (${fragment.adjacentIds.map((id) => `'${id}'`).join(", ")})`,
                        ),
                      )
                      .as("unnested"),
                  ),
              );
            }

            for (const factory of getFilterFactories(filter)) {
              for (const fragment of getFactoryFragments(factory)) {
                queries.push(
                  db.drizzle
                    .select({
                      mergedBlocks: sql<string>`range_agg(unnested.blocks)`.as(
                        "merged_blocks",
                      ),
                      fragment: sql.raw(`'${index++}'`).as("fragment"),
                    })
                    .from(
                      db.drizzle
                        .select({
                          blocks: sql.raw("unnest(blocks)").as("blocks"),
                        })
                        .from(PONDER_SYNC.intervals)
                        .where(
                          sql.raw(
                            `fragment_id = '${encodeFragment(fragment)}'`,
                          ),
                        )
                        .as("unnested"),
                    ),
                );
              }
            }
          }

          let rows: Awaited<(typeof queries)[number]> = [];

          if (queries.length > 1) {
            // Note: This query has no parameters, but there is a bug with
            // drizzle causing a "maximum call stack size exceeded" error.
            // Related: https://github.com/drizzle-team/drizzle-orm/issues/1740
            const batchSize = 200;

            for (let i = 0; i < queries.length; i += batchSize) {
              const batch = queries.slice(i, i + batchSize);
              const _rows = yield* db.query(
                () => {
                  if (batch.length === 1) return batch[0]!.execute();

                  // @ts-expect-error
                  return unionAll(...batch);
                },
                { label: "select_intervals", ...context },
              );

              if (i === 0) {
                rows = _rows;
              } else {
                rows.push(..._rows);
              }
            }
          } else {
            rows = yield* db.query(() => queries[0]!.execute(), {
              label: "select_intervals",
              ...context,
            });
          }

          const result = new Map<
            Filter | Factory,
            { fragment: Fragment; intervals: Interval[] }[]
          >();

          // NOTE: `interval[1]` must be rounded down in order to offset the previous
          // rounding.

          index = 0;

          for (const filter of filters) {
            const fragments = getFragments(filter);
            result.set(filter, []);

            for (const fragment of fragments) {
              const intervals = rows
                .filter((row) => row.fragment === `${index}`)
                .map((row) =>
                  (row.mergedBlocks
                    ? (JSON.parse(
                        `[${row.mergedBlocks.slice(1, -1)}]`,
                      ) as Interval[])
                    : []
                  ).map(
                    (interval) => [interval[0], interval[1] - 1] as Interval,
                  ),
                )[0]!;

              index += 1;

              result
                .get(filter)!
                .push({ fragment: fragment.fragment, intervals });
            }

            for (const factory of getFilterFactories(filter)) {
              result.set(factory, []);
              for (const fragment of getFactoryFragments(factory)) {
                const intervals = rows
                  .filter((row) => row.fragment === `${index}`)
                  .map((row) =>
                    (row.mergedBlocks
                      ? (JSON.parse(
                          `[${row.mergedBlocks.slice(1, -1)}]`,
                        ) as Interval[])
                      : []
                    ).map(
                      (interval) => [interval[0], interval[1] - 1] as Interval,
                    ),
                  )[0]!;

                index += 1;

                result.get(factory)!.push({ fragment, intervals });
              }
            }
          }

          return result;
        }),
      insertChildAddresses: ({ childAddresses, chainId }, context) =>
        Effect.gen(function* () {
          if (childAddresses.size === 0) return;

          const factories = yield* db.query(
            (db) =>
              db
                .insert(PONDER_SYNC.factories)
                .values(
                  Array.from(childAddresses.keys()).map((fragmentId) => ({
                    fragmentId,
                  })),
                )
                // @ts-expect-error bug with drizzle-orm
                .returning({
                  id: PONDER_SYNC.factories.id,
                  fragmentId: PONDER_SYNC.factories.fragmentId,
                })
                // Note: `DO UPDATE` makes `RETURNING` include rows that already exist.
                .onConflictDoUpdate({
                  target: PONDER_SYNC.factories.fragmentId,
                  set: { fragmentId: sql`excluded.fragment_id` },
                }),
            { label: "insert_factories", ...context },
          );

          const factoryIds = new Map<FactoryFragmentId, number>();
          for (const { id, fragmentId } of factories) {
            factoryIds.set(fragmentId, id);
          }

          const batchSize = Math.floor(options.databaseMaxQueryParameters / 4);

          const values: (typeof PONDER_SYNC.factoryAddresses.$inferInsert)[] =
            [];

          for (const [fragmentId, _childAddresses] of childAddresses) {
            for (const [address, blockNumber] of _childAddresses) {
              values.push({
                factoryId: factoryIds.get(fragmentId)!,
                chainId: BigInt(chainId),
                blockNumber: BigInt(blockNumber),
                address,
              });
            }
          }

          for (let i = 0; i < values.length; i += batchSize) {
            yield* db.query(
              (db) =>
                db
                  .insert(PONDER_SYNC.factoryAddresses)
                  .values(values.slice(i, i + batchSize))
                  // Note: Live and historical sync can insert a child address that is
                  // already stored. Keep one row per parent with the earliest block number.
                  .onConflictDoUpdate({
                    target: [
                      PONDER_SYNC.factoryAddresses.factoryId,
                      PONDER_SYNC.factoryAddresses.address,
                    ],
                    set: { blockNumber: sql`excluded.block_number` },
                    setWhere: sql`excluded.block_number < ${PONDER_SYNC.factoryAddresses.blockNumber}`,
                  }),
              { label: "insert_child_addresses", ...context },
            );
          }
        }),
      getChildAddresses: ({ factory }, context) =>
        Effect.gen(function* () {
          const fragmentIds = getFactoryFragmentIds(factory);

          const rows = yield* db.query(
            (db) =>
              db
                .select({
                  address: PONDER_SYNC.factoryAddresses.address,
                  blockNumber: PONDER_SYNC.factoryAddresses.blockNumber,
                })
                .from(PONDER_SYNC.factoryAddresses)
                .innerJoin(
                  PONDER_SYNC.factories,
                  eq(
                    PONDER_SYNC.factoryAddresses.factoryId,
                    PONDER_SYNC.factories.id,
                  ),
                )
                .where(inArray(PONDER_SYNC.factories.fragmentId, fragmentIds)),
            { label: "select_child_addresses", ...context },
          );

          // Note: A child address can have more than one row, because more than one parent
          // can emit it. The earliest block number is used.

          const result = new Map<Address, number>();
          for (const { address, blockNumber } of rows) {
            if (
              result.has(address) === false ||
              result.get(address)! > Number(blockNumber)
            ) {
              result.set(address, Number(blockNumber));
            }
          }
          return result;
        }),
      getSafeCrashRecoveryBlock: ({ chainId, timestamp }, context) =>
        Effect.gen(function* () {
          const rows = yield* db.query(
            (db) =>
              db
                .select({
                  number: PONDER_SYNC.blocks.number,
                  timestamp: PONDER_SYNC.blocks.timestamp,
                })
                .from(PONDER_SYNC.blocks)
                .where(
                  and(
                    eq(PONDER_SYNC.blocks.chainId, BigInt(chainId)),
                    lt(PONDER_SYNC.blocks.timestamp, BigInt(timestamp)),
                  ),
                )
                .orderBy(desc(PONDER_SYNC.blocks.number))
                .limit(1),
            { label: "select_crash_recovery_block", ...context },
          );

          return rows[0];
        }),
      insertLogs: ({ logs, chainId }, context) =>
        Effect.gen(function* () {
          if (logs.length === 0) return;

          // Calculate `batchSize` based on how many parameters the
          // input will have
          const batchSize = Math.floor(
            options.databaseMaxQueryParameters /
              Object.keys(encodeLog({ log: logs[0]!, chainId })).length,
          );

          // As an optimization, logs that are matched by a factory do
          // not contain a checkpoint, because not corresponding block is
          // fetched (no block.timestamp). However, when a log is matched by
          // both a log filter and a factory, the checkpoint must be included
          // in the db.

          for (let i = 0; i < logs.length; i += batchSize) {
            yield* db.query(
              (db) =>
                db
                  .insert(PONDER_SYNC.logs)
                  .values(
                    logs
                      .slice(i, i + batchSize)
                      .map((log) => encodeLog({ log, chainId })),
                  )
                  .onConflictDoNothing({
                    target: [
                      PONDER_SYNC.logs.chainId,
                      PONDER_SYNC.logs.blockNumber,
                      PONDER_SYNC.logs.logIndex,
                    ],
                  }),
              { label: "insert_logs", ...context },
            );
          }
        }),
      insertBlocks: ({ blocks, chainId }, context) =>
        Effect.gen(function* () {
          if (blocks.length === 0) return;

          // Calculate `batchSize` based on how many parameters the
          // input will have
          const batchSize = Math.floor(
            options.databaseMaxQueryParameters /
              Object.keys(encodeBlock({ block: blocks[0]!, chainId })).length,
          );

          for (let i = 0; i < blocks.length; i += batchSize) {
            yield* db.query(
              (db) =>
                db
                  .insert(PONDER_SYNC.blocks)
                  .values(
                    blocks
                      .slice(i, i + batchSize)
                      .map((block) => encodeBlock({ block, chainId })),
                  )
                  .onConflictDoNothing({
                    target: [
                      PONDER_SYNC.blocks.chainId,
                      PONDER_SYNC.blocks.number,
                    ],
                  }),
              { label: "insert_blocks", ...context },
            );
          }
        }),
      insertTransactions: ({ transactions, chainId }, context) =>
        Effect.gen(function* () {
          if (transactions.length === 0) return;

          // Calculate `batchSize` based on how many parameters the
          // input will have
          const batchSize = Math.floor(
            options.databaseMaxQueryParameters /
              Object.keys(
                encodeTransaction({
                  transaction: transactions[0]!,
                  chainId,
                }),
              ).length,
          );

          for (let i = 0; i < transactions.length; i += batchSize) {
            yield* db.query(
              (db) =>
                db
                  .insert(PONDER_SYNC.transactions)
                  .values(
                    transactions
                      .slice(i, i + batchSize)
                      .map((transaction) =>
                        encodeTransaction({ transaction, chainId }),
                      ),
                  )
                  .onConflictDoNothing({
                    target: [
                      PONDER_SYNC.transactions.chainId,
                      PONDER_SYNC.transactions.blockNumber,
                      PONDER_SYNC.transactions.transactionIndex,
                    ],
                  }),
              { label: "insert_transactions", ...context },
            );
          }
        }),
      insertTransactionReceipts: ({ transactionReceipts, chainId }, context) =>
        Effect.gen(function* () {
          if (transactionReceipts.length === 0) return;

          // Calculate `batchSize` based on how many parameters the
          // input will have
          const batchSize = Math.floor(
            options.databaseMaxQueryParameters /
              Object.keys(
                encodeTransactionReceipt({
                  transactionReceipt: transactionReceipts[0]!,
                  chainId,
                }),
              ).length,
          );

          for (let i = 0; i < transactionReceipts.length; i += batchSize) {
            yield* db.query(
              (db) =>
                db
                  .insert(PONDER_SYNC.transactionReceipts)
                  .values(
                    transactionReceipts
                      .slice(i, i + batchSize)
                      .map((transactionReceipt) =>
                        encodeTransactionReceipt({
                          transactionReceipt,
                          chainId,
                        }),
                      ),
                  )
                  .onConflictDoNothing({
                    target: [
                      PONDER_SYNC.transactionReceipts.chainId,
                      PONDER_SYNC.transactionReceipts.blockNumber,
                      PONDER_SYNC.transactionReceipts.transactionIndex,
                    ],
                  }),
              { label: "insert_transaction_receipts", ...context },
            );
          }
        }),
      insertTraces: ({ traces, chainId }, context) =>
        Effect.gen(function* () {
          if (traces.length === 0) return;

          // Calculate `batchSize` based on how many parameters the
          // input will have
          const batchSize = Math.floor(
            options.databaseMaxQueryParameters /
              Object.keys(
                encodeTrace({
                  trace: traces[0]!.trace,
                  block: traces[0]!.block,
                  transaction: traces[0]!.transaction,
                  chainId,
                }),
              ).length,
          );

          for (let i = 0; i < traces.length; i += batchSize) {
            yield* db.query(
              (db) =>
                db
                  .insert(PONDER_SYNC.traces)
                  .values(
                    traces
                      .slice(i, i + batchSize)
                      .map(({ trace, block, transaction }) =>
                        encodeTrace({ trace, block, transaction, chainId }),
                      ),
                  )
                  .onConflictDoNothing({
                    target: [
                      PONDER_SYNC.traces.chainId,
                      PONDER_SYNC.traces.blockNumber,
                      PONDER_SYNC.traces.transactionIndex,
                      PONDER_SYNC.traces.traceAddress,
                    ],
                  }),
              { label: "insert_traces", ...context },
            );
          }
        }),
      getEventData: (
        { filters, fromBlock, toBlock, chainId, limit },
        context,
      ) =>
        Effect.gen(function* () {
          const activeFilters = filters.filter((filter) =>
            isFilterInBlockRange({ filter, fromBlock, toBlock }),
          );
          const logFilters = activeFilters.filter(
            (f): f is LogFilter => f.type === "log",
          );
          const transactionFilters = activeFilters.filter(
            (f): f is TransactionFilter => f.type === "transaction",
          );
          const traceFilters = activeFilters.filter(
            (f): f is TraceFilter => f.type === "trace",
          );
          const transferFilters = activeFilters.filter(
            (f): f is TransferFilter => f.type === "transfer",
          );

          const logBlockRange = getFilterBlockRange({
            filters: logFilters,
            fromBlock,
            toBlock,
          });
          const traceBlockRange = getFilterBlockRange({
            filters: [...traceFilters, ...transferFilters],
            fromBlock,
            toBlock,
          });

          const shouldQueryBlocks = true;
          const shouldQueryLogs = logFilters.length > 0;
          const shouldQueryTraces =
            traceFilters.length > 0 || transferFilters.length > 0;
          const shouldQueryTransactions =
            transactionFilters.length > 0 ||
            shouldQueryLogs ||
            shouldQueryTraces;
          const shouldQueryTransactionReceipts = activeFilters.some(
            (filter) => filter.hasTransactionReceipt,
          );

          type BlockSelect = {
            [P in RequiredInternalBlockColumns]: (typeof PONDER_SYNC.blocks)[P];
          } & {
            [
              P in Exclude<
                keyof typeof PONDER_SYNC.blocks.$inferSelect,
                RequiredInternalBlockColumns
              >
            ]?: (typeof PONDER_SYNC.blocks)[P];
          };
          type TransactionSelect = {
            [
              P in RequiredInternalTransactionColumns
            ]: (typeof PONDER_SYNC.transactions)[P];
          } & {
            [
              P in Exclude<
                keyof typeof PONDER_SYNC.transactions.$inferSelect,
                RequiredInternalTransactionColumns
              >
            ]?: (typeof PONDER_SYNC.transactions)[P];
          };
          type TransactionReceiptSelect = {
            [
              P in RequiredInternalTransactionReceiptColumns
            ]: (typeof PONDER_SYNC.transactionReceipts)[P];
          } & {
            [
              P in Exclude<
                keyof typeof PONDER_SYNC.transactionReceipts.$inferSelect,
                RequiredInternalTransactionReceiptColumns
              >
            ]?: (typeof PONDER_SYNC.transactionReceipts)[P];
          };
          type TraceSelect = {
            [P in RequiredInternalTraceColumns]: (typeof PONDER_SYNC.traces)[P];
          } & {
            [
              P in Exclude<
                keyof typeof PONDER_SYNC.traces.$inferSelect,
                RequiredInternalTraceColumns
              >
            ]?: (typeof PONDER_SYNC.traces)[P];
          };
          // Note: `LogSelect` doesn't exist because all log columns are required.

          const blockSelect: BlockSelect = {
            number: PONDER_SYNC.blocks.number,
            hash: PONDER_SYNC.blocks.hash,
            timestamp: PONDER_SYNC.blocks.timestamp,
          };

          for (const column of unionFilterIncludeBlock(filters)) {
            // @ts-expect-error
            blockSelect[column] = PONDER_SYNC.blocks[column];
          }

          const blocksQuery = db.drizzle
            .select(blockSelect)
            .from(PONDER_SYNC.blocks)
            .where(
              and(
                eq(PONDER_SYNC.blocks.chainId, BigInt(chainId)),
                gte(PONDER_SYNC.blocks.number, BigInt(fromBlock)),
                lte(PONDER_SYNC.blocks.number, BigInt(toBlock)),
              ),
            )
            .orderBy(asc(PONDER_SYNC.blocks.number))
            .limit(limit);

          const transactionSelect: TransactionSelect = {
            blockNumber: PONDER_SYNC.transactions.blockNumber,
            transactionIndex: PONDER_SYNC.transactions.transactionIndex,
            from: PONDER_SYNC.transactions.from,
            to: PONDER_SYNC.transactions.to,
            hash: PONDER_SYNC.transactions.hash,
            type: PONDER_SYNC.transactions.type,
          };

          for (const column of unionFilterIncludeTransaction(filters)) {
            // @ts-expect-error
            transactionSelect[column] = PONDER_SYNC.transactions[column];
          }

          const transactionsQuery = db.drizzle
            .select(transactionSelect)
            .from(PONDER_SYNC.transactions)
            .where(
              and(
                eq(PONDER_SYNC.transactions.chainId, BigInt(chainId)),
                gte(PONDER_SYNC.transactions.blockNumber, BigInt(fromBlock)),
                lte(PONDER_SYNC.transactions.blockNumber, BigInt(toBlock)),
              ),
            )
            .orderBy(
              asc(PONDER_SYNC.transactions.blockNumber),
              asc(PONDER_SYNC.transactions.transactionIndex),
            )
            .limit(limit);

          const transactionReceiptSelect: TransactionReceiptSelect = {
            blockNumber: PONDER_SYNC.transactionReceipts.blockNumber,
            transactionIndex: PONDER_SYNC.transactionReceipts.transactionIndex,
            status: PONDER_SYNC.transactionReceipts.status,
            from: PONDER_SYNC.transactionReceipts.from,
            to: PONDER_SYNC.transactionReceipts.to,
          };

          for (const column of unionFilterIncludeTransactionReceipt(filters)) {
            // @ts-expect-error
            transactionReceiptSelect[column] =
              PONDER_SYNC.transactionReceipts[column];
          }

          const transactionReceiptsQuery = db.drizzle
            .select(transactionReceiptSelect)
            .from(PONDER_SYNC.transactionReceipts)
            .where(
              and(
                eq(PONDER_SYNC.transactionReceipts.chainId, BigInt(chainId)),
                gte(
                  PONDER_SYNC.transactionReceipts.blockNumber,
                  BigInt(fromBlock),
                ),
                lte(
                  PONDER_SYNC.transactionReceipts.blockNumber,
                  BigInt(toBlock),
                ),
              ),
            )
            .orderBy(
              asc(PONDER_SYNC.transactionReceipts.blockNumber),
              asc(PONDER_SYNC.transactionReceipts.transactionIndex),
            )
            .limit(limit);

          const traceSelect: TraceSelect = {
            blockNumber: PONDER_SYNC.traces.blockNumber,
            transactionIndex: PONDER_SYNC.traces.transactionIndex,
            from: PONDER_SYNC.traces.from,
            to: PONDER_SYNC.traces.to,
            input: PONDER_SYNC.traces.input,
            output: PONDER_SYNC.traces.output,
            value: PONDER_SYNC.traces.value,
            type: PONDER_SYNC.traces.type,
            traceAddress: PONDER_SYNC.traces.traceAddress,
          };

          for (const column of unionFilterIncludeTrace(filters)) {
            // @ts-expect-error
            traceSelect[column] = PONDER_SYNC.traces[column];
          }

          const tracesQuery = db.drizzle
            .select(traceSelect)
            .from(PONDER_SYNC.traces)
            .where(
              and(
                eq(PONDER_SYNC.traces.chainId, BigInt(chainId)),
                gte(
                  PONDER_SYNC.traces.blockNumber,
                  BigInt(traceBlockRange.fromBlock),
                ),
                lte(
                  PONDER_SYNC.traces.blockNumber,
                  BigInt(traceBlockRange.toBlock),
                ),
                or(
                  ...traceFilters.map((filter) => traceFilter(filter)),
                  ...transferFilters.map((filter) => transferFilter(filter)),
                ),
              ),
            )
            .orderBy(
              asc(PONDER_SYNC.traces.blockNumber),
              asc(PONDER_SYNC.traces.transactionIndex),
              asc(PONDER_SYNC.traces.traceAddress),
            )
            .limit(limit);

          const logsQuery = db.drizzle
            .select({
              blockNumber: PONDER_SYNC.logs.blockNumber,
              logIndex: PONDER_SYNC.logs.logIndex,
              transactionIndex: PONDER_SYNC.logs.transactionIndex,
              address: PONDER_SYNC.logs.address,
              topic0: PONDER_SYNC.logs.topic0,
              topic1: PONDER_SYNC.logs.topic1,
              topic2: PONDER_SYNC.logs.topic2,
              topic3: PONDER_SYNC.logs.topic3,
              data: PONDER_SYNC.logs.data,
            })
            .from(PONDER_SYNC.logs)
            .where(
              and(
                eq(PONDER_SYNC.logs.chainId, BigInt(chainId)),
                gte(
                  PONDER_SYNC.logs.blockNumber,
                  BigInt(logBlockRange.fromBlock),
                ),
                lte(
                  PONDER_SYNC.logs.blockNumber,
                  BigInt(logBlockRange.toBlock),
                ),
                or(...logFilters.map((filter) => logFilter(filter))),
              ),
            )
            .orderBy(
              asc(PONDER_SYNC.logs.blockNumber),
              asc(PONDER_SYNC.logs.logIndex),
            )
            .limit(limit);

          const [
            blocksRows,
            transactionsRows,
            transactionReceiptsRows,
            logsRows,
            tracesRows,
          ] = yield* Effect.all(
            [
              shouldQueryBlocks
                ? db.query(() => blocksQuery, {
                    label: "select_blocks",
                    ...context,
                  })
                : Effect.succeed([]),
              shouldQueryTransactions
                ? db.query(() => transactionsQuery, {
                    label: "select_transactions",
                    ...context,
                  })
                : Effect.succeed([]),
              shouldQueryTransactionReceipts
                ? db.query(() => transactionReceiptsQuery, {
                    label: "select_transaction_receipts",
                    ...context,
                  })
                : Effect.succeed([]),
              shouldQueryLogs
                ? db.query(() => logsQuery, {
                    label: "select_logs",
                    ...context,
                  })
                : Effect.succeed([]),
              shouldQueryTraces
                ? db.query(() => tracesQuery, {
                    label: "select_traces",
                    ...context,
                  })
                : Effect.succeed([]),
            ],
            { concurrency: "unbounded" },
          );

          const supremum = Math.min(
            blocksRows.length < limit
              ? Number.POSITIVE_INFINITY
              : Number(blocksRows[blocksRows.length - 1]!.number),
            transactionsRows.length < limit
              ? Number.POSITIVE_INFINITY
              : Number(
                  transactionsRows[transactionsRows.length - 1]!.blockNumber,
                ),
            transactionReceiptsRows.length < limit
              ? Number.POSITIVE_INFINITY
              : Number(
                  transactionReceiptsRows[transactionReceiptsRows.length - 1]!
                    .blockNumber,
                ),
            logsRows.length < limit
              ? Number.POSITIVE_INFINITY
              : Number(logsRows[logsRows.length - 1]!.blockNumber),
            tracesRows.length < limit
              ? Number.POSITIVE_INFINITY
              : Number(tracesRows[tracesRows.length - 1]!.blockNumber),
          );

          let cursor: number;
          if (
            Math.max(
              blocksRows.length,
              transactionsRows.length,
              transactionReceiptsRows.length,
              logsRows.length,
              tracesRows.length,
            ) !== limit
          ) {
            cursor = toBlock;
          } else if (
            blocksRows.length === limit &&
            Math.max(
              transactionsRows.length,
              transactionReceiptsRows.length,
              logsRows.length,
              tracesRows.length,
            ) !== limit
          ) {
            // all events for `supremum` block have been extracted
            cursor = supremum;
          } else {
            // there may be events for `supremum` block that have not been extracted
            cursor = supremum - 1;

            if (cursor < fromBlock) {
              return yield* syncStore.getEventData(
                {
                  filters,
                  fromBlock,
                  toBlock,
                  chainId,
                  limit: limit * 2,
                },
                context,
              );
            }
          }

          const endClock = yield* startClockEffect;

          for (let i = 0; i < blocksRows.length; i++) {
            if (Number(blocksRows[i]!.number) > cursor) {
              blocksRows.length = i;
              break;
            }

            const block = blocksRows[i]!;

            if (block.miner) {
              block.miner = toLowerCase(block.miner);
            }
          }

          const transactions: InternalTransaction[] = [];
          for (const transaction of transactionsRows) {
            if (Number(transaction.blockNumber) > cursor) break;

            const internalTransaction =
              transaction as unknown as InternalTransaction;

            internalTransaction.blockNumber = Number(transaction.blockNumber);
            internalTransaction.from = toLowerCase(transaction.from);
            if (transaction.to !== null) {
              internalTransaction.to = toLowerCase(transaction.to);
            }

            if (transaction.type === "0x0") {
              internalTransaction.type = "legacy";
              internalTransaction.accessList = undefined;
              internalTransaction.maxFeePerGas = undefined;
              internalTransaction.maxPriorityFeePerGas = undefined;
            } else if (transaction.type === "0x1") {
              internalTransaction.type = "eip2930";
              internalTransaction.accessList =
                transaction.accessList === undefined
                  ? undefined
                  : JSON.parse(transaction.accessList!);
              internalTransaction.maxFeePerGas = undefined;
              internalTransaction.maxPriorityFeePerGas = undefined;
            } else if (transaction.type === "0x2") {
              internalTransaction.type = "eip1559";
              internalTransaction.gasPrice = undefined;
              internalTransaction.accessList = undefined;
            } else if (transaction.type === "0x7e") {
              internalTransaction.type = "deposit";
              internalTransaction.gasPrice = undefined;
              internalTransaction.accessList = undefined;
              if (transaction.maxFeePerGas === null) {
                internalTransaction.maxFeePerGas = undefined;
              }
              if (transaction.maxPriorityFeePerGas === null) {
                internalTransaction.maxPriorityFeePerGas = undefined;
              }
            } else {
              if (transaction.gasPrice === null) {
                internalTransaction.gasPrice = undefined;
              }
              if (transaction.accessList === null) {
                internalTransaction.accessList = undefined;
              } else if (transaction.accessList !== undefined) {
                internalTransaction.accessList = JSON.parse(
                  transaction.accessList,
                );
              }
              if (transaction.maxFeePerGas === null) {
                internalTransaction.maxFeePerGas = undefined;
              }
              if (transaction.maxPriorityFeePerGas === null) {
                internalTransaction.maxPriorityFeePerGas = undefined;
              }
            }

            transactions.push(internalTransaction);
          }

          const transactionReceipts: InternalTransactionReceipt[] = [];
          for (const transactionReceipt of transactionReceiptsRows) {
            if (Number(transactionReceipt.blockNumber) > cursor) break;

            const internalTransactionReceipt =
              transactionReceipt as unknown as InternalTransactionReceipt;

            internalTransactionReceipt.blockNumber = Number(
              transactionReceipt.blockNumber,
            );
            if (transactionReceipt.contractAddress) {
              internalTransactionReceipt.contractAddress = toLowerCase(
                transactionReceipt.contractAddress,
              );
            }
            internalTransactionReceipt.from = toLowerCase(
              transactionReceipt.from,
            );
            if (transactionReceipt.to !== null) {
              internalTransactionReceipt.to = toLowerCase(
                transactionReceipt.to,
              );
            }
            internalTransactionReceipt.status =
              transactionReceipt.status === "0x1"
                ? "success"
                : transactionReceipt.status === "0x0"
                  ? "reverted"
                  : (transactionReceipt.status as InternalTransactionReceipt["status"]);
            internalTransactionReceipt.type =
              transactionReceipt.type === "0x0"
                ? "legacy"
                : transactionReceipt.type === "0x1"
                  ? "eip2930"
                  : transactionReceipt.type === "0x2"
                    ? "eip1559"
                    : transactionReceipt.type === "0x7e"
                      ? "deposit"
                      : transactionReceipt.type;

            transactionReceipts.push(internalTransactionReceipt);
          }

          const traces: InternalTrace[] = [];
          for (const trace of tracesRows) {
            if (Number(trace.blockNumber) > cursor) break;

            const internalTrace = trace as unknown as InternalTrace;

            internalTrace.blockNumber = Number(trace.blockNumber);

            internalTrace.from = toLowerCase(trace.from);
            if (trace.to !== null) {
              internalTrace.to = toLowerCase(trace.to);
            }

            if (trace.output === null) {
              internalTrace.output = undefined;
            }

            traces.push(internalTrace);
          }

          const logs: InternalLog[] = [];
          for (const log of logsRows) {
            if (Number(log.blockNumber) > cursor) break;

            const internalLog = log as unknown as InternalLog;

            internalLog.blockNumber = Number(log.blockNumber);
            internalLog.address = toLowerCase(log.address);
            internalLog.removed = false;
            internalLog.topics = [
              // @ts-expect-error
              log.topic0,
              log.topic1,
              log.topic2,
              log.topic3,
            ];
            // @ts-expect-error
            log.topic0 = undefined;
            // @ts-expect-error
            log.topic1 = undefined;
            // @ts-expect-error
            log.topic2 = undefined;
            // @ts-expect-error
            log.topic3 = undefined;

            logs.push(internalLog);
          }

          metrics.ponder_historical_extract_duration.inc(
            { step: "format" },
            yield* endClock,
          );

          return {
            blocks: blocksRows as InternalBlock[],
            logs,
            transactions,
            transactionReceipts,
            traces,
            cursor,
          };
        }),
      insertRpcRequestResults: ({ requests, chainId }, context) =>
        Effect.gen(function* () {
          if (requests.length === 0) return;

          const values = requests.map(({ request, blockNumber, result }) => ({
            requestHash: crypto
              .createHash("md5")
              .update(toLowerCase(JSON.stringify(orderObject(request))))
              .digest("hex"),
            chainId: BigInt(chainId),
            blockNumber: blockNumber ? BigInt(blockNumber) : undefined,
            result,
          }));

          yield* db.query(
            (db) =>
              db
                .insert(PONDER_SYNC.rpcRequestResults)
                .values(values)
                .onConflictDoNothing({
                  target: [
                    PONDER_SYNC.rpcRequestResults.requestHash,
                    PONDER_SYNC.rpcRequestResults.chainId,
                  ],
                }),
            { label: "insert_rpc_requests", ...context },
          );
        }),
      getRpcRequestResults: ({ requests, chainId }, context) =>
        Effect.gen(function* () {
          if (requests.length === 0) return [];

          // Optimized fast path for high number of `requests` using a range of block numbers
          // rather than querying each request individually.

          const blockNumbersByRequest: (number | undefined)[] = new Array(
            requests.length,
          );
          const requestHashes: string[] = new Array(requests.length);

          for (let i = 0; i < requests.length; i++) {
            const request = requests[i]!;
            const blockNumber = extractBlockNumberParam(request);

            // Note: "latest" is not considered a block number
            if (isHex(blockNumber)) {
              blockNumbersByRequest[i] = hexToNumber(blockNumber);
            } else {
              blockNumbersByRequest[i] = undefined;
            }

            const requestHash = crypto
              .createHash("md5")
              .update(toLowerCase(JSON.stringify(orderObject(request))))
              .digest("hex");

            requestHashes[i] = requestHash;
          }

          const blockNumbers = blockNumbersByRequest.filter(
            (blockNumber): blockNumber is number => blockNumber !== undefined,
          );

          if (blockNumbers.length > 100) {
            const minBlockNumber = Math.min(...blockNumbers);
            const maxBlockNumber = Math.max(...blockNumbers);

            const nonBlockRequestHashes = requestHashes.filter(
              (_, i) => blockNumbersByRequest[i] === undefined,
            );

            const result = yield* Effect.all(
              [
                db.query(
                  (db) =>
                    db
                      .select({
                        request_hash: PONDER_SYNC.rpcRequestResults.requestHash,
                        result: PONDER_SYNC.rpcRequestResults.result,
                      })
                      .from(PONDER_SYNC.rpcRequestResults)
                      .where(
                        and(
                          eq(
                            PONDER_SYNC.rpcRequestResults.chainId,
                            BigInt(chainId),
                          ),
                          gte(
                            PONDER_SYNC.rpcRequestResults.blockNumber,
                            BigInt(minBlockNumber),
                          ),
                          lte(
                            PONDER_SYNC.rpcRequestResults.blockNumber,
                            BigInt(maxBlockNumber),
                          ),
                        ),
                      ),
                  { label: "select_rpc_requests", ...context },
                ),
                nonBlockRequestHashes.length === 0
                  ? Effect.succeed([])
                  : db.query(
                      (db) =>
                        db
                          .select({
                            request_hash:
                              PONDER_SYNC.rpcRequestResults.requestHash,
                            result: PONDER_SYNC.rpcRequestResults.result,
                          })
                          .from(PONDER_SYNC.rpcRequestResults)
                          .where(
                            and(
                              eq(
                                PONDER_SYNC.rpcRequestResults.chainId,
                                BigInt(chainId),
                              ),
                              inArray(
                                PONDER_SYNC.rpcRequestResults.requestHash,
                                nonBlockRequestHashes,
                              ),
                            ),
                          ),
                      { label: "select_rpc_requests", ...context },
                    ),
              ],
              { concurrency: "unbounded" },
            );

            const results = new Map<string, string | undefined>();
            for (const row of result[0]!) {
              results.set(row.request_hash, row.result);
            }
            for (const row of result[1]!) {
              results.set(row.request_hash, row.result);
            }

            return requestHashes.map((requestHash) => results.get(requestHash));
          }

          const result = yield* db.query(
            (db) =>
              db
                .select({
                  request_hash: PONDER_SYNC.rpcRequestResults.requestHash,
                  result: PONDER_SYNC.rpcRequestResults.result,
                })
                .from(PONDER_SYNC.rpcRequestResults)
                .where(
                  and(
                    eq(PONDER_SYNC.rpcRequestResults.chainId, BigInt(chainId)),
                    inArray(
                      PONDER_SYNC.rpcRequestResults.requestHash,
                      requestHashes,
                    ),
                  ),
                ),
            { label: "select_rpc_requests", ...context },
          );

          const results = new Map<string, string | undefined>();
          for (const row of result) {
            results.set(row.request_hash, row.result);
          }

          return requestHashes.map((requestHash) => results.get(requestHash));
        }),
      pruneRpcRequestResults: ({ blocks, chainId }, context) =>
        Effect.gen(function* () {
          if (blocks.length === 0) return;

          const numbers = blocks.map(({ number }) =>
            BigInt(hexToNumber(number)),
          );

          yield* db.query(
            (db) =>
              db
                .delete(PONDER_SYNC.rpcRequestResults)
                .where(
                  and(
                    eq(PONDER_SYNC.rpcRequestResults.chainId, BigInt(chainId)),
                    inArray(PONDER_SYNC.rpcRequestResults.blockNumber, numbers),
                  ),
                ),
            { label: "delete_rpc_requests", ...context },
          );
        }),
      pruneByChain: ({ chainId }, context) =>
        db.transaction((tx) =>
          Effect.gen(function* () {
            yield* tx.query(
              (db) =>
                db
                  .delete(PONDER_SYNC.logs)
                  .where(eq(PONDER_SYNC.logs.chainId, BigInt(chainId)))
                  .execute(),
              { label: "delete_logs", ...context },
            );
            yield* tx.query(
              (db) =>
                db
                  .delete(PONDER_SYNC.blocks)
                  .where(eq(PONDER_SYNC.blocks.chainId, BigInt(chainId)))
                  .execute(),
              { label: "delete_blocks", ...context },
            );
            yield* tx.query(
              (db) =>
                db
                  .delete(PONDER_SYNC.traces)
                  .where(eq(PONDER_SYNC.traces.chainId, BigInt(chainId)))
                  .execute(),
              { label: "delete_traces", ...context },
            );
            yield* tx.query(
              (db) =>
                db
                  .delete(PONDER_SYNC.transactions)
                  .where(eq(PONDER_SYNC.transactions.chainId, BigInt(chainId)))
                  .execute(),
              { label: "delete_transactions", ...context },
            );
            yield* tx.query(
              (db) =>
                db
                  .delete(PONDER_SYNC.transactionReceipts)
                  .where(
                    eq(
                      PONDER_SYNC.transactionReceipts.chainId,
                      BigInt(chainId),
                    ),
                  )
                  .execute(),
              { label: "delete_transaction_receipts", ...context },
            );
            yield* tx.query(
              (db) =>
                db
                  .delete(PONDER_SYNC.factoryAddresses)
                  .where(
                    eq(PONDER_SYNC.factoryAddresses.chainId, BigInt(chainId)),
                  )
                  .execute(),
              { label: "delete_factory_addresses", ...context },
            );
          }),
        ),
    };

    return syncStore;
  });

const addressFilter = (
  address:
    | LogFilter["address"]
    | TransactionFilter["fromAddress"]
    | TransactionFilter["toAddress"],
  column: PgColumn,
): SQL => {
  // `factory` filtering is handled in-memory
  if (isAddressFactory(address)) return sql`true`;
  if (Array.isArray(address)) return inArray(column, address);
  if (typeof address === "string") return eq(column, address);
  return sql`true`;
};

/**
 * @dev It's an invariant that the returned `fromBlock <= toBlock`.
 */
export const getFilterBlockRange = ({
  filters,
  fromBlock,
  toBlock,
}: {
  filters: Pick<Filter, "fromBlock" | "toBlock">[];
  fromBlock: number;
  toBlock: number;
}) => {
  if (filters.length === 0) return { fromBlock, toBlock };

  const ranges = filters.map((filter) => ({
    fromBlock: Math.max(fromBlock, filter.fromBlock ?? fromBlock),
    toBlock: Math.min(toBlock, filter.toBlock ?? toBlock),
  }));

  return {
    fromBlock: Math.min(...ranges.map((range) => range.fromBlock)),
    toBlock: Math.max(...ranges.map((range) => range.toBlock)),
  };
};

const isFilterInBlockRange = ({
  filter,
  fromBlock,
  toBlock,
}: {
  filter: Pick<Filter, "fromBlock" | "toBlock">;
  fromBlock: number;
  toBlock: number;
}) =>
  (filter.fromBlock ?? Number.NEGATIVE_INFINITY) <= toBlock &&
  (filter.toBlock ?? Number.POSITIVE_INFINITY) >= fromBlock;

export const logFilter = (filter: LogFilter): SQL => {
  const conditions: SQL[] = [];

  for (const idx of [0, 1, 2, 3] as const) {
    // If it's an array of length 1, collapse it.
    const raw = filter[`topic${idx}`] ?? null;
    if (raw === null) continue;
    const topic = Array.isArray(raw) && raw.length === 1 ? raw[0]! : raw;
    if (Array.isArray(topic)) {
      conditions.push(inArray(PONDER_SYNC.logs[`topic${idx}`], topic));
    } else {
      conditions.push(eq(PONDER_SYNC.logs[`topic${idx}`], topic));
    }
  }

  conditions.push(addressFilter(filter.address, PONDER_SYNC.logs.address));

  return and(...conditions)!;
};

export const blockFilter = (filter: BlockFilter): SQL => {
  const conditions: SQL[] = [];

  conditions.push(
    sql`(blocks.number - ${filter.offset}) % ${filter.interval} = 0`,
  );

  return and(...conditions)!;
};

export const transactionFilter = (filter: TransactionFilter): SQL => {
  const conditions: SQL[] = [];

  conditions.push(
    addressFilter(filter.fromAddress, PONDER_SYNC.transactions.from),
  );
  conditions.push(addressFilter(filter.toAddress, PONDER_SYNC.transactions.to));

  return and(...conditions)!;
};

export const transferFilter = (filter: TransferFilter): SQL => {
  const conditions: SQL[] = [];

  conditions.push(addressFilter(filter.fromAddress, PONDER_SYNC.traces.from));
  conditions.push(addressFilter(filter.toAddress, PONDER_SYNC.traces.to));

  return and(...conditions)!;
};

export const traceFilter = (filter: TraceFilter): SQL => {
  const conditions: SQL[] = [];

  conditions.push(addressFilter(filter.fromAddress, PONDER_SYNC.traces.from));
  conditions.push(addressFilter(filter.toAddress, PONDER_SYNC.traces.to));

  if (filter.callType !== undefined) {
    conditions.push(eq(PONDER_SYNC.traces.type, filter.callType));
  }

  if (filter.functionSelector !== undefined) {
    conditions.push(
      eq(sql`substring(traces.input from 1 for 10)`, filter.functionSelector),
    );
  }

  return and(...conditions)!;
};
