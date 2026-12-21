import { Rng } from "./random.js";

/** Everything about a simulation. Each section below `faults` is an {@link Element}. */
export type Plan = {
  /** Seed of the blocks of the chains and of the indexing functions. */
  seed: string;
  /** Virtual time (unix ms) when the first app starts. */
  startTime: number;
  /** Virtual ms that the simulation runs after `startTime`. */
  duration: number;
  /** Virtual ms after `startTime` when the chains stop mining. */
  mineUntil: number;
  chains: ChainPlan[];
  /** Variants of the app. Every variant uses the same database. */
  apps: AppPlan[];
  faults: Fault[];
  /** Runs of the apps, one after the other. */
  runs: RunPlan[];
  transport: TransportPlan;
  database: DatabasePlan;
  scheduler: SchedulerPlan;
};

export type Element =
  | "chains"
  | "apps"
  | "faults"
  | "runs"
  | "transport"
  | "database"
  | "scheduler";

export const ELEMENTS: readonly Element[] = [
  "chains",
  "apps",
  "faults",
  "runs",
  "transport",
  "database",
  "scheduler",
];

export type ChainPlan = {
  id: number;
  name: string;
  /** Seconds between blocks, which can be a fraction of a second. */
  blockTime: number;
  /** `startTime` is `1 + phase` block times after the last historical block, `0 <= phase < 1`. */
  phase: number;
  /** Blocks that exist when the first app starts. */
  historicalBlocks: number;
  /**
   * Transaction counts. Each block has a count picked at random from the
   * list, so `[0, 10, 10]` gives two in three blocks 10 transactions.
   */
  activity: number[];
  /** Probability that mining a block reorgs the latest blocks first. */
  reorgRate: number;
  /** Maximum depth of a reorg, in blocks. */
  maxReorgDepth: number;
  /** `reorgWindow` in the config, in seconds. */
  reorgWindow: number;
};

export type TransportPlan = {
  seed: string;
  chains: { [chainName: string]: ChainTransportPlan };
};

export type ChainTransportPlan = {
  /** `pollingInterval` in the config. */
  pollingInterval: number;
  /** Subscribe to new heads with `eth_subscribe`, instead of polling. */
  subscribe: boolean;
  /** `cacheRpcRequests` in the config. */
  cacheRpcRequests: boolean;
  /** `ethGetLogsBlockRange` in the config. */
  ethGetLogsBlockRange: number | null;
  rpcs: RpcPlan[];
};

export type RpcPlan = {
  /** Latency (ms) of a request is drawn from [min, max]. */
  latency: { min: number; max: number };
  /** Extra latency (ms) per 100 results, such as logs or transactions. */
  latencyPerResult: number;
  /** Probability that a request fails with a transient error. */
  errorRate: number;
  /**
   * Periods (ms since the start of the simulation) in which a request fails
   * with HTTP 503 after half its latency, with probability `errorRate`.
   */
  outages: { from: number; to: number; errorRate: number }[];
  /** Requests in each second over this limit fail with HTTP 429. */
  rateLimit: number | null;
  /** Limits of `eth_getLogs` requests. A request over a limit fails. */
  getLogs: {
    maxBlocks: number | null;
    maxLogs: number | null;
    /** The error suggests a block range under the limits. */
    suggestsRange: boolean;
  };
  /** How long (ms) the provider takes to see a new block. */
  lag: number;
  /** Supports `eth_getBlockReceipts`. */
  blockReceipts: boolean;
  /** Probability that a subscription drops a new head notification. */
  dropRate: number;
  /** Probability per notification that the subscription disconnects. */
  disconnectRate: number;
};

export type DatabasePlan = {
  seed: string;
  /** `poolConfig.max` in the config. */
  poolMax: number;
  /** Probability that a transaction fails and rolls back instead of committing. */
  transactionErrorRate: number;
  /** Latency (ms) of a statement is drawn from [min, max]. */
  latency: { min: number; max: number };
};

export type SchedulerPlan = {
  seed: string;
  /** Probability that the clock jumps before a task. */
  jumpRate: number;
  /** Durations (ms) of the jumps. */
  jumps: number[];
};

/** An error injected by the simulation. */
export type Fault =
  | {
      /** The indexing function of `event` fails at or after `onBlock`. */
      kind: "indexing";
      app?: string;
      error:
        | "throw-error"
        | "unique-constraint"
        | "not-null-constraint"
        | "record-not-found"
        | "raw-sql-error"
        | "raw-sql-unique-constraint"
        | "bigint-serialization"
        | "setup-error";
      /** Event name, e.g. `"Token:Transfer"` (ignored for `"setup-error"`). */
      event?: string;
      onBlock?: number;
      message?: string;
      causeMessage?: string;
    }
  | {
      /** Requests to the matching providers fail. */
      kind: "rpc";
      chain?: string;
      rpcIndex?: number;
      error: "http-error" | "rpc-error" | "network-error" | "wrong-chain-id";
      status?: number;
      body?: string;
      code?: number;
      message?: string;
      chainId?: number;
      method?: string;
      /** Only once the app is ready. */
      afterReady?: boolean;
    }
  | {
      /** Statements of the matching database role fail. */
      kind: "db";
      error: "unreachable" | "permanent-error" | "transient";
      message?: string;
      role?: "admin" | "user" | "readonly" | "sync";
      afterReady?: boolean;
      /** `transient`: the first matching statement that fails, from 1. */
      hit?: number;
      /** `transient`: how many matching statements fail. */
      count?: number;
    }
  | {
      /** The `hit`th call of `tripwire(site)` in Ponder fails, dies, or hangs. */
      kind: "tripwire";
      run?: number;
      site: string;
      hit?: number;
      /** Exact match on the info of the site, e.g. `{ chain: "mainnet" }`. */
      match?: Record<string, unknown>;
      action: "fail" | "die" | "hang";
      message?: string;
      causeMessage?: string;
    };

export type IndexingFault = Extract<Fault, { kind: "indexing" }>;
export type RpcFault = Extract<Fault, { kind: "rpc" }>;
export type DbFault = Extract<Fault, { kind: "db" }>;
export type TripwireFault = Extract<Fault, { kind: "tripwire" }>;

export type AddressPlan =
  | { kind: "single"; token: number }
  | { kind: "list"; tokens: number[] }
  | {
      kind: "factory";
      event: "PoolCreated" | "Deployed";
      filterAddress: boolean;
      /** `startBlock` of the factory, for child addresses. */
      startBlock: number | undefined;
    };

/** A block range, relative to the chain: block numbers. */
export type RangePlan = {
  startBlock: number | undefined;
  endBlock: number | undefined;
};

export type ContractPlan = {
  name: string;
  kind: "token" | "pool" | "factory";
  /** Event names with indexing functions. */
  events: string[];
  chains: {
    [chainName: string]: RangePlan & {
      address: AddressPlan;
      /** `filter` of the contract, on `Transfer` and `Approval`. */
      filter: "none" | "from-zero" | "to-list" | "multiple";
      includeTransactionReceipts: boolean;
      includeCallTraces: boolean;
    };
  };
  /** Function names with call trace indexing functions. */
  functions: string[];
  setup: boolean;
};

export type AccountPlan = {
  name: string;
  /** Index into `EOAS`, or `dead`. */
  address: number | "dead";
  chains: {
    [chainName: string]: RangePlan & { includeTransactionReceipts: boolean };
  };
  events: (
    "transaction:from" | "transaction:to" | "transfer:from" | "transfer:to"
  )[];
};

export type BlockSourcePlan = {
  name: string;
  chains: { [chainName: string]: RangePlan & { interval: number } };
};

export type AppPlan = {
  id: string;
  ordering: "omnichain" | "multichain";
  /** Chains of the app, a subset of the plan's chains. */
  chains: string[];
  contracts: ContractPlan[];
  accounts: AccountPlan[];
  blocks: BlockSourcePlan[];
  /** Behavior of the indexing functions. */
  indexing: {
    /** Probability per event of each `context.db` operation. */
    dbRate: number;
    /** Probability per event of a `context.client` request. */
    clientRate: number;
    /** Probability per event of reading each event field group. */
    fieldRate: number;
    /** Use raw SQL in the indexing functions. */
    sql: boolean;
    /** Probability per event that the indexing function writes nothing. */
    skipRate: number;
  };
};

/** A run starts an app when the previous run stops, and stops it at `stopAt`. */
export type RunPlan = {
  /** Index into `apps`. */
  app: number;
  /** Virtual ms after `startTime`. */
  stopAt: number;
  /**
   * - `"graceful"`: interrupts the app and closes its scope.
   * - `"kill"`: fails DB statements and interrupts immediately, which leaves
   *   the schema locked.
   */
  stop: "graceful" | "kill";
  /** Postgres schema, `apps[app].id` by default. */
  schema?: string;
  /** The app must exit early with a non-zero code. */
  expectError?: boolean;
  /** The shutdown grace period must expire. */
  expectShutdownTimeout?: boolean;
};

/** A plan file: {@link makePlan} generates every missing field from the seed. */
export type PartialPlan = {
  seed?: string;
  startTime?: number;
  duration?: number;
  mineUntil?: number;
  chains?: Partial<ChainPlan>[];
  apps?: (Partial<Omit<AppPlan, "indexing">> & {
    indexing?: Partial<AppPlan["indexing"]>;
  })[];
  faults?: Fault[];
  runs?: Partial<RunPlan>[];
  transport?: {
    seed?: string;
    chains?: {
      [chainName: string]: Partial<Omit<ChainTransportPlan, "rpcs">> & {
        rpcs?: PartialRpcPlan[];
      };
    };
  };
  database?: Partial<DatabasePlan>;
  scheduler?: Partial<SchedulerPlan>;
};

type PartialRpcPlan = Partial<Omit<RpcPlan, "getLogs">> & {
  getLogs?: Partial<RpcPlan["getLogs"]>;
};

const CHAIN_IDS = [1, 10, 8453, 42161] as const;
const CHAIN_NAMES = ["mainnet", "optimism", "base", "arbitrum"] as const;

/** Random draws keyed by the path of each field, so pinning one changes no other. */
class Draws {
  constructor(
    readonly seed: string,
    readonly path = "",
  ) {}
  at(key: string | number) {
    return new Draws(this.seed, `${this.path}/${key}`);
  }
  rng(key: string) {
    return new Rng(this.seed, `${this.path}/${key}`);
  }
  /** `given[key]`, or a value made with the draws of `key`. */
  fill<P extends object>(given: P) {
    return <K extends keyof P & string>(
      key: K,
      make: (r: Rng) => Exclude<P[K], undefined>,
    ): Exclude<P[K], undefined> =>
      given[key] === undefined
        ? make(this.rng(key))
        : (given[key] as Exclude<P[K], undefined>);
  }
}

/** Build a plan from `seed`, keeping every field of `given`. */
export const makePlan = (seed: string, given: PartialPlan = {}): Plan => {
  const d = new Draws(given.seed ?? seed);
  const f = d.fill(given);
  const startTime = f(
    "startTime",
    (r) => Date.UTC(2025, 0, 1) + r.int(0, 1_000) * 3_600_000,
  );
  const duration = f("duration", (r) => r.int(60, 600) * 1_000);
  const mineUntil = f("mineUntil", () => duration);

  const chains = (
    given.chains ??
    Array.from(
      {
        length: d.rng("chainCount").weighted([
          [1, 3],
          [2, 3],
          [3, 2],
          [4, 2],
        ] as const),
      },
      () => ({}),
    )
  ).map((chain, i) => makeChain(d.at(`chain:${i}`), i, chain));

  const apps = (
    given.apps ??
    Array.from(
      {
        length: d.rng("appCount").weighted([
          [1, 3],
          [2, 2],
          [3, 1],
        ] as const),
      },
      () => ({}),
    )
  ).map((app, i) => makeApp(d.at(`app:${i}`), i, chains, mineUntil, app));

  const plan = {
    seed: d.seed,
    startTime,
    duration,
    mineUntil,
    chains,
    apps,
    faults: given.faults ?? [],
  };
  return {
    ...plan,
    runs: makeRuns(d.at("runs"), plan, given.runs),
    transport: makeTransport(`${d.seed}/transport`, plan, given.transport),
    database: makeDatabase(`${d.seed}/database`, given.database),
    scheduler: makeScheduler(`${d.seed}/scheduler`, given.scheduler),
  };
};

const makeChain = (
  d: Draws,
  i: number,
  given: Partial<ChainPlan>,
): ChainPlan => {
  const f = d.fill(given);
  const blockTime = f("blockTime", (r) => r.pick([1, 2, 2, 12, 12, 5]));
  const historicalBlocks = f("historicalBlocks", (r) => r.int(20, 600));
  const reorgWindow = f("reorgWindow", (r) => r.pick([0, 30, 60, 180]));
  const maxReorgDepth = f("maxReorgDepth", () =>
    Math.max(0, Math.min(6, Math.floor(reorgWindow / blockTime) - 1)),
  );
  return {
    id: f("id", () => CHAIN_IDS[i]!),
    name: f("name", () => CHAIN_NAMES[i]!),
    blockTime,
    phase: f("phase", (r) => r.int(0, 99) / 100),
    historicalBlocks,
    activity: f("activity", (r) => {
      const max = r.pick([3, 8, 16]);
      return Array.from({ length: 8 }, () => r.int(0, max));
    }),
    reorgRate: f("reorgRate", (r) =>
      maxReorgDepth === 0 ? 0 : r.pick([0, 0.02, 0.05, 0.15]),
    ),
    maxReorgDepth,
    reorgWindow,
  };
};

/** The time (unix ms) when `chain` mines block `number`. */
export const getBlockTime = (
  chain: ChainPlan,
  startTime: number,
  number: number,
) => {
  const phase = chain.phase - Math.floor(chain.phase);
  const genesis = Math.floor(
    startTime / 1_000 - (chain.historicalBlocks + phase) * chain.blockTime,
  );
  return Math.round((genesis + number * chain.blockTime) * 1_000);
};

/** The number of the last block that `chain` mines in the simulation. */
export const getLastBlock = (chain: ChainPlan, mineUntil: number) =>
  chain.historicalBlocks + Math.floor(mineUntil / 1_000 / chain.blockTime) - 1;

const makeRange = (r: Rng, chain: ChainPlan, mineUntil: number): RangePlan => {
  const total = getLastBlock(chain, mineUntil) + 1;
  const startBlock = r.weighted([
    [undefined, 1],
    [r.int(0, chain.historicalBlocks - 1), 3],
    // Note: Starts in the live range.
    [r.int(chain.historicalBlocks, total - 1), 1],
  ] as const);
  const endBlock = r.weighted([
    [undefined, 4],
    [
      Math.min(total - 1, (startBlock ?? 0) + r.int(0, chain.historicalBlocks)),
      1,
    ],
  ] as const);
  return { startBlock, endBlock };
};

const makeApp = (
  d: Draws,
  i: number,
  allChains: ChainPlan[],
  mineUntil: number,
  given: NonNullable<PartialPlan["apps"]>[number],
): AppPlan => {
  const f = d.fill(given);
  // Note: Given sources decide the chains of the app.
  const chainNames = f("chains", (r) =>
    given.contracts !== undefined
      ? allChains
          .filter((c) => given.contracts!.some((x) => c.name in x.chains))
          .map((c) => c.name)
      : r.subset(allChains, 1).map((c) => c.name),
  );
  const chains = allChains.filter((c) => chainNames.includes(c.name));
  const forChains = <T>(r: Rng, make: (chain: ChainPlan, r: Rng) => T) =>
    Object.fromEntries(
      r.subset(chains, 1).map((chain) => [chain.name, make(chain, r)]),
    );
  const fi = d.at("indexing").fill(given.indexing ?? {});

  return {
    id: f("id", () => `app${i}`),
    ordering: f("ordering", (r) =>
      r.pick(["omnichain", "multichain"] as const),
    ),
    chains: chainNames,
    contracts: f("contracts", (r) =>
      r
        .subset(["token", "pool", "factory"] as const, 1)
        .map((kind) => makeContract(r, kind, forChains, mineUntil)),
    ),
    accounts: f("accounts", (r) =>
      r.bool(0.5)
        ? [
            {
              name: "Account",
              address: r.bool(0.8) ? r.int(0, 7) : "dead",
              chains: forChains(r, (chain, r) => ({
                ...makeRange(r, chain, mineUntil),
                includeTransactionReceipts: r.bool(0.3),
              })),
              events: r.subset(
                [
                  "transaction:from",
                  "transaction:to",
                  "transfer:from",
                  "transfer:to",
                ] as const,
                1,
              ),
            },
          ]
        : [],
    ),
    blocks: f("blocks", (r) =>
      r.bool(0.5)
        ? [
            {
              name: "Blocks",
              chains: forChains(r, (chain, r) => ({
                ...makeRange(r, chain, mineUntil),
                interval: r.pick([1, 1, 5, 25]),
              })),
            },
          ]
        : [],
    ),
    indexing: {
      dbRate: fi("dbRate", (r) => r.pick([0.2, 0.5, 0.9])),
      clientRate: fi("clientRate", (r) => r.pick([0, 0.05, 0.3])),
      fieldRate: fi("fieldRate", (r) => r.pick([0.05, 0.3])),
      sql: fi("sql", (r) => r.bool(0.3)),
      skipRate: fi("skipRate", (r) => r.pick([0, 0, 0.3])),
    },
  };
};

const makeContract = (
  r: Rng,
  kind: ContractPlan["kind"],
  forChains: <T>(
    r: Rng,
    make: (chain: ChainPlan, r: Rng) => T,
  ) => { [chainName: string]: T },
  mineUntil: number,
): ContractPlan => {
  const events = {
    token: ["Transfer", "Approval", "Memo"],
    pool: ["Swap", "Sync"],
    factory: ["PoolCreated", "Deployed"],
  }[kind];
  const functions = {
    token: ["transfer", "approve", "memo"],
    pool: ["swap"],
    factory: ["createPool"],
  }[kind];
  const includeCallTraces = r.bool(0.4);
  return {
    name: { token: "Token", pool: "Pool", factory: "Factory" }[kind],
    kind,
    events: r.subset(events, 1),
    chains: forChains(r, (chain, r) => {
      const config: ContractPlan["chains"][string] = {
        ...makeRange(r, chain, mineUntil),
        address:
          kind === "pool"
            ? {
                kind: "factory",
                event: r.pick(["PoolCreated", "Deployed"] as const),
                filterAddress: r.bool(0.8),
                startBlock: r.bool(0.3)
                  ? r.int(0, chain.historicalBlocks)
                  : undefined,
              }
            : kind === "factory"
              ? { kind: "single", token: 0 }
              : r.bool()
                ? { kind: "single", token: r.int(0, 2) }
                : { kind: "list", tokens: r.subset([0, 1, 2], 1) },
        filter:
          kind === "token"
            ? r.pick([
                "none",
                "none",
                "from-zero",
                "to-list",
                "multiple",
              ] as const)
            : "none",
        includeTransactionReceipts: r.bool(0.3),
        includeCallTraces,
      };
      // Note: A contract can't start before the factory of its addresses.
      if (
        config.address.kind === "factory" &&
        config.address.startBlock !== undefined &&
        (config.startBlock ?? 0) < config.address.startBlock
      ) {
        config.startBlock = config.address.startBlock;
        if (
          config.endBlock !== undefined &&
          config.endBlock < config.startBlock
        ) {
          config.endBlock = config.startBlock;
        }
      }
      return config;
    }),
    functions: includeCallTraces ? r.subset(functions, 1) : [],
    setup: r.bool(0.3),
  };
};

const makeRuns = (
  d: Draws,
  plan: Pick<Plan, "duration" | "apps">,
  given: Partial<RunPlan>[] | undefined,
): RunPlan[] => {
  if (given !== undefined) {
    return given.map((run) => ({
      app: 0,
      stopAt: plan.duration,
      stop: "graceful",
      ...run,
    }));
  }
  const r = d.rng("runs");
  const count = r.weighted([
    [1, 3],
    [2, 3],
    [3, 2],
    [4, 1],
  ] as const);
  const stops = Array.from({ length: count - 1 }, (_, i) =>
    // Occasionally stop/kill in the first few seconds to exercise mid-backfill restarts.
    i === 0 && r.bool(0.3)
      ? r.int(1, Math.min(5, plan.duration / 1_000 - 1))
      : r.int(1, plan.duration / 1_000 - 1),
  ).sort((a, b) => a - b);
  return Array.from({ length: count }, (_, i) => ({
    // Note: Restarts often use the same app, which resumes from the cache
    // and crash recovery checkpoint.
    app: i === 0 || r.bool(0.6) ? 0 : r.int(0, plan.apps.length - 1),
    stopAt: i === count - 1 ? plan.duration : stops[i]! * 1_000,
    stop: i < count - 1 && r.bool(0.3) ? "kill" : "graceful",
  }));
};

const makeTransport = (
  seed: string,
  plan: Pick<Plan, "chains" | "duration" | "mineUntil">,
  given: PartialPlan["transport"] = {},
): TransportPlan => {
  const d = new Draws(given.seed ?? seed);
  return {
    seed: d.seed,
    chains: Object.fromEntries(
      plan.chains.map((chain) => {
        const g = given.chains?.[chain.name] ?? {};
        const dc = d.at(chain.name);
        const f = dc.fill(g);
        const subscribe = f("subscribe", (r) => r.bool(0.4));
        // Note: Providers that lag differently fail block fetches (open bug).
        const lag = dc.rng("lag").pick([0, 0, 200, 1_500, 5_000]);
        // Note: No block after `mineUntil` replaces a dropped head.
        const noDrops = subscribe && plan.mineUntil < plan.duration;
        const rpcSpecs =
          g.rpcs ??
          Array.from(
            {
              length: dc.rng("rpcCount").weighted([
                [1, 5],
                [2, 3],
                [3, 1],
              ] as const),
            },
            () => ({}),
          );
        const rpcs = rpcSpecs.map((rpc, j) =>
          makeRpc(
            dc.at(`rpc:${j}`),
            rpc,
            noDrops,
            lag,
            j === 0 && rpcSpecs.length >= 2 ? plan.mineUntil : undefined,
          ),
        );
        // Note: With `ethGetLogsBlockRange`, Ponder doesn't split a range that
        // a provider rejects, so it is within the limits of every provider.
        const hasLogLimit = rpcs.some((rpc) => rpc.getLogs.maxLogs !== null);
        const maxBlocks = Math.min(
          ...rpcs.map((rpc) => rpc.getLogs.maxBlocks ?? 1_000),
        );
        const transport: ChainTransportPlan = {
          pollingInterval: f("pollingInterval", (r) =>
            r.pick([250, 1_000, 2_000]),
          ),
          subscribe,
          cacheRpcRequests: f("cacheRpcRequests", (r) => r.bool(0.85)),
          ethGetLogsBlockRange: f("ethGetLogsBlockRange", (r) =>
            hasLogLimit === false && r.bool(0.15) ? r.int(1, maxBlocks) : null,
          ),
          rpcs,
        };
        return [chain.name, transport];
      }),
    ),
  };
};

const makeRpc = (
  d: Draws,
  given: PartialRpcPlan,
  noDrops: boolean,
  lag: number,
  failoverWindowMs?: number,
): RpcPlan => {
  const f = d.fill(given);
  const fg = d.at("getLogs").fill(given.getLogs ?? {});
  return {
    latency: f("latency", (r) => {
      const min = r.int(5, 150);
      return { min, max: min + r.int(0, 400) };
    }),
    latencyPerResult: f("latencyPerResult", (r) => r.pick([0, 1, 10])),
    errorRate: f("errorRate", (r) => r.pick([0, 0, 0.01, 0.05, 0.15])),
    outages: f("outages", (r) => {
      if (
        failoverWindowMs === undefined ||
        failoverWindowMs < 20_000 ||
        r.bool(0.35) === false
      ) {
        return [];
      }
      const from = r.int(2, Math.floor(failoverWindowMs / 1_000) - 10) * 1_000;
      const len = r.int(5, 20) * 1_000;
      return [{ from, to: from + len, errorRate: r.pick([0.5, 1]) }];
    }),
    rateLimit: f("rateLimit", (r) => r.pick([null, null, 10, 25, 100])),
    getLogs: {
      maxBlocks: fg("maxBlocks", (r) => r.pick([null, null, 5, 50, 1_000])),
      maxLogs: fg("maxLogs", (r) => r.pick([null, null, 20, 200])),
      suggestsRange: fg("suggestsRange", (r) => r.bool()),
    },
    lag: f("lag", () => lag),
    blockReceipts: f("blockReceipts", (r) => r.bool(0.7)),
    dropRate: f("dropRate", (r) => (noDrops ? 0 : r.pick([0, 0.05, 0.3]))),
    disconnectRate: f("disconnectRate", (r) =>
      noDrops ? 0 : r.pick([0, 0.01, 0.05]),
    ),
  };
};

const makeDatabase = (
  seed: string,
  given: Partial<DatabasePlan> = {},
): DatabasePlan => {
  const d = new Draws(given.seed ?? seed);
  const f = d.fill(given);
  return {
    seed: d.seed,
    poolMax: f("poolMax", (r) => r.pick([8, 14, 30])),
    // Note: Transaction errors reorder events on retry (open bug).
    transactionErrorRate: f("transactionErrorRate", () => 0),
    latency: f("latency", (r) => ({ min: 0, max: r.pick([1, 5, 20]) })),
  };
};

const makeScheduler = (
  seed: string,
  given: Partial<SchedulerPlan> = {},
): SchedulerPlan => {
  const d = new Draws(given.seed ?? seed);
  const f = d.fill(given);
  return {
    seed: d.seed,
    jumpRate: f("jumpRate", (r) => r.pick([0, 0.001, 0.01])),
    jumps: f("jumps", () => [1, 10, 100, 1_000]),
  };
};

/** Elements of `plan` that fuzzing can regenerate without changing its faults. */
export const getFuzzableElements = (plan: Plan): Element[] => {
  const elements: Element[] = ["scheduler"];
  // Note: `transient` counts statements, whose order depends on the transport.
  if (
    plan.faults.some((f) => f.kind === "db" && f.error === "transient") ===
    false
  ) {
    elements.push("transport");
  }
  if (plan.faults.some((f) => f.kind === "db") === false) {
    elements.push("database");
  }
  if (
    plan.faults.length === 0 &&
    plan.runs.every(
      (run) =>
        run.schema === undefined &&
        run.expectError === undefined &&
        run.expectShutdownTimeout === undefined,
    )
  ) {
    elements.push("runs");
  }
  return elements;
};

/** Regenerate `elements` of `plan` from `seed`. */
export const fuzzPlan = (
  plan: Plan,
  seed: string,
  elements: readonly Element[],
): Plan => {
  const fuzzed = { ...plan };
  for (const element of elements) {
    const elementSeed = `${seed}/${element}`;
    switch (element) {
      case "transport": {
        const transport = makeTransport(elementSeed, plan);
        for (const fault of plan.faults) {
          if (fault.kind !== "rpc") continue;
          for (const chain of plan.chains) {
            if (fault.chain === undefined || fault.chain === chain.name) {
              transport.chains[chain.name] = plan.transport.chains[chain.name]!;
            }
          }
        }
        fuzzed.transport = transport;
        break;
      }
      case "database":
        fuzzed.database = makeDatabase(elementSeed);
        break;
      case "scheduler":
        fuzzed.scheduler = makeScheduler(elementSeed);
        break;
      case "runs":
        fuzzed.runs = fuzzRuns(new Rng(elementSeed), plan);
        break;
      default:
        throw new Error(`Element "${element}" can't be fuzzed`);
    }
  }
  return fuzzed;
};

/** Restart or kill one run of `plan` while the chains still mine. */
const fuzzRuns = (r: Rng, plan: Plan): RunPlan[] => {
  const i = r.int(0, plan.runs.length - 1);
  const run = plan.runs[i]!;
  const from = Math.ceil((i === 0 ? 0 : plan.runs[i - 1]!.stopAt) / 1_000) + 1;
  const to = Math.floor(Math.min(run.stopAt, plan.mineUntil) / 1_000) - 1;
  if (to < from) return plan.runs;
  const stopSec =
    i === 0 && r.bool(0.3)
      ? r.int(from, Math.min(to, from + 4))
      : r.int(from, to);
  return plan.runs.toSpliced(i, 0, {
    app: run.app,
    stopAt: stopSec * 1_000,
    stop: r.pick(["graceful", "kill"] as const),
  });
};

/**
 * Clean-backfill reference plan for `plan`: zeroes every non-affecting
 * execution parameter (reorgs, faults, RPC/DB latency & errors, WS, clock
 * jumps, restarts) and runs only the last run's app as a single backfill over
 * the surviving canonical blocks.
 */
export const makeCleanPlan = (
  plan: Plan,
  blockCounts: { [chainName: string]: number },
): Plan => {
  const last = plan.runs[plan.runs.length - 1]!;
  const duration = 60_000;
  return {
    ...plan,
    duration,
    mineUntil: 0,
    faults: [],
    chains: plan.chains.map((chain) => ({
      ...chain,
      historicalBlocks: blockCounts[chain.name] ?? chain.historicalBlocks,
      reorgRate: 0,
      maxReorgDepth: 0,
      reorgWindow: 0,
    })),
    runs: [
      {
        app: last.app,
        stopAt: duration,
        stop: "graceful",
        ...(last.schema !== undefined ? { schema: last.schema } : {}),
      },
    ],
    transport: {
      seed: `${plan.seed}/clean-transport`,
      chains: Object.fromEntries(
        plan.chains.map((chain) => [
          chain.name,
          {
            pollingInterval: 1_000,
            subscribe: false,
            cacheRpcRequests: true,
            ethGetLogsBlockRange: null,
            rpcs: [
              {
                latency: { min: 0, max: 0 },
                latencyPerResult: 0,
                errorRate: 0,
                outages: [],
                rateLimit: null,
                getLogs: {
                  maxBlocks: null,
                  maxLogs: null,
                  suggestsRange: false,
                },
                lag: 0,
                blockReceipts: true,
                dropRate: 0,
                disconnectRate: 0,
              },
            ],
          },
        ]),
      ),
    },
    database: {
      seed: `${plan.seed}/clean-database`,
      poolMax: 30,
      transactionErrorRate: 0,
      latency: { min: 0, max: 0 },
    },
    scheduler: {
      seed: `${plan.seed}/clean-scheduler`,
      jumpRate: 0,
      jumps: [1],
    },
  };
};
