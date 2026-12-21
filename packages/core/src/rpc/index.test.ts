import { custom, HttpRequestError, TimeoutError } from "viem";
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

test.each([
  // 20 * 0.95^32 ≈ 3.87. Three requests per second are the most we can send.
  { failures: 32, demand: 3, expected: 4 },
  // 20 * 0.95^18 ≈ 7.94. Seven requests per second fully use the bucket.
  { failures: 18, demand: 7, expected: 8 },
  // 20 * 0.95^12 ≈ 10.81. Nine requests per second are still below 90%.
  { failures: 12, demand: 9, expected: 10 },
])(
  "createRpc() admits $expected requests per second after $failures backoffs",
  async ({ failures, demand, expected }) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const request = vi.fn(async () => "0x1");
    const rpc = createRpc({
      common: context.common,
      chain: { ...getChain(), rpc: custom({ request }) },
    });
    const send = () => rpc.request({ method: "eth_blockNumber" });
    const url = "https://rpc.example.com";

    for (let i = 0; i < failures; i++) {
      request.mockRejectedValueOnce(
        i % 2 === 0
          ? new HttpRequestError({ url, status: 429 })
          : new TimeoutError({ url, body: {} }),
      );
      const pending = send();
      // Let the queue schedule the retry before advancing past the backoff.
      await new Promise((resolve) => setImmediate(resolve));
      vi.advanceTimersByTime(1_000);
      await pending;
    }

    for (let i = 0; i < 10; i++) {
      vi.advanceTimersByTime(1_000);
      await Promise.all(Array.from({ length: demand }, send));
    }

    // Measure the next second's capacity, then let queued requests drain.
    vi.advanceTimersByTime(1_000);
    request.mockClear();
    const pending = Promise.all(Array.from({ length: expected + 1 }, send));
    await new Promise((resolve) => setImmediate(resolve));
    const admitted = request.mock.calls.length;
    vi.advanceTimersByTime(1_000);
    await pending;
    expect(admitted).toBe(expected);
  },
);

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
