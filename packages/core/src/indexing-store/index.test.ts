import { expect, test } from "bun:test";
import { Effect, Scope } from "effect";
import { zeroAddress } from "viem";
import { createTestServices } from "../_test/utils.js";
import type { DbClient } from "../database/db.js";
import { onchainTable } from "../drizzle/onchain.js";
import type { IndexingErrorHandler, Schema } from "../internal/types.js";
import { createIndexingCache } from "./cache.js";
import { createIndexingStore, formatQueryMeta } from "./index.js";

/**
 * Indexing store backed only by the in-memory cache. Without a crash recovery
 * checkpoint the cache is complete, so reads never query the database.
 */
const createStore = (
  schema: Schema,
  // Note: Only the dialect is read. Any query would fail.
  client = { dialect: "postgres" } as DbClient,
) =>
  Effect.gen(function* () {
    const indexingErrorHandler: IndexingErrorHandler = {
      getRetryableError: () => indexingErrorHandler.error,
      setRetryableError: (error) => {
        indexingErrorHandler.error = error;
      },
      clearRetryableError: () => {
        indexingErrorHandler.error = undefined;
      },
      error: undefined,
    };
    const indexingCache = yield* createIndexingCache({
      schemaBuild: { schema },
      crashRecoveryCheckpoint: undefined,
      eventCount: {},
    });
    const indexingStore = yield* createIndexingStore({
      schemaBuild: { schema },
      indexingCache,
      indexingErrorHandler,
    });
    indexingCache.client = client;
    indexingStore.client = client;
    return indexingStore;
  }).pipe(
    Effect.provide(createTestServices()),
    Scope.provide(Scope.makeUnsafe()),
    Effect.runSync,
  );

test("update", async () => {
  const account = onchainTable("account", (p) => ({
    address: p.hex().primaryKey(),
    name: p.text(),
    balance: p.bigint().notNull(),
  }));
  const { db } = createStore({ account });

  await db.insert(account).values({ address: zeroAddress, balance: 1n });
  await db.update(account, { address: zeroAddress }).set({ name: "a" });

  // Spread the copy-on-write proxy: `bun test` snapshots a Proxy with
  // `JSON.stringify`, which throws on bigints.
  expect({
    ...(await db.find(account, { address: zeroAddress })),
  }).toMatchInlineSnapshot(`
    {
      "address": "0x0000000000000000000000000000000000000000",
      "balance": 1n,
      "name": "a",
    }
  `);
});

test("update applies $onUpdateFn", async () => {
  const account = onchainTable("account", (p) => ({
    address: p.hex().primaryKey(),
    name: p.text(),
    balance: p
      .bigint()
      .notNull()
      .$onUpdateFn(() => 10n),
  }));
  const { db } = createStore({ account });

  await db.insert(account).values({ address: zeroAddress, balance: 1n });
  await db.update(account, { address: zeroAddress }).set({ name: "a" });

  const row = await db.find(account, { address: zeroAddress });
  expect(row?.balance).toBe(10n);
});

test("formatQueryMeta indents the query", () => {
  expect(formatQueryMeta("\n  select *\nfrom x\n")).toMatchInlineSnapshot(`
    "Query:
      select *
      from x"
  `);
});

test("formatQueryMeta truncates a long query", () => {
  const meta = formatQueryMeta(`select '${"a".repeat(2_000)}'`);
  expect(meta.length).toBeLessThan(1_100);
  expect(meta.endsWith("... (1009 more characters)")).toBe(true);
});
