import { serveChains } from "../../simulation-test/src/serve.js";
import { readPlan } from "./harness.js";

/**
 * Serve the chains of a plan in real time, until killed.
 *
 * Usage: `bun run src/chain-server.ts [plan file] [port]`
 */
const [planFile, port] = process.argv.slice(2);

const plan = readPlan(planFile!);
const served = serveChains({ plan, port: Number(port) });

process.on("SIGTERM", () => {
  served.stop();
  process.exit(0);
});
