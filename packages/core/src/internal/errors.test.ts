import { expect, test } from "bun:test";
import {
  InvalidInputRpcError,
  TransactionReceiptNotFoundError as ViemTransactionReceiptNotFoundError,
} from "viem";
import {
  addErrorMeta,
  BigIntSerializationError,
  BuildError,
  DatabaseDiagnosticError,
  DbQueryError,
  DbTransientError,
  DbUnknownError,
  DelayedInsertError,
  ExecuteFileError,
  getExitCode,
  IndexingFunctionError,
  InvalidStoreAccessError,
  InvalidStoreMethodError,
  InvalidStoreOperationError,
  isKnownPonderError,
  LoggedError,
  MigrationError,
  NotNullConstraintError,
  RawSqlError,
  RecordNotFoundError,
  RpcCustomTransportError,
  RpcDiagnosticError,
  RpcHttpError,
  RpcNetworkError,
  RpcProviderError,
  RpcTimeoutError,
  ServerStartError,
  SyncError,
  TransformError,
  UndefinedTableError,
  UniqueConstraintError,
  WorkerError,
} from "./errors.js";
import { TripwireError } from "./tripwire.js";

test("getExitCode() returns 1 for deterministic user errors", () => {
  const userErrors = [
    new BuildError({ message: "bad config" }),
    new TransformError({ message: "syntax error" }),
    new ExecuteFileError({ file: "ponder.config.ts", message: "boom" }),
    new MigrationError({ message: "schema mismatch" }),
    new UniqueConstraintError({ message: "dup" }),
    new NotNullConstraintError({ message: "null" }),
    new BigIntSerializationError({ message: "bigint" }),
    new DbQueryError({ message: "relation does not exist", code: "42P01" }),
    new InvalidStoreMethodError({ message: "offchain" }),
    new InvalidStoreAccessError({ message: "wrong chainId" }),
    new UndefinedTableError({ message: "undefined" }),
    new RecordNotFoundError({ message: "missing" }),
    new InvalidStoreOperationError({ message: "pk update" }),
    new DelayedInsertError({ message: "delayed" }),
    new RawSqlError({ message: "syntax error" }),
    new IndexingFunctionError({
      message: "failed",
      eventContext: {
        event: "Token:Transfer",
        chain: "mainnet",
        chainId: 1,
        blockNumber: 1,
      },
      cause: new TypeError("cannot read x of undefined"),
    }),
  ];

  for (const error of userErrors) {
    expect(getExitCode(error)).toBe(1);
  }
});

test("getExitCode() returns 75 for transient infrastructure and unknown errors", () => {
  const retryableErrors: unknown[] = [
    new RpcDiagnosticError({ chain: "mainnet", message: "failed" }),
    new DatabaseDiagnosticError({ dialect: "postgres", message: "failed" }),
    new RpcNetworkError({
      method: "eth_chainId",
      hostname: "rpc.example",
      cause: new Error("ECONNRESET"),
    }),
    new RpcHttpError({
      method: "eth_call",
      hostname: "rpc.example",
      status: 500,
      body: "Internal Server Error",
    }),
    new RpcTimeoutError({
      method: "eth_call",
      hostname: "rpc.example",
      timeout: 10_000,
    }),
    new RpcProviderError({ message: "invalid block" }),
    new DbTransientError({ message: "ECONNRESET" }),
    new DbUnknownError({ message: "deadlock detected" }),
    new ServerStartError({ message: "EADDRINUSE", port: 42069 }),
    new SyncError({ message: "reorg beyond finality", chain: "mainnet" }),
    new WorkerError({ message: "exited with code 1" }),
    new TripwireError({ site: "backfill.index_batch", message: "defect" }),
    new TypeError("Cannot read properties of undefined (reading 'foo')"),
    new Error("unknown runtime error"),
    "raw string error",
    null,
  ];

  for (const error of retryableErrors) {
    expect(getExitCode(error)).toBe(75);
  }
});

test("getExitCode() reads the error, not its causes", () => {
  const eventContext = {
    event: "Token:Transfer",
    chain: "mainnet",
    chainId: 1,
    blockNumber: 10,
  };
  const network = new RpcNetworkError({
    method: "eth_call",
    hostname: "rpc.example",
    cause: new Error("ECONNRESET"),
  });
  const wrapped = [
    new IndexingFunctionError({
      message: "failed",
      eventContext,
      cause: new InvalidInputRpcError(network),
    }),
    new IndexingFunctionError({
      message: "failed",
      eventContext,
      cause: new DbUnknownError({ message: "deadlock detected" }),
    }),
    new RawSqlError({
      message: "query failed",
      cause: new DbUnknownError({ message: "syntax error" }),
    }),
    new BuildError({ message: "Unable to fetch latest block", cause: network }),
    new DelayedInsertError({
      message: "delayed",
      cause: new DbTransientError({ message: "lost" }),
    }),
  ];
  for (const error of wrapped) {
    expect(getExitCode(error)).toBe(1);
  }

  expect(getExitCode(new LoggedError({ code: 1 }))).toBe(1);
  expect(getExitCode(new LoggedError({ code: 75 }))).toBe(75);
});

test("isKnownPonderError() excludes TripwireError and unknown errors", () => {
  expect(
    isKnownPonderError(
      new RpcHttpError({
        method: "eth_call",
        hostname: "rpc",
        status: 500,
        body: "",
      }),
    ),
  ).toBe(true);
  expect(isKnownPonderError(new DbTransientError({ message: "boom" }))).toBe(
    true,
  );
  // viem errors share some names with Ponder errors
  expect(
    isKnownPonderError(
      new ViemTransactionReceiptNotFoundError({ hash: "0x01" }),
    ),
  ).toBe(false);
  expect(
    isKnownPonderError(new TripwireError({ site: "s", message: "m" })),
  ).toBe(false);
  expect(isKnownPonderError(new TypeError("boom"))).toBe(false);
});

test("addErrorMeta() appends without throwing on read-only or non-object values", () => {
  const err = new BuildError({ message: "bad" });
  addErrorMeta(err, "Hint: check config");
  addErrorMeta(err, undefined);
  addErrorMeta(err, "Second hint");
  expect(err.meta).toEqual(["Hint: check config", "Second hint"]);

  expect(() => addErrorMeta(null, "x")).not.toThrow();
  expect(() => addErrorMeta("str", "x")).not.toThrow();
  expect(() =>
    addErrorMeta(Object.freeze(new Error("frozen")), "x"),
  ).not.toThrow();
});

test("RpcCustomTransportError message describes a thrown object", () => {
  const error = new RpcCustomTransportError({
    method: "eth_call",
    hostname: "custom_transport",
    code: 3,
    cause: { code: 3, message: "execution reverted" },
  });
  expect(error.message).toMatchInlineSnapshot(
    `"Failed 'eth_call' request to custom_transport: execution reverted"`,
  );
  expect(
    new RpcCustomTransportError({
      method: "eth_call",
      hostname: "custom_transport",
      cause: { value: 1n },
    }).message,
  ).toMatchInlineSnapshot(
    `"Failed 'eth_call' request to custom_transport: unknown error"`,
  );
});
