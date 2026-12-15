import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../index.js";

const tempDir = path.join(os.tmpdir(), randomUUID());

beforeEach(() => {
  mkdirSync(tempDir, { recursive: true });
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

test("create empty", async () => {
  const rootDir = path.join(tempDir, "empty");

  await run({
    args: [rootDir],
    options: { template: "empty", skipGit: true, skipInstall: true },
  });

  const files = readdirSync(rootDir, { recursive: true, encoding: "utf8" });

  expect(files).toEqual(
    expect.arrayContaining([
      ".env.local",
      ".gitignore",
      "package.json",
      "ponder-env.d.ts",
      "ponder.config.ts",
      "ponder.schema.ts",
      "tsconfig.json",
      path.join("abis", "ExampleContractAbi.ts"),
      path.join("src", "index.ts"),
      path.join("src", "api", "index.ts"),
    ]),
  );
});
