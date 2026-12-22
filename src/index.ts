import { createLogger } from "./security/logger.js";
import { createRuntime } from "./runtime.js";

const log = createLogger();

async function main() {
  const runtime = await createRuntime(process.env, { log });
  await runtime.run();
}

main().catch(() => {
  log("config_invalid");
  process.exitCode = 1;
});
