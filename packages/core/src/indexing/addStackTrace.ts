import { parse as parseStackTrace } from "stacktrace-parser";
import type { Options } from "../internal/options.js";
import { formatStackFrame, readCodeFrame } from "../internal/stacktrace.js";

/** Set `userStack` on `error` and its causes to their frames under `indexingDir`, if any. */
export const addStackTrace = (
  error: unknown,
  options: Pick<Options["Service"], "indexingDir">,
  includeCodeFrame = true,
  seen = new Set<unknown>(),
) => {
  if (typeof error !== "object" || error === null || seen.has(error)) return;
  seen.add(error);

  const err = error as Error & { userStack?: string };

  if (typeof err.stack === "string" && err.stack !== "" && !err.userStack) {
    const stackTrace = parseStackTrace(err.stack);
    const firstUserFrameIndex = stackTrace.findIndex((frame) =>
      frame.file?.includes(options.indexingDir),
    );

    if (firstUserFrameIndex >= 0) {
      const userStackTrace = stackTrace.filter((frame) =>
        frame.file?.includes(options.indexingDir),
      );
      const firstUserFrame = stackTrace[firstUserFrameIndex];
      const codeFrame =
        includeCodeFrame && firstUserFrame?.file && firstUserFrame?.lineNumber
          ? readCodeFrame(
              firstUserFrame.file,
              firstUserFrame.lineNumber,
              firstUserFrame.column,
            )
          : undefined;

      const header =
        err.message !== "" ? `${err.name}: ${err.message}` : err.name;
      const lines = [header, ...userStackTrace.map(formatStackFrame)];
      if (codeFrame !== undefined) lines.push(codeFrame);

      try {
        err.userStack = lines.join("\n");
      } catch {
        // Ignore read-only error objects.
      }
    }
  }

  if (err.cause !== undefined) {
    addStackTrace(err.cause, options, false, seen);
  }
};
