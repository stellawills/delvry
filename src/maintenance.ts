import { readFile, writeFile } from "node:fs/promises";
import { loadConfig } from "./config/env.js";
import { getProviderPlugin } from "./providers/registry.js";
import { openStorage } from "./storage/factory.js";
async function maintain() {
  const [action, path] = process.argv.slice(2);
  const cfg = loadConfig();
  const plugin = getProviderPlugin(cfg.DELIVERY_PROVIDER);
  const providerConfig = plugin.loadConfig(process.env);
  const environment = plugin.resolveEnvironment(providerConfig);
  if (environment !== "sandbox") throw Error("Sandbox only");
  const db = await openStorage(cfg, undefined, {
    defaultEnvironment: environment,
    providerEnvironments: { [plugin.id]: environment },
  });
  try {
    switch (action) {
      case "verify":
        await db.verifyRecords();
        break;
      case "backup":
        if (!path) throw Error("Missing path");
        await writeFile(path, await db.backup(), { flag: "wx", mode: 0o600 });
        break;
      case "restore":
        if (!path) throw Error("Missing path");
        await db.restore(await readFile(path, "utf8"));
        await db.verifyRecords();
        break;
      case "rotate":
        await db.rotateKeys();
        await db.verifyRecords();
        break;
      default:
        throw Error("Unknown operation");
    }
    console.log("Storage maintenance succeeded");
  } finally {
    await db.close();
  }
}
maintain().catch(() => {
  console.error(
    "Storage maintenance failed. Check keys, lock, database and archive path.",
  );
  process.exitCode = 1;
});
