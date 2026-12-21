import { Effect } from "effect";
import type { Context, HonoRequest } from "hono";
import { addStackTrace } from "../indexing/addStackTrace.js";
import { ServerError } from "../internal/errors.js";
import { Options } from "../internal/options.js";
import { prettyPrint } from "../utils/print.js";

export const onError = (
  _error: Error,
  c: Context,
): Effect.Effect<Response, never, Options> =>
  Effect.gen(function* () {
    // Find the filename where the error occurred from the original stack.
    const regex = /(\S+\.(?:js|ts|mjs|cjs)):\d+:\d+/;
    const matches = _error.stack?.match(regex);
    const errorFile = (() => {
      if (!matches?.[0]) return undefined;
      const filePath = matches[0].trim();
      if (filePath.startsWith("(")) {
        return filePath.slice(1);
      } else if (filePath.startsWith("file://")) {
        return filePath.slice(7);
      }
      return filePath;
    })();

    addStackTrace(_error, yield* Options);

    const requestMeta = `Request:\n${prettyPrint({
      path: c.req.path,
      method: c.req.method,
      body: yield* tryExtractRequestBody(c.req),
    })}`;

    const error = new ServerError({
      message: `Failed to handle ${c.req.method} request to '${c.req.path}'`,
      cause: _error,
      meta: [requestMeta],
    });

    yield* Effect.logWarning({
      msg: "Failed to handle HTTP request",
      method: c.req.method,
      path: c.req.path,
      error,
    });

    // 500: Internal Server Error
    return c.text(
      `${_error.name}: ${_error.message} occurred in '${errorFile}' while handling a '${c.req.method}' request to the route '${c.req.path}'`,
      500,
    );
  });

const tryExtractRequestBody = (request: HonoRequest): Effect.Effect<unknown> =>
  Effect.tryPromise(() => request.json()).pipe(
    Effect.catch(() =>
      Effect.tryPromise(() => request.text()).pipe(
        Effect.map((text) => (text !== "" ? text : undefined)),
      ),
    ),
    Effect.orElseSucceed(() => undefined),
  );
