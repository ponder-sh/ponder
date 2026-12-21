import type { PGlite, Transaction } from "@electric-sql/pglite";
import type { PgTransactionConfig } from "drizzle-orm/pg-core";
import { Cause, Effect, Exit, Queue, type Scope, Stream } from "effect";
import type pg from "pg";
import copy from "pg-copy-streams";
import {
  BigIntSerializationError,
  type DbError,
  DbQueryError,
  DbTransientError,
  DbUnknownError,
} from "../internal/errors.js";
import type { Schema } from "../internal/types.js";
import type { Drizzle } from "../types/db.js";

const BIGINT_HINT =
  "Hint:\n  The JSON column type does not support BigInt values. Use the replaceBigInts() helper function before inserting into the database. Docs: https://ponder.sh/docs/api-reference/ponder-utils#replacebigints";

/** Messages of errors that fail the same way on retry. */
const QUERY_ERROR_MESSAGES = [
  "violates not-null constraint",
  "violates unique constraint",
  "violates check constraint",
  "does not exist",
  "already exists",
];

/** Messages of a lost or refused connection. */
const CONNECTION_ERROR_MESSAGES = [
  "terminating connection due to administrator command",
  "connection to client lost",
  "too many clients already",
  "Connection terminated unexpectedly",
  "Connection terminated due to connection timeout",
  "ECONNRESET",
  "ETIMEDOUT",
  "timeout exceeded when trying to connect",
];

/** Classify a driver error by its message. */
export const toDbError = (error: unknown): DbError => {
  if (
    error instanceof DbTransientError ||
    error instanceof DbQueryError ||
    error instanceof DbUnknownError ||
    error instanceof BigIntSerializationError
  ) {
    return error;
  }
  const e = (typeof error === "object" && error !== null ? error : {}) as {
    message?: unknown;
    code?: unknown;
    detail?: unknown;
    hint?: unknown;
    where?: unknown;
    errors?: unknown;
  };
  const text = typeof e.message === "string" ? e.message : String(error);
  // Note: A failed dual-stack connection is an `AggregateError` with an empty message.
  const message =
    text === "" && Array.isArray(e.errors)
      ? e.errors
          .map((inner) =>
            inner instanceof Error ? inner.message : String(inner),
          )
          .join("; ")
      : text;
  const includes = (part: string) => text.includes(part);

  const meta = [
    ...(typeof e.detail === "string" ? [`Detail: ${e.detail}`] : []),
    ...(typeof e.hint === "string" ? [`Hint: ${e.hint}`] : []),
  ];
  const fields = {
    message,
    code: typeof e.code === "string" ? e.code : undefined,
    where: typeof e.where === "string" ? e.where : undefined,
    meta: meta.length > 0 ? meta : undefined,
  };

  if (QUERY_ERROR_MESSAGES.some(includes)) return new DbQueryError(fields);
  if (
    includes("Do not know how to serialize a BigInt") ||
    includes("cannot serialize BigInt")
  ) {
    return new BigIntSerializationError({ message, meta: [BIGINT_HINT] });
  }
  if (CONNECTION_ERROR_MESSAGES.some(includes)) {
    return new DbTransientError({ message, code: fields.code, cause: error });
  }
  return new DbUnknownError({ ...fields, cause: error });
};

/** Return `true` if `error` only reports that an earlier statement of the transaction failed. */
export const isTransactionAborted = (error: unknown): boolean =>
  (error as { code?: unknown } | null)?.code === "25P02";

/**
 * Runs statements on one database driver.
 *
 * @dev A transport does not retry or log. Failures are classified with {@link toDbError}.
 */
export type DbTransport<TSchema extends Schema = Schema> = {
  dialect: "postgres" | "pglite";
  /** Drizzle database for building statements. */
  db: Drizzle<TSchema>;
  /** Run the statement that `build` returns. */
  query: <T>(
    build: (db: Drizzle<TSchema>) => T,
  ) => Effect.Effect<Awaited<T>, DbError>;
  /**
   * Run `f` in a transaction. A failure of `f` rolls back the transaction and
   * fails with the same cause. Interrupting waits for the rollback.
   */
  transaction: <A, E, R>(
    f: (tx: DbTransport<TSchema>) => Effect.Effect<A, E, R>,
    config?: PgTransactionConfig,
  ) => Effect.Effect<A, E | DbError, R>;
  /** Copy `text`, in the Postgres text format, into the table `target`. */
  copy: (target: string, text: string) => Effect.Effect<void, DbError>;
};

/**
 * Transport for a database, which can also receive notifications.
 */
export type DbListenTransport<TSchema extends Schema = Schema> =
  DbTransport<TSchema> & {
    /**
     * Listen for notifications on `channel` until the scope closes.
     *
     * @returns The stream of the payloads of notifications, which fails when
     * the connection fails.
     */
    listen: (
      channel: string,
    ) => Effect.Effect<Stream.Stream<string, DbError>, DbError, Scope.Scope>;
  };

const query =
  <TSchema extends Schema>(db: Drizzle<TSchema>) =>
  <T>(build: (db: Drizzle<TSchema>) => T): Effect.Effect<Awaited<T>, DbError> =>
    Effect.tryPromise({
      try: async (): Promise<Awaited<T>> => await build(db),
      catch: toDbError,
    });

const transaction =
  <TSchema extends Schema>(
    db: Drizzle<TSchema>,
    makeTransport: (tx: Drizzle<TSchema>) => DbTransport<TSchema>,
  ): DbTransport<TSchema>["transaction"] =>
  <A, E, R>(
    f: (tx: DbTransport<TSchema>) => Effect.Effect<A, E, R>,
    config?: PgTransactionConfig,
  ) =>
    Effect.flatMap(Effect.context<R>(), (context) =>
      Effect.callback<A, E | DbError>((resume) => {
        const controller = new AbortController();
        let exit: Exit.Exit<A, E> | undefined;

        const done = (db as unknown as Drizzle)
          .transaction(async (tx) => {
            exit = await Effect.runPromiseExitWith(context)(
              f(makeTransport(tx as unknown as Drizzle<TSchema>)),
              { signal: controller.signal },
            );
            // Note: Throwing rolls back the transaction.
            if (Exit.isFailure(exit)) throw exit;
            return exit.value;
          }, config)
          .then(
            (value) => resume(Effect.succeed(value)),
            (error) =>
              resume(
                exit !== undefined && Exit.isFailure(exit)
                  ? exit
                  : Effect.fail(toDbError(error)),
              ),
          );

        return Effect.promise(() => {
          controller.abort();
          return done;
        });
      }),
    );

/** The client of a Drizzle transaction. */
const getTransactionClient = <client>(tx: Drizzle<any>): client =>
  // @ts-expect-error
  tx.session.client;

const nodePostgresTransport = <TSchema extends Schema>(
  db: Drizzle<TSchema>,
  withClient: <A, E>(
    f: (client: pg.PoolClient) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | DbError>,
): DbTransport<TSchema> => ({
  dialect: "postgres",
  db,
  query: query(db),
  transaction: transaction(db, (tx) =>
    nodePostgresTransport(tx, (f) =>
      f(getTransactionClient<pg.PoolClient>(tx)),
    ),
  ),
  copy: (target, text) =>
    withClient((client) =>
      Effect.callback<void, DbError>((resume) => {
        let isDone = false;
        const copyStream = client.query(copy.from(`COPY ${target} FROM STDIN`));
        copyStream.on("finish", () => {
          isDone = true;
          resume(Effect.void);
        });
        copyStream.on("error", (error) => {
          isDone = true;
          resume(Effect.fail(toDbError(error)));
        });

        copyStream.write(text);
        copyStream.end();

        // Note: The text is already sent, so interrupting waits for the COPY
        // to finish before the client is released.
        return Effect.callback<void>((resume) => {
          if (isDone) return resume(Effect.void);
          copyStream.once("finish", () => resume(Effect.void));
          copyStream.once("error", () => resume(Effect.void));
        });
      }),
    ),
});

/**
 * Transport for a node-postgres pool.
 */
export const makeNodePostgresTransport = <TSchema extends Schema>(
  db: Drizzle<TSchema> & { $client: pg.Pool },
): DbListenTransport<TSchema> => {
  const pool = db.$client;

  const connect = Effect.acquireRelease(
    Effect.tryPromise({
      try: () => pool.connect(),
      catch: toDbError,
    }),
    (client) => Effect.sync(() => client.release()),
  );

  return {
    ...nodePostgresTransport(db, (f) =>
      Effect.scoped(Effect.flatMap(connect, f)),
    ),
    listen: (channel) =>
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<string, DbError | Cause.Done>();

        const onNotification = (notification: pg.Notification) => {
          if (notification.channel !== channel) return;
          Queue.offerUnsafe(queue, notification.payload ?? "");
        };
        const onError = (error: Error) => {
          Queue.failCauseUnsafe(queue, Cause.fail(toDbError(error)));
        };

        // Note: The connection is destroyed instead of returned to the pool,
        // so it doesn't keep listening on `channel`.
        const client = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => pool.connect(),
            catch: toDbError,
          }),
          (client) =>
            Effect.sync(() => {
              client.off("notification", onNotification);
              client.off("error", onError);
              client.release(true);
              Queue.endUnsafe(queue);
            }),
        );

        client.on("notification", onNotification);
        client.on("error", onError);

        yield* Effect.tryPromise({
          try: () => client.query(`LISTEN "${channel}"`),
          catch: toDbError,
        });

        return Stream.fromQueue(queue);
      }),
  };
};

const pgliteTransport = <TSchema extends Schema>(
  db: Drizzle<TSchema>,
  client: PGlite | Transaction,
): DbTransport<TSchema> => ({
  dialect: "pglite",
  db,
  query: query(db),
  transaction: transaction(db, (tx) =>
    pgliteTransport(tx, getTransactionClient<Transaction>(tx)),
  ),
  copy: (target, text) =>
    Effect.tryPromise({
      try: () =>
        client.query(`COPY ${target} FROM '/dev/blob'`, [], {
          blob: new Blob([text]),
        }),
      catch: toDbError,
    }).pipe(Effect.asVoid),
});

/**
 * Transport for a PGlite instance.
 */
export const makePgliteTransport = <TSchema extends Schema>(
  db: Drizzle<TSchema> & { $client: PGlite },
): DbListenTransport<TSchema> => {
  const instance = db.$client;

  return {
    ...pgliteTransport(db, instance),
    listen: (channel) =>
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<string, DbError | Cause.Done>();

        yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () =>
              instance.listen(channel, (payload) => {
                Queue.offerUnsafe(queue, payload);
              }),
            catch: toDbError,
          }),
          (unlisten) =>
            Effect.promise(() => unlisten()).pipe(
              Effect.ensuring(Queue.end(queue)),
            ),
        );

        return Stream.fromQueue(queue);
      }),
  };
};
