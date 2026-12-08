import { and, eq, sql } from "drizzle-orm";
import { drizzle as drizzleNodePg } from "drizzle-orm/node-postgres";
import { index } from "drizzle-orm/pg-core";
import { type Hex, zeroAddress } from "viem";
import { beforeEach, expect, test } from "vitest";
import {
  context,
  setupCleanup,
  setupCommon,
  setupDatabaseServices,
  setupIsolatedDatabase,
} from "@/_test/setup.js";
import { buildSchema } from "@/build/schema.js";
import { getReorgTable } from "@/drizzle/kit/index.js";
import {
  getLiveQueryChannelName,
  getLiveQueryTempTableName,
  onchainTable,
  primaryKey,
} from "@/drizzle/onchain.js";
import {
  NonRetryableUserError,
  type RetryableError,
} from "@/internal/errors.js";
import type { IndexingErrorHandler } from "@/internal/types.js";
import {
  type Checkpoint,
  encodeCheckpoint,
  MAX_CHECKPOINT_STRING,
  ZERO_CHECKPOINT,
} from "@/utils/checkpoint.js";
import {
  commitBlock,
  createIndexes,
  createLiveQueryTriggers,
  createTriggers,
  createViews,
  dropTriggers,
  finalizeMultichain,
  parkLiveQueryTempTable,
  prepareLiveQueryTempTable,
  revertMultichain,
} from "./actions.js";
import { type Database, getPonderCheckpointTable } from "./index.js";
import { createQB } from "./queryBuilder.js";

beforeEach(setupCommon);
beforeEach(setupIsolatedDatabase);
beforeEach(setupCleanup);

const account = onchainTable("account", (p) => ({
  address: p.hex().primaryKey(),
  balance: p.bigint(),
}));

function createCheckpoint(checkpoint: Partial<Checkpoint>): string {
  return encodeCheckpoint({ ...ZERO_CHECKPOINT, ...checkpoint });
}

const _indexingErrorHandler: IndexingErrorHandler = {
  getRetryableError: () => {
    return _indexingErrorHandler.error;
  },
  setRetryableError: (error: RetryableError) => {
    _indexingErrorHandler.error = error;
  },
  clearRetryableError: () => {
    _indexingErrorHandler.error = undefined;
  },
  error: undefined as RetryableError | undefined,
};

test("finalize()", async () => {
  const { database } = await setupDatabaseServices({
    schemaBuild: { schema: { account } },
  });

  // setup tables, reorg tables, and metadata checkpoint
  await database.userQB.wrap((tx) =>
    tx.insert(getPonderCheckpointTable()).values({
      chainName: "mainnet",
      chainId: 1,
      safeCheckpoint: createCheckpoint({ chainId: 1n, blockNumber: 0n }),
      finalizedCheckpoint: createCheckpoint({ chainId: 1n, blockNumber: 0n }),
      latestCheckpoint: createCheckpoint({ chainId: 1n, blockNumber: 0n }),
    }),
  );

  await createTriggers(database.userQB, { tables: [account] });

  await database.userQB.raw
    .insert(account)
    .values({ address: zeroAddress, balance: 10n });

  await commitBlock(database.userQB, {
    checkpoint: createCheckpoint({ chainId: 1n, blockNumber: 9n }),
    table: account,
    preBuild: { ordering: "multichain" },
  });

  await database.userQB.raw
    .update(account)
    .set({ balance: 88n })
    .where(eq(account.address, zeroAddress));

  await database.userQB.raw
    .insert(account)
    .values({ address: "0x0000000000000000000000000000000000000001" });

  await commitBlock(database.userQB, {
    checkpoint: createCheckpoint({ chainId: 1n, blockNumber: 11n }),
    table: account,
    preBuild: { ordering: "multichain" },
  });

  await finalizeMultichain(database.userQB, {
    checkpoint: createCheckpoint({ chainId: 1n, blockNumber: 10n }),
    tables: [account],
    namespaceBuild: { schema: "public", viewsSchema: undefined },
  });

  // reorg tables

  const rows = await database.userQB.wrap((tx) =>
    tx.select().from(getReorgTable(account)),
  );

  expect(rows).toHaveLength(2);
});

test("createIndexes()", async () => {
  const account = onchainTable(
    "account",
    (p) => ({
      address: p.hex().primaryKey(),
      balance: p.bigint(),
    }),
    (table) => ({
      balanceIdx: index("balance_index").on(table.balance),
    }),
  );

  const { database } = await setupDatabaseServices({
    schemaBuild: { schema: { account } },
  });

  await createIndexes(database.userQB, {
    statements: buildSchema({
      schema: { account },
      preBuild: { ordering: "multichain" },
    }).statements,
  });

  const indexNames = await getUserIndexNames(database, "public", "account");
  expect(indexNames).toContain("balance_index");
});

test("createTriggers()", async () => {
  const { database } = await setupDatabaseServices({
    schemaBuild: { schema: { account } },
  });

  await createTriggers(database.userQB, { tables: [account] });

  await database.userQB.raw
    .insert(account)
    .values({ address: zeroAddress, balance: 10n });

  const { rows } = await database.userQB.wrap((tx) =>
    tx.execute(sql`SELECT * FROM _reorg__account`),
  );

  expect(rows).toStrictEqual([
    {
      address: zeroAddress,
      balance: "10",
      operation: 0,
      operation_id: 1,
      checkpoint: MAX_CHECKPOINT_STRING,
    },
  ]);
});

test("createTriggers() duplicate", async () => {
  const { database } = await setupDatabaseServices({
    schemaBuild: { schema: { account } },
  });

  await createTriggers(database.userQB, { tables: [account] });
  await createTriggers(database.userQB, { tables: [account] });
});

test("live query notify trigger batches large payloads", async () => {
  const { database } = await setupDatabaseServices({
    schemaBuild: { schema: { account } },
  });

  await database.userQB.wrap((tx) =>
    tx.insert(getPonderCheckpointTable()).values({
      chainName: "mainnet",
      chainId: 1,
      safeCheckpoint: createCheckpoint({ chainId: 1n, blockNumber: 0n }),
      finalizedCheckpoint: createCheckpoint({ chainId: 1n, blockNumber: 0n }),
      latestCheckpoint: createCheckpoint({ chainId: 1n, blockNumber: 0n }),
    }),
  );

  await createLiveQueryTriggers(database.userQB, {
    tables: [],
    namespaceBuild: { schema: "public", viewsSchema: undefined },
  });

  const channel = getLiveQueryChannelName("public");
  const notifications: string[] = [];
  let unsubscribe: (() => void) | undefined;
  let resolve!: () => void;
  const done = new Promise<void>((_resolve) => {
    resolve = _resolve;
  });
  const onNotification = (payload: string | undefined) => {
    if (payload === undefined) return;
    notifications.push(payload);
    if (notifications.length >= 2) resolve();
  };

  if (database.driver.dialect === "pglite") {
    await database.driver.instance.query(`LISTEN "${channel}"`);
    unsubscribe = database.driver.instance.onNotification((_, payload) =>
      onNotification(payload),
    );
  }

  const client =
    database.driver.dialect === "postgres"
      ? await database.driver.admin.connect()
      : undefined;

  try {
    if (client) {
      client.on("notification", (notification) =>
        onNotification(notification.payload),
      );
      await client.query(`LISTEN "${channel}"`);
    }

    await database.userQB.transaction(async (tx) => {
      if (database.userQB.$dialect === "postgres") {
        await tx.wrap((tx) =>
          tx.execute(`DROP TABLE IF EXISTS ${getLiveQueryTempTableName()}`),
        );
        await tx.wrap((tx) =>
          tx.execute(
            `CREATE TEMP TABLE ${getLiveQueryTempTableName()} (table_name TEXT PRIMARY KEY) ON COMMIT DROP`,
          ),
        );
      } else {
        await tx.wrap((tx) =>
          tx.execute(
            `CREATE TEMP TABLE IF NOT EXISTS ${getLiveQueryTempTableName()} (table_name TEXT PRIMARY KEY)`,
          ),
        );
        await tx.wrap((tx) =>
          tx.execute(`TRUNCATE TABLE ${getLiveQueryTempTableName()}`),
        );
      }

      const tableNames = Array.from(
        { length: 160 },
        (_, i) => `table_${i.toString().padStart(3, "0")}_${"x".repeat(48)}`,
      );

      await tx.wrap((tx) =>
        tx.execute(
          `INSERT INTO ${getLiveQueryTempTableName()} (table_name) VALUES ${tableNames
            .map((tableName) => `('${tableName}')`)
            .join(",")}`,
        ),
      );

      await tx.wrap((tx) =>
        tx
          .update(getPonderCheckpointTable())
          .set({
            latestCheckpoint: createCheckpoint({
              chainId: 1n,
              blockNumber: 1n,
            }),
          })
          .where(eq(getPonderCheckpointTable().chainName, "mainnet")),
      );
    });

    await done;
  } finally {
    if (database.driver.dialect === "pglite") {
      unsubscribe?.();
      await database.driver.instance.query(`UNLISTEN "${channel}"`);
    } else if (client) {
      await client.query(`UNLISTEN "${channel}"`);
      client.release();
    }
  }

  expect(notifications.length).toBeGreaterThan(1);
  expect(notifications.flatMap((payload) => JSON.parse(payload))).toHaveLength(
    160,
  );
  expect(
    notifications.every((payload) => Buffer.byteLength(payload) < 8000),
  ).toBe(true);
});

test("commitBlock()", async () => {
  const { database } = await setupDatabaseServices({
    schemaBuild: { schema: { account } },
  });

  await createTriggers(database.userQB, { tables: [account] });

  await database.userQB.raw
    .insert(account)
    .values({ address: zeroAddress, balance: 10n });

  await commitBlock(database.userQB, {
    checkpoint: createCheckpoint({ chainId: 1n, blockNumber: 10n }),
    table: account,
    preBuild: { ordering: "multichain" },
  });

  const { rows } = await database.userQB.wrap((tx) =>
    tx.execute(sql`SELECT * FROM _reorg__account`),
  );

  expect(rows).toStrictEqual([
    {
      address: zeroAddress,
      balance: "10",
      operation: 0,
      operation_id: 1,
      checkpoint: createCheckpoint({ chainId: 1n, blockNumber: 10n }),
    },
  ]);
});

test("commitBlock() isolated", async () => {
  const account = onchainTable(
    "account",
    (p) => ({
      chainId: p.integer().notNull(),
      address: p.hex().notNull(),
      balance: p.bigint(),
    }),
    (table) => ({
      pk: primaryKey({ columns: [table.chainId, table.address] }),
    }),
  );

  const { database } = await setupDatabaseServices({
    schemaBuild: { schema: { account } },
  });

  await createTriggers(database.userQB, { tables: [account] });

  await database.userQB.raw
    .insert(account)
    .values({ chainId: 1, address: zeroAddress, balance: 10n });

  await commitBlock(database.userQB, {
    checkpoint: createCheckpoint({ chainId: 2n, blockNumber: 10n }),
    table: account,
    preBuild: { ordering: "experimental_isolated" },
  });

  const { rows: rows1 } = await database.userQB.wrap((tx) =>
    tx.execute(sql`SELECT * FROM _reorg__account`),
  );

  expect(rows1).toMatchInlineSnapshot(`
    [
      {
        "address": "0x0000000000000000000000000000000000000000",
        "balance": "10",
        "chain_id": 1,
        "checkpoint": "999999999999999999999999999999999999999999999999999999999999999999999999999",
        "operation": 0,
        "operation_id": 1,
      },
    ]
  `);

  await commitBlock(database.userQB, {
    checkpoint: createCheckpoint({ chainId: 1n, blockNumber: 10n }),
    table: account,
    preBuild: { ordering: "experimental_isolated" },
  });

  const { rows: rows2 } = await database.userQB.wrap((tx) =>
    tx.execute(sql`SELECT * FROM _reorg__account`),
  );

  expect(rows2).toMatchInlineSnapshot(`
    [
      {
        "address": "0x0000000000000000000000000000000000000000",
        "balance": "10",
        "chain_id": 1,
        "checkpoint": "000000000000000000000000010000000000000010000000000000000000000000000000000",
        "operation": 0,
        "operation_id": 1,
      },
    ]
  `);
});

test("revert()", async () => {
  const { database } = await setupDatabaseServices({
    schemaBuild: { schema: { account } },
  });

  // setup tables, reorg tables, and metadata checkpoint

  await createTriggers(database.userQB, { tables: [account] });

  await database.userQB.raw
    .insert(account)
    .values({ address: zeroAddress, balance: 10n });

  await commitBlock(database.userQB, {
    checkpoint: createCheckpoint({ chainId: 1n, blockNumber: 9n }),
    table: account,
    preBuild: { ordering: "multichain" },
  });

  await database.userQB.raw
    .update(account)
    .set({ balance: 88n })
    .where(eq(account.address, zeroAddress));

  await database.userQB.raw
    .insert(account)
    .values({ address: "0x0000000000000000000000000000000000000001" });

  await commitBlock(database.userQB, {
    checkpoint: createCheckpoint({ chainId: 1n, blockNumber: 10n }),
    table: account,
    preBuild: { ordering: "multichain" },
  });

  await database.userQB.raw
    .delete(account)
    .where(eq(account.address, zeroAddress));

  await commitBlock(database.userQB, {
    checkpoint: createCheckpoint({ chainId: 1n, blockNumber: 11n }),
    table: account,
    preBuild: { ordering: "multichain" },
  });

  await database.userQB.transaction(async (tx) => {
    await revertMultichain(tx, {
      checkpoint: createCheckpoint({ chainId: 1n, blockNumber: 9n }),
      tables: [account],
    });
  });

  const rows = await database.userQB.wrap((tx) => tx.select().from(account));

  expect(rows).toHaveLength(1);
  expect(rows[0]).toStrictEqual({ address: zeroAddress, balance: 10n });
});

test("revert() with composite primary key", async () => {
  const test = onchainTable(
    "Test",
    (p) => ({
      a: p.integer("A").notNull(),
      b: p.integer("B").notNull(),
      c: p.integer("C"),
    }),
    (table) => ({
      pk: primaryKey({ columns: [table.a, table.b] }),
    }),
  );

  const { database } = await setupDatabaseServices({
    schemaBuild: { schema: { test } },
  });

  // setup tables, reorg tables, and metadata checkpoint

  await createTriggers(database.userQB, { tables: [test] });

  await database.userQB.raw.insert(test).values({ a: 1, b: 1 });

  await commitBlock(database.userQB, {
    checkpoint: createCheckpoint({ chainId: 1n, blockNumber: 11n }),
    table: test,
    preBuild: { ordering: "multichain" },
  });
  await database.userQB.raw
    .update(test)
    .set({ c: 1 })
    .where(and(eq(test.a, 1), eq(test.b, 1)));

  await commitBlock(database.userQB, {
    checkpoint: createCheckpoint({ chainId: 1n, blockNumber: 12n }),
    table: test,
    preBuild: { ordering: "multichain" },
  });

  await database.userQB.transaction(async (tx) => {
    await revertMultichain(tx, {
      checkpoint: createCheckpoint({ chainId: 1n, blockNumber: 11n }),
      tables: [test],
    });
  });

  const rows = await database.userQB.wrap((tx) => tx.select().from(test));

  expect(rows).toHaveLength(1);
  expect(rows[0]).toStrictEqual({ a: 1, b: 1, c: null });
});

test("empty schema", async () => {
  const { database } = await setupDatabaseServices({
    schemaBuild: { schema: {} },
  });
  await createTriggers(database.userQB, { tables: [] });
  await dropTriggers(database.userQB, { tables: [] });
  await createViews(database.userQB, {
    tables: [],
    views: [],
    namespaceBuild: { schema: "public", viewsSchema: undefined },
  });
  await revertMultichain(database.userQB, {
    tables: [],
    checkpoint: createCheckpoint({ chainId: 1n, blockNumber: 10n }),
  });
  await finalizeMultichain(database.userQB, {
    tables: [],
    checkpoint: createCheckpoint({ chainId: 1n, blockNumber: 10n }),

    namespaceBuild: { schema: "public", viewsSchema: undefined },
  });
});

test("finalizeMultichain() with empty schema only updates matching chain", async () => {
  const { database } = await setupDatabaseServices({
    schemaBuild: { schema: {} },
  });
  const checkpointTable = getPonderCheckpointTable();
  const mainnetCheckpoint = createCheckpoint({
    chainId: 1n,
    blockNumber: 1n,
  });
  const optimismCheckpoint = createCheckpoint({
    chainId: 10n,
    blockNumber: 1n,
  });
  const finalizedCheckpoint = createCheckpoint({
    chainId: 1n,
    blockNumber: 10n,
  });

  await database.userQB.wrap((db) =>
    db.insert(checkpointTable).values([
      {
        chainName: "mainnet",
        chainId: 1,
        safeCheckpoint: mainnetCheckpoint,
        finalizedCheckpoint: mainnetCheckpoint,
        latestCheckpoint: mainnetCheckpoint,
      },
      {
        chainName: "optimism",
        chainId: 10,
        safeCheckpoint: optimismCheckpoint,
        finalizedCheckpoint: optimismCheckpoint,
        latestCheckpoint: optimismCheckpoint,
      },
    ]),
  );

  await finalizeMultichain(database.userQB, {
    tables: [],
    checkpoint: finalizedCheckpoint,
    namespaceBuild: { schema: "public", viewsSchema: undefined },
  });

  const checkpoints = await database.userQB.wrap((db) =>
    db.select().from(checkpointTable).orderBy(checkpointTable.chainId),
  );

  expect(checkpoints).toStrictEqual([
    {
      chainName: "mainnet",
      chainId: 1,
      safeCheckpoint: finalizedCheckpoint,
      latestCheckpoint: mainnetCheckpoint,
      finalizedCheckpoint,
    },
    {
      chainName: "optimism",
      chainId: 10,
      safeCheckpoint: optimismCheckpoint,
      latestCheckpoint: optimismCheckpoint,
      finalizedCheckpoint: optimismCheckpoint,
    },
  ]);
});

async function getUserIndexNames(
  database: Database,
  namespace: string,
  tableName: string,
) {
  const rows = await database.userQB.wrap((tx) =>
    tx
      .select({ name: sql<string>`indexname`.as("name") })
      .from(sql`pg_indexes`)
      .where(
        and(eq(sql`schemaname`, namespace), eq(sql`tablename`, tableName)),
      ),
  );
  return rows.map((r) => r.name);
}

test("realtime block transactions reuse one live query temp table per Postgres connection", async (t) => {
  const { database } = await setupDatabaseServices({
    schemaBuild: { schema: { account } },
  });

  if (database.driver.dialect !== "postgres") {
    t.skip();
    return;
  }

  await database.userQB.wrap((db) =>
    db.insert(getPonderCheckpointTable()).values({
      chainName: "mainnet",
      chainId: 1,
      safeCheckpoint: createCheckpoint({ chainId: 1n, blockNumber: 0n }),
      finalizedCheckpoint: createCheckpoint({ chainId: 1n, blockNumber: 0n }),
      latestCheckpoint: createCheckpoint({ chainId: 1n, blockNumber: 0n }),
    }),
  );

  await createLiveQueryTriggers(database.userQB, {
    tables: [account],
    namespaceBuild: { schema: "public", viewsSchema: undefined },
  });

  const channel = getLiveQueryChannelName("public");
  const notifications: string[] = [];
  const listener = await database.driver.admin.connect();
  listener.on("notification", (notification) => {
    if (notification.payload !== undefined) {
      notifications.push(notification.payload);
    }
  });
  await listener.query(`LISTEN "${channel}"`);

  // Use one connection for every block, like the user pool does in realtime.
  const client = await database.driver.user.connect();
  const qb = createQB(drizzleNodePg(client, { casing: "snake_case" }), {
    common: context.common,
  });

  // Same statements as the realtime block transaction in the runtimes.
  const blockTransaction = async ({
    address,
    commit = true,
  }: {
    address?: Hex;
    commit?: boolean;
  }) => {
    await qb.transaction(async (tx) => {
      await prepareLiveQueryTempTable(tx);

      if (address !== undefined) {
        await tx.wrap((tx) =>
          tx.insert(account).values({ address, balance: 1n }),
        );
      }

      await tx.wrap((tx) =>
        tx
          .update(getPonderCheckpointTable())
          .set({
            latestCheckpoint: createCheckpoint({
              chainId: 1n,
              blockNumber: 1n,
            }),
          })
          .where(eq(getPonderCheckpointTable().chainName, "mainnet")),
      );

      await parkLiveQueryTempTable(tx);

      if (commit === false) {
        throw new NonRetryableUserError("simulated block failure");
      }
    });
  };

  const tempTableOids = async () => {
    const { rows } = await client.query<{ oid: string }>(
      `SELECT c.oid::text AS oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname LIKE 'pg_temp%' AND c.relkind = 'r'`,
    );
    return rows.map((row) => row.oid);
  };

  const waitForNotifications = async (count: number) => {
    for (let i = 0; i < 50 && notifications.length < count; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  try {
    // Block that writes to `account`.
    await blockTransaction({ address: `0x${"1".repeat(40)}` });
    await waitForNotifications(1);
    const oidsAfterFirstBlock = await tempTableOids();

    // Finalize updates `_ponder_checkpoint` outside of a block transaction.
    await finalizeMultichain(qb, {
      checkpoint: createCheckpoint({ chainId: 1n, blockNumber: 0n }),
      tables: [account],
      namespaceBuild: { schema: "public", viewsSchema: undefined },
    });

    // Block that fails after writing to `account`.
    await expect(
      blockTransaction({ address: `0x${"2".repeat(40)}`, commit: false }),
    ).rejects.toThrow();

    // Block that doesn't write to any indexed table.
    await blockTransaction({});
    await waitForNotifications(2);
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(notifications).toStrictEqual(['["account"]', "[]"]);
    expect(oidsAfterFirstBlock).toHaveLength(1);
    expect(await tempTableOids()).toStrictEqual(oidsAfterFirstBlock);
  } finally {
    client.release();
    await listener.query(`UNLISTEN "${channel}"`);
    listener.release();
  }
});
