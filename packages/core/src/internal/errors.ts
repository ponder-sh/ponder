import { inspect } from "node:util";
import { Data } from "effect";
import type { Hex } from "viem";

/** Event metadata attached to indexing errors for structured logging. */
export type IndexingEventContext = {
  event: string;
  chain: string;
  chainId: number;
  blockNumber: number;
};

// Build, file execution, and startup diagnostic errors

/** Config, schema, pre-compile, namespace, indexing, or API validation error. */
export class BuildError extends Data.TaggedError("BuildError")<{
  readonly message: string;
  readonly cause?: unknown;
  meta?: string[];
}> {}

/** Syntax or transform error in a user source file (Vite/Oxc). */
export class TransformError extends Data.TaggedError("TransformError")<{
  readonly message: string;
  readonly file?: string;
  readonly cause?: unknown;
  userStack?: string;
  meta?: string[];
}> {}

/** Error while transforming or executing a user file (`ponder.config.ts`, `ponder.schema.ts`, `src/*`). */
export class ExecuteFileError extends Data.TaggedError("ExecuteFileError")<{
  readonly file: string;
  readonly message: string;
  readonly cause?: unknown;
  userStack?: string;
  meta?: string[];
}> {}

/** Startup diagnostic failure when connecting to a JSON-RPC provider. */
export class RpcDiagnosticError extends Data.TaggedError("RpcDiagnosticError")<{
  readonly chain: string;
  readonly message: string;
  readonly cause?: unknown;
  meta?: string[];
}> {}

/** Startup diagnostic failure when connecting to Postgres or PGlite. */
export class DatabaseDiagnosticError extends Data.TaggedError(
  "DatabaseDiagnosticError",
)<{
  readonly dialect: "postgres" | "pglite";
  readonly message: string;
  readonly cause?: unknown;
  meta?: string[];
}> {}

// JSON-RPC errors

/** The message of a thrown value, which may not be an `Error`. */
const describeCause = (cause: unknown): string => {
  try {
    const message = (cause as { message?: unknown } | undefined)?.message;
    if (typeof message === "string") return message;
    if (typeof cause === "object" && cause !== null) {
      return JSON.stringify(cause) ?? String(cause);
    }
    return String(cause);
  } catch {
    return "unknown error";
  }
};

/** The request did not get a response (DNS, connection, TLS, reset, closed socket). */
export class RpcNetworkError extends Data.TaggedError("RpcNetworkError")<{
  readonly method: string;
  readonly hostname: string;
  readonly cause: unknown;
  meta?: string[];
}> {
  override get message() {
    return `Failed '${this.method}' request to ${this.hostname}: ${describeCause(this.cause)}`;
  }
}

/**
 * The provider replied, but not with a JSON-RPC result or error: a non-2xx
 * status, or a body that is not JSON.
 */
export class RpcHttpError extends Data.TaggedError("RpcHttpError")<{
  readonly method: string;
  readonly hostname: string;
  readonly status: number;
  readonly body: string;
  meta?: string[];
}> {
  override get message() {
    const body =
      this.body.length > 200 ? `${this.body.slice(0, 200)}...` : this.body;
    return `Failed '${this.method}' request to ${this.hostname} with HTTP ${this.status}${body === "" ? "" : `: ${body}`}`;
  }
}

/**
 * The provider replied with a JSON-RPC error object.
 *
 * @dev `code` and `data` are top-level properties, like viem's RPC errors, so
 * range error parsing and revert decoding read them.
 */
export class RpcResponseError extends Data.TaggedError("RpcResponseError")<{
  readonly method: string;
  readonly hostname: string;
  readonly code: number;
  /** The `message` of the JSON-RPC error. */
  readonly details: string;
  readonly data?: unknown;
  meta?: string[];
}> {
  override get message() {
    return `Failed '${this.method}' request to ${this.hostname}: ${this.details} (code ${this.code})`;
  }
}

/** The request did not complete in time. */
export class RpcTimeoutError extends Data.TaggedError("RpcTimeoutError")<{
  readonly method: string;
  readonly hostname: string;
  readonly timeout: number;
  meta?: string[];
}> {
  override get message() {
    return `Failed '${this.method}' request to ${this.hostname}: timed out after ${this.timeout}ms`;
  }
}

/** Failure thrown by a custom viem transport configured in `ponder.config.ts`. */
export class RpcCustomTransportError extends Data.TaggedError(
  "RpcCustomTransportError",
)<{
  readonly method: string;
  readonly hostname: string;
  readonly cause: unknown;
  readonly code?: number;
  readonly status?: number;
  meta?: string[];
}> {
  override get message() {
    return `Failed '${this.method}' request to ${this.hostname}: ${describeCause(this.cause)}`;
  }
}

/** The provider returned `null` for an expected block. */
export class BlockNotFoundError extends Data.TaggedError("BlockNotFoundError")<{
  readonly blockHash?: Hex;
  readonly blockNumber?: bigint | string;
  meta?: string[];
}> {
  override get message() {
    return `Block at ${this.blockHash ? `hash "${this.blockHash}"` : `number "${this.blockNumber}"`} could not be found.`;
  }
}

/** The provider returned `null` for an expected transaction receipt. */
export class TransactionReceiptNotFoundError extends Data.TaggedError(
  "TransactionReceiptNotFoundError",
)<{
  readonly hash: Hex;
  meta?: string[];
}> {
  override get message() {
    return `Transaction receipt with hash "${this.hash}" could not be found. The Transaction may not be processed on a block yet.`;
  }
}

/** The provider returned an invalid or inconsistent JSON-RPC payload. */
export class RpcProviderError extends Data.TaggedError("RpcProviderError")<{
  readonly message: string;
  readonly cause?: unknown;
  meta?: string[];
}> {}

export type RpcTransportError =
  | RpcNetworkError
  | RpcHttpError
  | RpcResponseError
  | RpcTimeoutError
  | RpcCustomTransportError;

export type RpcError =
  | RpcTransportError
  | BlockNotFoundError
  | TransactionReceiptNotFoundError
  | RpcProviderError;

// Database & migration errors

/** A lost or refused database connection, or a failed `COPY`: retried, also in `context.db.sql`. */
export class DbTransientError extends Data.TaggedError("DbTransientError")<{
  readonly message: string;
  /** The SQLSTATE or system error code, if any. */
  readonly code?: string;
  readonly where?: string;
  readonly cause?: unknown;
  meta?: string[];
}> {}

/** The database rejected the statement, and fails the same way on retry. */
export class DbQueryError extends Data.TaggedError("DbQueryError")<{
  readonly message: string;
  /** The SQLSTATE error code, if the server sent the error. */
  readonly code: string | undefined;
  readonly where?: string;
  readonly cause?: unknown;
  meta?: string[];
}> {}

/** A database error that is not recognized: retried, but a user error in `context.db.sql`. */
export class DbUnknownError extends Data.TaggedError("DbUnknownError")<{
  readonly message: string;
  /** The SQLSTATE or system error code, if any. */
  readonly code?: string;
  readonly where?: string;
  readonly cause?: unknown;
  meta?: string[];
}> {}

/** Database schema migration or schema lock compatibility error. */
export class MigrationError extends Data.TaggedError("MigrationError")<{
  readonly message: string;
  readonly cause?: unknown;
  meta?: string[];
}> {}

/** Unique constraint violation caused by user data. */
export class UniqueConstraintError extends Data.TaggedError(
  "UniqueConstraintError",
)<{
  readonly message: string;
  readonly cause?: unknown;
  meta?: string[];
  userStack?: string;
}> {}

/** Not-null constraint violation caused by user data. */
export class NotNullConstraintError extends Data.TaggedError(
  "NotNullConstraintError",
)<{
  readonly message: string;
  readonly cause?: unknown;
  meta?: string[];
  userStack?: string;
}> {}

/** Attempted to serialize a `BigInt` value into a JSON/JSONB column. */
export class BigIntSerializationError extends Data.TaggedError(
  "BigIntSerializationError",
)<{
  readonly message: string;
  readonly cause?: unknown;
  meta?: string[];
  userStack?: string;
}> {}

export type DbError =
  DbTransientError | DbQueryError | DbUnknownError | BigIntSerializationError;

export type MigrationPipelineError = MigrationError | DbError;

// Indexing & indexing-store errors

/** Invalid store method usage (e.g. writing to an offchain table or view). */
export class InvalidStoreMethodError extends Data.TaggedError(
  "InvalidStoreMethodError",
)<{
  readonly message: string;
  readonly cause?: unknown;
  meta?: string[];
  userStack?: string;
}> {}

/** Invalid table access in isolated ordering mode (missing/mismatched `chainId`). */
export class InvalidStoreAccessError extends Data.TaggedError(
  "InvalidStoreAccessError",
)<{
  readonly message: string;
  readonly cause?: unknown;
  meta?: string[];
  userStack?: string;
}> {}

/** `undefined` passed as table argument to `context.db.*`. */
export class UndefinedTableError extends Data.TaggedError(
  "UndefinedTableError",
)<{
  readonly message: string;
  readonly cause?: unknown;
  meta?: string[];
  userStack?: string;
}> {}

/** `context.db.update()` targeted a row that does not exist. */
export class RecordNotFoundError extends Data.TaggedError(
  "RecordNotFoundError",
)<{
  readonly message: string;
  readonly cause?: unknown;
  meta?: string[];
  userStack?: string;
}> {}

/** Invalid store operation (e.g. mutating primary key column, unawaited call after return). */
export class InvalidStoreOperationError extends Data.TaggedError(
  "InvalidStoreOperationError",
)<{
  readonly message: string;
  readonly cause?: unknown;
  meta?: string[];
  userStack?: string;
}> {}

/** Deferred indexing cache flush failed on a buffered insert or update row. */
export class DelayedInsertError extends Data.TaggedError("DelayedInsertError")<{
  readonly message: string;
  readonly cause?: unknown;
  readonly eventContext?: IndexingEventContext;
  meta?: string[];
}> {}

/** User raw SQL query (`context.db.sql`) failed. */
export class RawSqlError extends Data.TaggedError("RawSqlError")<{
  readonly message: string;
  readonly cause?: unknown;
  meta?: string[];
  userStack?: string;
}> {}

/** Internal retry signal: an indexing function read an event field that was not fetched. */
export class InvalidEventAccessError extends Data.TaggedError(
  "InvalidEventAccessError",
)<{
  readonly key: string;
}> {
  override get message() {
    return `Event property '${this.key}' was not included in the current fetch`;
  }
}

/** Error raised while executing a user indexing or setup function. */
export class IndexingFunctionError extends Data.TaggedError(
  "IndexingFunctionError",
)<{
  readonly message: string;
  readonly eventContext: IndexingEventContext;
  readonly cause: unknown;
  meta?: string[];
  userStack?: string;
}> {}

/** A database error that a query or transaction runs again after. */
export type DbRetryableError = DbTransientError | DbUnknownError;

export type IndexingRetryableError = InvalidEventAccessError | DbRetryableError;

// Sync, server, worker, and CLI errors

/** Sync invariant or unrecoverable chain sync failure (e.g. reorg beyond finality). */
export class SyncError extends Data.TaggedError("SyncError")<{
  readonly message: string;
  readonly chain?: string;
  readonly cause?: unknown;
  meta?: string[];
}> {}

/** HTTP server failed to bind or start within the startup timeout. */
export class ServerStartError extends Data.TaggedError("ServerStartError")<{
  readonly message: string;
  readonly port?: number;
  readonly hostname?: string;
  readonly cause?: unknown;
  meta?: string[];
}> {}

/** Error thrown inside a user HTTP API route handler. */
export class ServerError extends Data.TaggedError("ServerError")<{
  readonly message: string;
  readonly cause?: unknown;
  meta?: string[];
  userStack?: string;
}> {}

/** Isolated indexing worker thread exited or failed unexpectedly. */
export class WorkerError extends Data.TaggedError("WorkerError")<{
  readonly message: string;
  readonly cause?: unknown;
  meta?: string[];
}> {}

export type SyncPipelineError = RpcError | DbError | SyncError;

export type RuntimeError =
  | IndexingFunctionError
  | DelayedInsertError
  | InvalidEventAccessError
  | SyncPipelineError
  | WorkerError;

export type PonderError =
  | BuildError
  | TransformError
  | ExecuteFileError
  | RpcDiagnosticError
  | DatabaseDiagnosticError
  | RpcError
  | DbError
  | MigrationError
  | UniqueConstraintError
  | NotNullConstraintError
  | InvalidStoreMethodError
  | InvalidStoreAccessError
  | UndefinedTableError
  | RecordNotFoundError
  | InvalidStoreOperationError
  | DelayedInsertError
  | RawSqlError
  | InvalidEventAccessError
  | IndexingFunctionError
  | SyncError
  | ServerStartError
  | ServerError
  | WorkerError;

/** A failure that was already logged, with the exit code of its error. */
export class LoggedError extends Data.TaggedError("LoggedError")<{
  readonly code: 1 | 75;
}> {}

// Exit codes

export type ErrorSpec = {
  /** The exit code when the error stops Ponder. */
  readonly exit: 1 | 75;
  /** Message of the fatal log. */
  readonly logMsg: string;
  /** `true` when the immediate `cause` is a raw OS, fetch, or driver error, whose stack is not printed. */
  readonly ioBoundary?: boolean;
};

/** Every known Ponder error, by tag. */
export const ERROR_REGISTRY = {
  BuildError: { exit: 1, logMsg: "Build failed" },
  TransformError: { exit: 1, logMsg: "Build failed" },
  ExecuteFileError: { exit: 1, logMsg: "Build failed" },
  RpcDiagnosticError: { exit: 75, logMsg: "Build failed" },
  DatabaseDiagnosticError: { exit: 75, logMsg: "Build failed" },
  RpcNetworkError: { exit: 75, logMsg: "JSON-RPC error", ioBoundary: true },
  RpcHttpError: { exit: 75, logMsg: "JSON-RPC error" },
  RpcResponseError: { exit: 75, logMsg: "JSON-RPC error" },
  RpcTimeoutError: { exit: 75, logMsg: "JSON-RPC error" },
  RpcCustomTransportError: {
    exit: 75,
    logMsg: "JSON-RPC error",
    ioBoundary: true,
  },
  BlockNotFoundError: { exit: 75, logMsg: "JSON-RPC error" },
  TransactionReceiptNotFoundError: { exit: 75, logMsg: "JSON-RPC error" },
  RpcProviderError: { exit: 75, logMsg: "JSON-RPC error" },
  DbTransientError: { exit: 75, logMsg: "Database error", ioBoundary: true },
  DbQueryError: { exit: 1, logMsg: "Database error" },
  DbUnknownError: { exit: 75, logMsg: "Database error", ioBoundary: true },
  MigrationError: { exit: 1, logMsg: "Database migration failed" },
  UniqueConstraintError: { exit: 1, logMsg: "Database error" },
  NotNullConstraintError: { exit: 1, logMsg: "Database error" },
  BigIntSerializationError: { exit: 1, logMsg: "Database error" },
  InvalidStoreMethodError: { exit: 1, logMsg: "Error while processing event" },
  InvalidStoreAccessError: { exit: 1, logMsg: "Error while processing event" },
  UndefinedTableError: { exit: 1, logMsg: "Error while processing event" },
  RecordNotFoundError: { exit: 1, logMsg: "Error while processing event" },
  InvalidStoreOperationError: {
    exit: 1,
    logMsg: "Error while processing event",
  },
  DelayedInsertError: { exit: 1, logMsg: "Error while processing event" },
  RawSqlError: { exit: 1, logMsg: "Error while processing event" },
  InvalidEventAccessError: { exit: 75, logMsg: "Error while processing event" },
  IndexingFunctionError: { exit: 1, logMsg: "Error while processing event" },
  SyncError: { exit: 75, logMsg: "Sync error" },
  ServerStartError: {
    exit: 75,
    logMsg: "Failed to start HTTP server",
    ioBoundary: true,
  },
  ServerError: { exit: 75, logMsg: "Failed to handle HTTP request" },
  WorkerError: { exit: 75, logMsg: "Worker thread failed" },
} as const satisfies Record<PonderError["_tag"], ErrorSpec>;

const getErrorTag = (error: unknown): string | undefined =>
  typeof error === "object" &&
  error !== null &&
  typeof (error as { _tag?: unknown })._tag === "string"
    ? (error as { _tag: string })._tag
    : undefined;

/** Look up the {@link ErrorSpec} of a known Ponder error. */
export const getErrorSpec = (error: unknown): ErrorSpec | undefined => {
  const tag = getErrorTag(error);
  if (tag === undefined || !(tag in ERROR_REGISTRY)) return undefined;
  return ERROR_REGISTRY[tag as PonderError["_tag"]];
};

/** Return `true` if `error` is a known Ponder domain error. */
export const isKnownPonderError = (error: unknown): boolean =>
  getErrorSpec(error) !== undefined;

/** The process exit code for an error that stops Ponder: `1` fails the same way on restart, `75` can succeed. */
export const getExitCode = (error: unknown): 1 | 75 =>
  error instanceof LoggedError ? error.code : (getErrorSpec(error)?.exit ?? 75);

/** Append a metadata block (e.g. `Event arguments:`, `Hint:`, `Tip:`) to an error. */
export const addErrorMeta = (error: unknown, meta: string | undefined) => {
  if (typeof error !== "object" || error === null) return;
  if (meta === undefined) return;

  try {
    const errorObj = error as { meta?: unknown };
    if (Array.isArray(errorObj.meta)) {
      errorObj.meta = [...errorObj.meta, meta];
    } else {
      errorObj.meta = [meta];
    }
  } catch {
    // Ignore read-only error objects.
  }
};

/** Duck-typed, so it also matches the viem `BaseError` of another viem copy. */
export const isViemError = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  typeof (error as { shortMessage?: unknown }).shortMessage === "string" &&
  typeof (error as { version?: unknown }).version === "string" &&
  typeof (error as { walk?: unknown }).walk === "function";

/** The message of an error, or a description of a thrown value that is not an `Error`. */
export const describeError = (error: unknown): string => {
  if (typeof error !== "object" || error === null) return String(error);
  const message = (error as { message?: unknown }).message;
  if (typeof message === "string") return message;
  if (error instanceof Error) return "";
  return inspect(error, { depth: 2, breakLength: Number.POSITIVE_INFINITY });
};
