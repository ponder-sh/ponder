import { readFileSync } from "node:fs";
import { codeFrameColumns } from "@babel/code-frame";
import pc from "picocolors";
import type { StackFrame } from "stacktrace-parser";

/** Format a parsed stack frame as a single `    at ...` line. */
export const formatStackFrame = ({
  file,
  lineNumber,
  column,
  methodName,
}: StackFrame): string => {
  const loc = `${file}${lineNumber !== null ? `:${lineNumber}` : ""}${
    column !== null ? `:${column}` : ""
  }`;
  if (methodName === null || methodName === "<unknown>") {
    return `    at ${loc}`;
  }
  return `    at ${methodName} (${loc})`;
};

/** Read a highlighted code frame for `file` at `lineNumber:column`, or `undefined` if unreadable. */
export const readCodeFrame = (
  file: string,
  lineNumber: number,
  column: number | null,
): string | undefined => {
  try {
    const source = readFileSync(file, { encoding: "utf-8" });
    return codeFrameColumns(
      source,
      { start: { line: lineNumber, column: column ?? undefined } },
      { highlightCode: pc.isColorSupported },
    );
  } catch {
    return undefined;
  }
};
