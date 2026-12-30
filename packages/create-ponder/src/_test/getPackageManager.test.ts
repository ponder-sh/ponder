import { afterEach, expect, test, vi } from "vitest";
import { getPackageManager } from "../helpers/getPackageManager.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

test.each([
  ["yarn/1.22.22 npm/? node/v22.12.0 linux x64", "yarn"],
  ["yarn/4.5.3 npm/? node/v22.12.0 linux x64", "yarn"],
  ["npm/10.9.0 node/v22.12.0 linux x64 workspaces/false", "npm"],
  ["pnpm/9.15.0 npm/? node/v22.12.0 linux x64", "pnpm"],
  ["bun/1.1.38 npm/? node/v22.6.0 linux x64", "bun"],
])("detects the package manager from %s", (userAgent, expected) => {
  vi.stubEnv("npm_config_user_agent", userAgent);

  expect(getPackageManager({})).toBe(expected);
});
