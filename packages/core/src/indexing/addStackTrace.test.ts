import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DelayedInsertError,
  NotNullConstraintError,
} from "../internal/errors.js";
import { addStackTrace } from "./addStackTrace.js";

test("addStackTrace() extracts user frames and code frame onto userStack without mutating stack", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ponder-stack-"));
  const srcDir = path.join(dir, "src");
  fs.mkdirSync(srcDir);
  const file = path.join(srcDir, "index.ts");
  fs.writeFileSync(file, "const a = 1;\nthrow new Error('boom');\n");

  const inner = new Error("inner");
  inner.stack = [
    "Error: inner",
    `    at helper (${file}:1:7)`,
    "    at internal (/node_modules/ponder/index.js:1:1)",
  ].join("\n");

  const outer = new Error("boom", { cause: inner }) as Error & {
    userStack?: string;
  };
  const originalStack = [
    "Error: boom",
    `    at handler (${file}:2:7)`,
    "    at runLoop (/node_modules/effect/index.js:10:2)",
  ].join("\n");
  outer.stack = originalStack;

  addStackTrace(outer, { indexingDir: srcDir });

  expect(outer.stack).toBe(originalStack);
  expect(outer.userStack).toContain(`    at handler (${file}:2:7)`);
  expect(outer.userStack).not.toContain("node_modules/effect");
  expect(outer.userStack).toContain("throw new Error('boom')");

  const innerWithUserStack = inner as Error & { userStack?: string };
  expect(innerWithUserStack.userStack).toContain(`    at helper (${file}:1:7)`);
  expect(innerWithUserStack.userStack).not.toContain("node_modules/ponder");
  // Cause does not repeat a code frame
  expect(innerWithUserStack.userStack).not.toContain("const a = 1");

  fs.rmSync(dir, { recursive: true, force: true });
});

test("addStackTrace() extracts userStack for known Ponder errors called from user code, omits when internal", () => {
  const srcDir = "/virtual/app/src";
  const userCall = new NotNullConstraintError({
    message: "Column 'a.b' violates not-null constraint.",
  });
  userCall.stack = [
    "NotNullConstraintError: Column 'a.b' violates not-null constraint.",
    "    at normalizeRow (/node_modules/ponder/utils.js:10:1)",
    `    at handler (${srcDir}/index.ts:15:3)`,
  ].join("\n");

  addStackTrace(userCall, { indexingDir: srcDir });
  expect(userCall.userStack).toBe(
    "NotNullConstraintError: Column 'a.b' violates not-null constraint.\n    at handler (/virtual/app/src/index.ts:15:3)",
  );

  // Known Ponder error with NO user frames (e.g. DelayedInsertError during batch flush)
  const delayed = new DelayedInsertError({ message: "flush failed" });
  delayed.stack = [
    "DelayedInsertError: flush failed",
    "    at failDelayedInsert (/node_modules/ponder/cache.js:1050:1)",
  ].join("\n");

  addStackTrace(delayed, { indexingDir: srcDir });
  expect((delayed as { userStack?: string }).userStack).toBeUndefined();
});
