import { Effect, type Scope, type Stream } from "effect";
import type { EIP1193RequestFn } from "viem";
import {
  RpcCustomTransportError,
  RpcHttpError,
  RpcNetworkError,
  RpcResponseError,
  RpcTimeoutError,
  type RpcTransportError,
} from "../internal/errors.js";
import type { RequestParameters, RpcSchema } from "./index.js";

/**
 * Sends one JSON-RPC request to one provider. A transport does not retry or
 * select a provider.
 */
export type RpcTransport = {
  hostname: string;
  /**
   * Send `body` with the request id `requestId`. Fails with an
   * {@link RpcTransportError}.
   */
  request: (
    body: RequestParameters,
    requestId: string,
  ) => Effect.Effect<unknown, RpcTransportError>;
};

/**
 * Transport for a custom viem transport from `ponder.config.ts`.
 */
export const makeCustomTransport = (
  request: EIP1193RequestFn<RpcSchema>,
): RpcTransport => ({
  hostname: "custom_transport",
  request: (body) =>
    Effect.tryPromise({
      try: () => request(body),
      catch: (error): RpcTransportError => {
        if (
          error instanceof RpcNetworkError ||
          error instanceof RpcHttpError ||
          error instanceof RpcResponseError ||
          error instanceof RpcTimeoutError ||
          error instanceof RpcCustomTransportError
        ) {
          return error;
        }
        const e =
          typeof error === "object" && error !== null
            ? (error as { code?: unknown; status?: unknown })
            : undefined;
        return new RpcCustomTransportError({
          method: body.method,
          hostname: "custom_transport",
          cause: error,
          code: typeof e?.code === "number" ? e.code : undefined,
          status: typeof e?.status === "number" ? e.status : undefined,
        });
      },
    }),
});

/**
 * A connection that can subscribe with `eth_subscribe`, such as a WebSocket.
 */
export type RpcSubscribeTransport = {
  hostname: string;
  /**
   * Subscribe with `eth_subscribe` and `params`. Closing the scope
   * unsubscribes.
   *
   * @returns The subscription id, and the stream of notification results,
   * which fails when the connection closes.
   */
  subscribe: (params: unknown[]) => Effect.Effect<
    {
      id: string;
      notifications: Stream.Stream<unknown, RpcTransportError>;
    },
    RpcTransportError,
    Scope.Scope
  >;
};
