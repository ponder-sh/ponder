import { TimeoutError } from "viem";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { context, setupAnvil, setupCommon } from "@/_test/setup.js";
import { simulateBlock } from "@/_test/simulate.js";
import { getChain } from "@/_test/utils.js";
import { createRpc, sanitizeLogTopics } from "./index.js";

beforeEach(setupCommon);
beforeEach(setupAnvil);

test("createRpc()", async () => {
  const chain = getChain();
  const rpc = createRpc({
    common: context.common,
    chain,
  });

  await rpc.request({ method: "eth_blockNumber" });
});

test("createRpc() handles rate limiting", async () => {
  const chain = getChain();
  const rpc = createRpc({
    common: context.common,
    chain,
  });

  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    new Response(JSON.stringify({ message: "Too Many Requests" }), {
      status: 429,
      statusText: "Too Many Requests",
      headers: { "Content-Type": "application/json" },
    }),
  );

  await rpc.request({ method: "eth_blockNumber" });
});

test("createRpc() retry BlockNotFoundError", async () => {
  const chain = getChain();
  const rpc = createRpc({
    common: context.common,
    chain,
  });

  await simulateBlock();

  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    new Response(JSON.stringify({ jsonrpc: "2.0", result: null, id: 1 })),
  );

  const block = await rpc.request(
    { method: "eth_getBlockByNumber", params: ["0x1", true] },
    {
      retryNullBlockRequest: true,
    },
  );

  expect(block).not.toBeNull();
});

test("https://github.com/ponder-sh/ponder/pull/2143", async () => {
  const chain = getChain();
  const rpc = createRpc({
    common: context.common,
    chain,
  });

  let now = Date.now();
  const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
  onTestFinished(() => {
    dateSpy.mockRestore();
  });

  for (let i = 0; i < 10; i++) {
    for (let j = 0; j < 20; j++) {
      await rpc.request({ method: "eth_blockNumber" });
    }
    now += 1000;
  }

  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    new Response(JSON.stringify({ message: "Too Many Requests" }), {
      status: 429,
      statusText: "Too Many Requests",
      headers: { "Content-Type": "application/json" },
    }),
  );

  await rpc.request({ method: "eth_blockNumber" });
});

const providerUrls = {
  A: "http://127.0.0.1:18545/",
  B: "http://127.0.0.1:18546/",
  C: "http://127.0.0.1:18547/",
};
type Provider = keyof typeof providerUrls;

const rpcResult = (result: unknown) =>
  Response.json({ jsonrpc: "2.0", id: 1, result });

const httpRateLimit = () =>
  Response.json({ message: "Too Many Requests" }, { status: 429 });

async function withRpcProviders(
  options: { thirdProvider?: boolean; providerBLatency?: number },
  run: (fixture: {
    rpc: ReturnType<typeof createRpc>;
    requests: Provider[];
    responses: Partial<
      Record<Provider, (request: Request) => Response | Promise<Response>>
    >;
    requestBlockNumber: () => Promise<string>;
    drive: <T>(request: Promise<T>) => Promise<T>;
  }) => Promise<void>,
) {
  const { common } = context;
  const providers: Provider[] = options.thirdProvider
    ? ["A", "B", "C"]
    : ["A", "B"];
  const latencies = { A: 5, B: options.providerBLatency ?? 100, C: 500 };
  const results = { A: "0x1", B: "0x2", C: "0x3" };
  const requests: Provider[] = [];
  const responses: Partial<
    Record<Provider, (request: Request) => Response | Promise<Response>>
  > = {};

  vi.stubEnv("NODE_ENV", "test");
  vi.useFakeTimers({
    toFake: [
      "Date",
      "performance",
      "setTimeout",
      "clearTimeout",
      "setImmediate",
      "clearImmediate",
    ],
  });
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));

  const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
  const fetchMock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (request) => {
      const provider = providers.find(
        (provider) =>
          request instanceof Request && providerUrls[provider] === request.url,
      );
      if (provider === undefined || !(request instanceof Request)) {
        throw new Error(`Unexpected RPC request: ${String(request)}`);
      }

      requests.push(provider);
      await new Promise<void>((resolve) =>
        setTimeout(resolve, latencies[provider]),
      );
      return responses[provider]?.(request) ?? rpcResult(results[provider]);
    });

  try {
    const rpc = createRpc({
      common,
      chain: {
        ...getChain(),
        rpc: providers.map((provider) => providerUrls[provider]),
      },
      concurrency: 1,
    });
    const drive = async <T>(request: Promise<T>) => {
      // Attach a rejection handler before advancing the transport and retry timers.
      const outcome = request.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      await vi.runAllTimersAsync();
      const result = await outcome;
      if ("error" in result) throw result.error;
      return result.value;
    };
    const requestBlockNumber = () =>
      drive(rpc.request({ method: "eth_blockNumber" }));

    for (const [index, provider] of providers.entries()) {
      // Force one sample from each provider, then use latency-based selection.
      random
        .mockReturnValueOnce(0)
        .mockReturnValueOnce((index + 0.5) / providers.length);
      expect(await requestBlockNumber()).toBe(results[provider]);
    }
    expect(requests.splice(0)).toEqual(providers);

    await run({ rpc, requests, responses, requestBlockNumber, drive });
  } finally {
    try {
      await common.shutdown.kill();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      fetchMock.mockRestore();
      random.mockRestore();
      vi.unstubAllEnvs();
    }
  }
}

test("createRpc() fails over when the faster provider persistently returns 429", async () => {
  await withRpcProviders(
    { providerBLatency: 500 },
    async ({ requests, responses, requestBlockNumber }) => {
      responses.A = httpRateLimit;

      const outcome = await Promise.allSettled([requestBlockNumber()]);
      const urls = requests.map((provider) => providerUrls[provider]);
      expect(outcome, `RPC attempts: ${urls.join(", ")}`).toEqual([
        { status: "fulfilled", value: "0x2" },
      ]);
      expect(requests).toEqual(["A", "B"]);
    },
  );
});

test("createRpc() tries a third provider after the two faster providers return 429", async () => {
  await withRpcProviders(
    { thirdProvider: true },
    async ({ requests, responses, requestBlockNumber }) => {
      responses.A = httpRateLimit;
      responses.B = httpRateLimit;

      // A reactivates during the first retry delay and remains faster than B and C.
      await expect(requestBlockNumber()).resolves.toBe("0x3");
      expect(requests).toEqual(["A", "B", "C"]);
    },
  );
});

test("createRpc() can retry an eligible provider after every provider has failed", async () => {
  await withRpcProviders(
    {},
    async ({ requests, responses, requestBlockNumber }) => {
      responses.A = vi
        .fn(() => rpcResult("0x1"))
        .mockImplementationOnce(httpRateLimit);
      responses.B = httpRateLimit;

      await expect(requestBlockNumber()).resolves.toBe("0x1");
      expect(requests).toEqual(["A", "B", "A"]);
    },
  );
});

test("createRpc() starts each request with fresh provider failure history", async () => {
  await withRpcProviders(
    {},
    async ({ requests, responses, requestBlockNumber }) => {
      responses.A = vi
        .fn(() => rpcResult("0x1"))
        .mockImplementationOnce(httpRateLimit);

      await expect(requestBlockNumber()).resolves.toBe("0x2");
      expect(requests.splice(0)).toEqual(["A", "B"]);

      // The timer driver has let A's cooldown expire. A still has the lower score.
      await expect(requestBlockNumber()).resolves.toBe("0x1");
      expect(requests).toEqual(["A"]);
    },
  );
});

test("createRpc() fails over on JSON-RPC error code 429", async () => {
  await withRpcProviders(
    {},
    async ({ requests, responses, requestBlockNumber }) => {
      responses.A = () =>
        Response.json({
          jsonrpc: "2.0",
          id: 1,
          error: { code: 429, message: "Too Many Requests" },
        });

      await expect(requestBlockNumber()).resolves.toBe("0x2");
      expect(requests).toEqual(["A", "B"]);
    },
  );
});

test("createRpc() fails over after an HTTP transport timeout", async () => {
  await withRpcProviders(
    { providerBLatency: 8_000 },
    async ({ requests, responses, requestBlockNumber }) => {
      // Two fast successes keep A's score below B's after the 10-second timeout.
      await expect(requestBlockNumber()).resolves.toBe("0x1");
      expect(requests.splice(0)).toEqual(["A"]);

      const warn = vi.spyOn(context.common.logger, "warn");
      try {
        responses.A = (request) =>
          new Promise<Response>((_, reject) => {
            request.signal.addEventListener(
              "abort",
              () => reject(request.signal.reason),
              { once: true },
            );
          });

        await expect(requestBlockNumber()).resolves.toBe("0x2");
        expect(requests).toEqual(["A", "B"]);
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({
            msg: "Received JSON-RPC error",
            error: expect.any(TimeoutError),
          }),
        );
      } finally {
        warn.mockRestore();
      }
    },
  );
});

test("createRpc() can retry a null block on the same provider", async () => {
  await withRpcProviders({}, async ({ rpc, requests, responses, drive }) => {
    const block = { number: "0x1" };
    responses.A = vi
      .fn(() => rpcResult(block))
      .mockImplementationOnce(() => rpcResult(null));

    await expect(
      drive(
        rpc.request(
          { method: "eth_getBlockByNumber", params: ["0x1", true] },
          { retryNullBlockRequest: true },
        ),
      ),
    ).resolves.toEqual(block);
    expect(requests).toEqual(["A", "A"]);
  });
});

test("createRpc() rejects after ten attempts when all providers keep returning 429", async () => {
  await withRpcProviders(
    {},
    async ({ requests, responses, requestBlockNumber }) => {
      responses.A = httpRateLimit;
      responses.B = httpRateLimit;

      await expect(requestBlockNumber()).rejects.toMatchObject({ status: 429 });
      expect(requests).toHaveLength(10);
      expect(requests.slice(0, 2)).toEqual(["A", "B"]);
    },
  );
});

const topic0 =
  "0x0000000000000000000000000000000000000000000000000000000000000000" as const;
const topic1 =
  "0x1111111111111111111111111111111111111111111111111111111111111111" as const;

test("sanitizeLogTopics removes trailing null values", () => {
  expect(sanitizeLogTopics([topic0, topic1, null, null])).toStrictEqual([
    topic0,
    topic1,
  ]);
});

test("sanitizeLogTopics preserves null wildcards before a topic", () => {
  expect(sanitizeLogTopics([topic0, null, topic1, null])).toStrictEqual([
    topic0,
    null,
    topic1,
  ]);
});

test("sanitizeLogTopics does not mutate the input", () => {
  const topics = [topic0, null, null] as const;

  expect(sanitizeLogTopics(topics)).toStrictEqual([topic0]);
  expect(topics).toStrictEqual([topic0, null, null]);
});

test("sanitizeLogTopics preserves omitted and empty topics", () => {
  expect(sanitizeLogTopics([])).toStrictEqual([]);
  expect(sanitizeLogTopics([null, null])).toStrictEqual([]);
});
