import { expect, test } from "bun:test";
import { Effect, Logger } from "effect";
import { CallExecutionError, UnknownRpcError } from "viem";
import { logFatalError } from "../bin/utils/exit.js";
import {
  BuildError,
  DatabaseDiagnosticError,
  DbQueryError,
  DbTransientError,
  DelayedInsertError,
  IndexingFunctionError,
  MigrationError,
  RawSqlError,
  RpcDiagnosticError,
  RpcHttpError,
  RpcNetworkError,
  ServerStartError,
  SyncError,
  UniqueConstraintError,
  WorkerError,
} from "./errors.js";
import {
  createLogger,
  formatSerializedError,
  serializeError,
} from "./logger.js";
import { TripwireError } from "./tripwire.js";

test("serializeError() omits stacks for known Ponder errors and does not mutate input", () => {
  const rpcErr = new RpcHttpError({
    method: "eth_chainId",
    hostname: "rpc.example",
    status: 401,
    body: '{"error":"invalid api key"}',
  });
  const originalStack = rpcErr.stack;
  const diag = new RpcDiagnosticError({
    chain: "mainnet",
    message: 'Failed to connect to JSON-RPC for chain "mainnet"',
    cause: rpcErr,
  });

  const serialized = serializeError(diag);
  expect(rpcErr.stack).toBe(originalStack);
  expect(serialized.stack).toBeUndefined();
  expect(serialized.cause?.stack).toBeUndefined();
  expect(formatSerializedError(serialized, false)).toMatchInlineSnapshot(`
    "RpcDiagnosticError: Failed to connect to JSON-RPC for chain "mainnet"
    caused by: RpcHttpError: Failed 'eth_chainId' request to rpc.example with HTTP 401: {"error":"invalid api key"}"
  `);
});

test("serializeError() suppresses raw OS/driver stacks under I/O boundary errors and deduplicates message", () => {
  const net = new RpcNetworkError({
    method: "eth_chainId",
    hostname: "rpc.example",
    cause: new Error("connect ECONNRESET"),
  });
  expect(
    formatSerializedError(serializeError(net), false),
  ).toMatchInlineSnapshot(
    `"RpcNetworkError: Failed 'eth_chainId' request to rpc.example: connect ECONNRESET"`,
  );

  // Deeper cause (e.g. Node `TypeError: fetch failed` -> `ECONNREFUSED`) is preserved without stack
  const fetchErr = new TypeError("fetch failed", {
    cause: new Error("connect ECONNREFUSED 127.0.0.1:8545"),
  });
  const netDeep = new RpcNetworkError({
    method: "eth_chainId",
    hostname: "rpc.example",
    cause: fetchErr,
  });
  expect(formatSerializedError(serializeError(netDeep), false))
    .toMatchInlineSnapshot(`
    "RpcNetworkError: Failed 'eth_chainId' request to rpc.example: fetch failed
    caused by: Error: connect ECONNREFUSED 127.0.0.1:8545"
  `);

  const dbDiag = new DatabaseDiagnosticError({
    dialect: "postgres",
    message: "Failed to connect to database.",
    cause: new DbTransientError({ message: "connect ECONNREFUSED" }),
  });
  expect(formatSerializedError(serializeError(dbDiag), false))
    .toMatchInlineSnapshot(`
    "DatabaseDiagnosticError: Failed to connect to database.
    caused by: DbTransientError: connect ECONNREFUSED"
  `);
});

test("serializeError() drops a cause that only repeats the message", () => {
  const rawSql = new RawSqlError({
    message: 'relation "x" does not exist',
    cause: new DbQueryError({
      message: 'relation "x" does not exist',
      code: "42P01",
    }),
    meta: ["Query:\n  select * from x"],
  });
  expect(formatSerializedError(serializeError(rawSql), false))
    .toMatchInlineSnapshot(`
    "RawSqlError: relation "x" does not exist
    Query:
      select * from x"
  `);

  const unique = new RawSqlError({
    message: 'duplicate key value violates unique constraint "t_pkey"',
    cause: new DbQueryError({
      message: 'duplicate key value violates unique constraint "t_pkey"',
      code: "23505",
      meta: ["Detail: Key (id)=(1) already exists."],
    }),
  });
  expect(formatSerializedError(serializeError(unique), false))
    .toMatchInlineSnapshot(`
    "RawSqlError: duplicate key value violates unique constraint "t_pkey"
    caused by: DbQueryError: duplicate key value violates unique constraint "t_pkey"
    Detail: Key (id)=(1) already exists."
  `);
});

test("serializeError() prints viem errors without stacks or viem causes", () => {
  const rpc = new RpcHttpError({
    method: "eth_call",
    hostname: "rpc.example",
    status: 500,
    body: "Internal Server Error",
  });
  const viem = new CallExecutionError(new UnknownRpcError(rpc), {});
  // Note: A viem error at the top is a bug, so it keeps its stack.
  expect(serializeError(viem).stack).toContain("    at ");
  const wrapped = new IndexingFunctionError({
    message: "failed",
    eventContext: {
      event: "Token:Transfer",
      chain: "mainnet",
      chainId: 1,
      blockNumber: 10,
    },
    cause: viem,
  });
  expect(formatSerializedError(serializeError(wrapped), false))
    .toMatchInlineSnapshot(`
    "IndexingFunctionError: failed
    caused by: CallExecutionError: An unknown RPC error occurred.

    Raw Call Arguments:

    Details: Failed 'eth_call' request to rpc.example with HTTP 500: Internal Server Error
    Version: viem@2.35.0"
  `);
});

test("serializeError() keeps full stack for unknown errors and TripwireError", () => {
  const bug = new TypeError(
    "Cannot read properties of undefined (reading 'x')",
  );
  const sBug = serializeError(bug);
  expect(sBug.stack).toBeDefined();
  expect(sBug.stack).toContain(
    "TypeError: Cannot read properties of undefined",
  );
  expect(sBug.stack).toContain("    at ");

  const tw = new TripwireError({
    site: "backfill.index_batch",
    message: "defect",
    cause: new Error("inner"),
  });
  const sTw = serializeError(tw);
  expect(sTw.stack).toBeDefined();
  expect(sTw.cause?.stack).toBeDefined();
});

test("serializeError() prefers userStack and strips ANSI when color is false", () => {
  const err = new Error("boom") as Error & { userStack?: string };
  err.userStack =
    "Error: boom\n    at src/index.ts:10:5\n\x1b[31m> 10 | throw\x1b[39m";
  const serialized = serializeError(err);
  expect(formatSerializedError(serialized, false)).toBe(
    "Error: boom\n    at src/index.ts:10:5\n> 10 | throw",
  );
  expect(formatSerializedError(serialized, true)).toContain("\x1b[31m");
});

test("formatSerializedError() prints cause chain before outer meta", () => {
  const err = new DelayedInsertError({
    message: 'Failed to insert row in table "account"',
    cause: new UniqueConstraintError({ message: "duplicate key" }),
    meta: ["db.insert arguments:\n  id 1", "Block:\n  number 5"],
  });
  expect(formatSerializedError(serializeError(err), false))
    .toMatchInlineSnapshot(`
    "DelayedInsertError: Failed to insert row in table "account"
    caused by: UniqueConstraintError: duplicate key
    db.insert arguments:
      id 1
    Block:
      number 5"
  `);
});

test("createLogger() json mode emits clean error JSON without Effect internals", () => {
  const lines: string[] = [];
  const logger = createLogger({
    level: "error",
    mode: "json",
    write: (line) => lines.push(line),
  });

  Effect.logError({
    msg: "Build failed",
    error: new BuildError({ message: "invalid config" }),
  }).pipe(Effect.provide(Logger.layer([logger])), Effect.runSync);

  expect(lines).toHaveLength(1);
  const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
  expect(parsed.error).toEqual({
    name: "BuildError",
    message: "invalid config",
    tag: "BuildError",
  });
});

test("logFatalError() writes descriptive messages for every error category", () => {
  const captured: Record<string, unknown>[] = [];
  const logger = createLogger({
    level: "error",
    mode: "json",
    write: (line) => captured.push(JSON.parse(line) as Record<string, unknown>),
  });
  const run = (error: unknown) =>
    logFatalError(error).pipe(
      Effect.provide(Logger.layer([logger])),
      Effect.runSync,
    );

  run(
    new IndexingFunctionError({
      message: "failed",
      eventContext: {
        event: "Token:Transfer",
        chain: "mainnet",
        chainId: 1,
        blockNumber: 12,
      },
      cause: new Error("oops"),
    }),
  );
  run(
    new DelayedInsertError({
      message: "delayed",
      eventContext: {
        event: "Token:Mint",
        chain: "base",
        chainId: 8453,
        blockNumber: 99,
      },
    }),
  );
  run(new MigrationError({ message: "mismatch" }));
  run(new ServerStartError({ message: "EADDRINUSE", port: 42069 }));
  run(
    new RpcHttpError({
      method: "eth_getLogs",
      hostname: "rpc",
      status: 500,
      body: "",
    }),
  );
  run(new DbTransientError({ message: "lost" }));
  run(new SyncError({ message: "reorg", chain: "mainnet" }));
  run(new WorkerError({ message: "crashed" }));
  run(new BuildError({ message: "bad" }));
  run(new TripwireError({ site: "s", message: "defect" }));
  run(new TypeError("undefined property"));

  expect(captured.map((c) => c.msg)).toEqual([
    "Error while processing event",
    "Error while processing event",
    "Database migration failed",
    "Failed to start HTTP server",
    "JSON-RPC error",
    "Database error",
    "Sync error",
    "Worker thread failed",
    "Build failed",
    "Unexpected error",
    "Unexpected error",
  ]);
  expect(captured[0]).toMatchObject({
    event: "Token:Transfer",
    chain: "mainnet",
    block_number: 12,
  });
  expect(captured[1]).toMatchObject({
    event: "Token:Mint",
    chain: "base",
    block_number: 99,
  });
  expect(captured[3]).toMatchObject({ port: 42069 });
  expect(captured[6]).toMatchObject({ chain: "mainnet" });
});

test("serializeError() keeps structured fields for JSON logs", () => {
  const { stack: _, ...serialized } = serializeError(
    new RpcHttpError({
      method: "eth_call",
      hostname: "rpc.example",
      status: 503,
      body: "",
    }),
  );
  expect(serialized).toMatchInlineSnapshot(`
    {
      "message": "Failed 'eth_call' request to rpc.example with HTTP 503",
      "name": "RpcHttpError",
      "status": 503,
      "tag": "RpcHttpError",
    }
  `);
  expect(
    serializeError(
      new DbQueryError({ message: "duplicate key", code: "23505" }),
    ).code,
  ).toBe("23505");
});

test("serializeError() prints non-Error objects and survives throwing getters", () => {
  expect(
    formatSerializedError(serializeError({ reason: "bad", n: 1 }), false),
  ).toMatchInlineSnapshot(`"Error: { reason: 'bad', n: 1 }"`);
  const evil = new Error("x");
  Object.defineProperty(evil, "message", {
    get() {
      throw new Error("getter boom");
    },
  });
  expect(
    formatSerializedError(
      serializeError(
        new IndexingFunctionError({
          message: "failed",
          eventContext: {
            event: "Token:Transfer",
            chain: "mainnet",
            chainId: 1,
            blockNumber: 10,
          },
          cause: evil,
        }),
      ),
      false,
    ),
  ).toMatchInlineSnapshot(`
    "IndexingFunctionError: failed
    caused by: Error: [Unserializable error: getter boom]"
  `);
});

test("serializeError() prints the stack of a bug under an I/O boundary error", () => {
  const db = new DbTransientError({
    message: "undefined is not an object",
    cause: new TypeError("undefined is not an object"),
  });
  expect(serializeError(db).cause?.stack).toContain("    at ");
  const socket = new DbTransientError({
    message: "read ECONNRESET",
    code: "ECONNRESET",
    cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
  });
  expect(serializeError(socket)).toMatchInlineSnapshot(`
    {
      "code": "ECONNRESET",
      "message": "read ECONNRESET",
      "name": "DbTransientError",
      "tag": "DbTransientError",
    }
  `);
});

test("serializeError() describes an empty AggregateError", () => {
  const error = new RpcNetworkError({
    method: "eth_chainId",
    hostname: "localhost",
    cause: new TypeError("fetch failed", {
      cause: Object.assign(
        new AggregateError([
          new Error("connect ECONNREFUSED ::1:8545"),
          new Error("connect ECONNREFUSED 127.0.0.1:8545"),
        ]),
        { code: "ECONNREFUSED" },
      ),
    }),
  });
  expect(formatSerializedError(serializeError(error), false))
    .toMatchInlineSnapshot(`
    "RpcNetworkError: Failed 'eth_chainId' request to localhost: fetch failed
    caused by: AggregateError: connect ECONNREFUSED ::1:8545; connect ECONNREFUSED 127.0.0.1:8545"
  `);
});
