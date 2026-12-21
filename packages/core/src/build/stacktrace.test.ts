import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ExecuteFileError, TransformError } from "../internal/errors.js";
import { parseViteError } from "./stacktrace.js";

test("parseViteError() wraps Vite/Oxc transform errors with TransformError and 1-based column", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ponder-vite-"));
  const file = path.join(dir, "ponder.config.ts");
  fs.writeFileSync(file, "export default {\n  broken: ,\n};\n");

  const viteErr = Object.assign(new Error("raw vite message"), {
    plugin: "vite:oxc",
    errors: [
      {
        message: "[PARSE_ERROR] Unexpected token",
        loc: { file, line: 2, column: 10 },
      },
    ],
  });

  const result = parseViteError("ponder.config.ts", viteErr);
  expect(result).toBeInstanceOf(ExecuteFileError);
  expect(result.file).toBe("ponder.config.ts");
  expect(result.message).toBe("Error while transforming ponder.config.ts");
  expect(result.cause).toBeInstanceOf(TransformError);
  const cause = result.cause as TransformError;
  expect(cause.message).toBe("Unexpected token");
  expect(cause.cause).toBeUndefined();
  expect(cause.userStack).toContain(`    at ${file}:2:11`);
  expect(cause.userStack).toContain("broken: ,");

  fs.rmSync(dir, { recursive: true, force: true });
});

test("parseViteError() wraps user module execution errors and strips runner frames", () => {
  const raw = new ReferenceError("foo is not defined") as ReferenceError & {
    userStack?: string;
  };
  raw.stack = [
    "ReferenceError: foo is not defined",
    "    at /app/ponder.config.ts:5:12",
    "    at ModuleRunner.runInlinedModule (/node_modules/vite/runner.js:100:5)",
    "    at internal (/node_modules/vite/runner.js:200:5)",
  ].join("\n");

  const result = parseViteError("ponder.config.ts", raw);
  expect(result).toBeInstanceOf(ExecuteFileError);
  expect(result.message).toBe("Error while executing ponder.config.ts");
  expect(result.cause).toBe(raw);
  expect(raw.userStack).toBe(
    "ReferenceError: foo is not defined\n    at /app/ponder.config.ts:5:12",
  );
});

test("parseViteError() handles non-Error thrown primitives", () => {
  const result = parseViteError("src/index.ts", "unexpected string");
  expect(result).toBeInstanceOf(ExecuteFileError);
  expect(result.message).toBe("Error while executing src/index.ts");
  expect(result.cause).toBeInstanceOf(Error);
});

test("parseViteError() prints a thrown non-Error without Ponder frames", () => {
  const error = parseViteError("ponder.config.ts", "bad config");
  expect((error.cause as { userStack?: string }).userStack).toBe(
    "Error: bad config",
  );
});
