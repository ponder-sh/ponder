import { stripVTControlCharacters } from "node:util";
import { parse as parseStackTrace } from "stacktrace-parser";
import { ExecuteFileError, TransformError } from "../internal/errors.js";
import { formatStackFrame, readCodeFrame } from "../internal/stacktrace.js";

type ViteTransformError = Error & {
  plugin?: string;
  errors?: {
    message: string;
    loc?: { file?: string; line: number; column: number };
  }[];
};

export function parseViteError(file: string, error: unknown): ExecuteFileError {
  const isError = error instanceof Error;
  const err = isError ? error : new Error(String(error));
  // Note: A thrown non-Error has no stack of its own.
  if (isError === false) {
    (err as Error & { userStack?: string }).userStack = `Error: ${err.message}`;
  }

  // Vite adds `plugin` and `errors` to errors thrown by the transform pipeline.
  const transformError =
    (err as ViteTransformError).plugin !== undefined
      ? (err as ViteTransformError).errors?.[0]
      : undefined;

  if (transformError !== undefined) {
    // Handle Oxc transform errors. The first line of the message has the format:
    // [PARSE_ERROR] Unexpected token
    const detail = stripVTControlCharacters(transformError.message)
      .split("\n")[0]!
      .replace(/^\[[A-Z_]+\]\s*/, "");

    let userStack: string | undefined;
    // Note that Oxc columns are 0-based, but stack trace columns are 1-based.
    if (transformError.loc?.file) {
      const { file: locFile, line, column } = transformError.loc;
      const frameLine = `    at ${locFile}:${line}:${column + 1}`;
      const codeFrame = readCodeFrame(locFile, line, column + 1);
      userStack = [
        `TransformError: ${detail}`,
        frameLine,
        ...(codeFrame !== undefined ? [codeFrame] : []),
      ].join("\n");
    }

    return new ExecuteFileError({
      file,
      message: `Error while transforming ${file}`,
      cause: new TransformError({ message: detail, file, userStack }),
    });
  }

  // Otherwise it's a user-land module execution error.
  if (isError && err.stack) {
    const stackFrames = parseStackTrace(err.stack);
    const userStackFrames = [];
    let isUserCode = false;
    for (const rawStackFrame of stackFrames) {
      if (rawStackFrame.methodName.includes("runInlinedModule")) {
        isUserCode = true;
        break;
      }
      userStackFrames.push(rawStackFrame);
    }

    if (isUserCode && userStackFrames.length > 0) {
      let codeFrame: string | undefined;
      for (const { file: f, lineNumber, column } of userStackFrames) {
        if (f !== null && lineNumber !== null) {
          codeFrame = readCodeFrame(f, lineNumber, column);
          if (codeFrame !== undefined) break;
        }
      }

      const header =
        err.message !== "" ? `${err.name}: ${err.message}` : err.name;
      try {
        (err as Error & { userStack?: string }).userStack = [
          header,
          ...userStackFrames.map(formatStackFrame),
          ...(codeFrame !== undefined ? [codeFrame] : []),
        ].join("\n");
      } catch {
        // Ignore read-only error objects.
      }
    }
  }

  return new ExecuteFileError({
    file,
    message: `Error while executing ${file}`,
    cause: err,
  });
}
