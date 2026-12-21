import { expect, test } from "bun:test";
import {
  BigIntSerializationError,
  DbQueryError,
  DbTransientError,
  DbUnknownError,
} from "../internal/errors.js";
import { isRetryableInTransaction } from "./db.js";
import { isTransactionAborted, toDbError } from "./transport.js";

/** An error like the `DatabaseError` that `pg` and PGlite throw. */
const serverError = (message: string, fields: Record<string, unknown>) =>
  Object.assign(new Error(message), { severity: "ERROR", ...fields });

test("toDbError() fails the same way on retry for constraint, missing, and duplicate errors", () => {
  const unique = toDbError(
    serverError('duplicate key value violates unique constraint "t_pkey"', {
      code: "23505",
      detail: "Key (id)=(1) already exists.",
    }),
  );
  expect(unique).toBeInstanceOf(DbQueryError);
  expect({ ...unique }).toMatchInlineSnapshot(`
    {
      "_tag": "DbQueryError",
      "code": "23505",
      "meta": [
        "Detail: Key (id)=(1) already exists.",
      ],
      "where": undefined,
    }
  `);

  for (const message of [
    'null value in column "a" of relation "t" violates not-null constraint',
    'new row for relation "t" violates check constraint "t_check"',
    'relation "t" does not exist',
    'relation "t" already exists',
  ]) {
    const error = toDbError(serverError(message, { code: "42000" }));
    expect(error).toBeInstanceOf(DbQueryError);
    expect(isRetryableInTransaction(error)).toBe(false);
  }
});

test("toDbError() retries a lost or refused connection", () => {
  for (const error of [
    serverError("terminating connection due to administrator command", {
      code: "57P01",
      severity: "FATAL",
    }),
    serverError("connection to client lost", { code: "08006" }),
    serverError("sorry, too many clients already", { code: "53300" }),
    new Error("Connection terminated unexpectedly"),
    new Error("Connection terminated due to connection timeout"),
    Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }),
    new Error("timeout exceeded when trying to connect"),
  ]) {
    const classified = toDbError(error);
    expect(classified).toBeInstanceOf(DbTransientError);
    expect(isRetryableInTransaction(classified)).toBe(true);
  }
});

test("toDbError() does not recognize any other error, and retries it", () => {
  for (const error of [
    serverError("deadlock detected", { code: "40P01" }),
    serverError("canceling statement due to statement timeout", {
      code: "57014",
    }),
    serverError('syntax error at or near "SELEC"', { code: "42601" }),
    serverError('invalid input syntax for type integer: "a"', {
      code: "22P02",
    }),
    serverError(
      'insert or update on table "t" violates foreign key constraint "fk"',
      { code: "23503" },
    ),
    Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), {
      code: "ECONNREFUSED",
    }),
    new AggregateError([new Error("connect ETIMEDOUT 127.0.0.1:5432")], ""),
    new TypeError("value.toISOString is not a function"),
    "raw failure",
  ]) {
    const classified = toDbError(error);
    expect(classified).toBeInstanceOf(DbUnknownError);
    expect(isRetryableInTransaction(classified)).toBe(true);
  }
});

test("toDbError() describes a failed dual-stack connection", () => {
  expect(
    toDbError(
      new AggregateError(
        [new Error("connect ECONNREFUSED ::1:5432"), new Error("unreachable")],
        "",
      ),
    ).message,
  ).toMatchInlineSnapshot(`"connect ECONNREFUSED ::1:5432; unreachable"`);
});

test("isTransactionAborted()", () => {
  expect(
    isTransactionAborted(
      toDbError(serverError("transaction is aborted", { code: "25P02" })),
    ),
  ).toBe(true);
  expect(
    isTransactionAborted(
      toDbError(serverError("canceling statement", { code: "57014" })),
    ),
  ).toBe(false);
});

test("toDbError() classifies BigInt serialization", () => {
  for (const message of [
    "Do not know how to serialize a BigInt",
    "JSON.stringify cannot serialize BigInt.",
  ]) {
    const error = toDbError(new TypeError(message));
    expect(error).toBeInstanceOf(BigIntSerializationError);
    expect(error.meta?.[0]).toContain("replaceBigInts()");
    expect(isRetryableInTransaction(error)).toBe(false);
  }
});

test("toDbError() returns classified errors as is", () => {
  for (const error of [
    new DbQueryError({ message: "error", code: "42P01" }),
    new DbTransientError({ message: "error" }),
    new DbUnknownError({ message: "error" }),
  ]) {
    expect(toDbError(error)).toBe(error);
  }
});
