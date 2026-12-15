import { loadConfig } from "./config/env.js";
import { openStorage } from "./storage/factory.js";
import { discover } from "./auth/discovery.js";
import { oauth } from "./auth/oauth.js";
import { telegram } from "./channels/telegram/adapter.js";
import { server } from "./auth/server.js";
import { createLogger } from "./security/logger.js";
import { ordering } from "./core/ordering.js";
import { tracker } from "./core/tracker.js";
import { chowdeck } from "./providers/chowdeck.js";
import { render } from "./channels/telegram/presentation.js";
import { updates } from "./channels/telegram/tracking.js";
const log = createLogger();
async function main() {
  const cfg = loadConfig();
  if (!cfg.TELEGRAM_BOT_TOKEN) throw Error("Telegram token required");
  const d = await discover(cfg);
  const db = await openStorage(cfg, () => {
    log("provider_error");
    process.exit(1);
  });
  const auth = oauth(db, cfg, d);
  const orders = ordering(db, chowdeck(auth), cfg.CHOWDECK_ENV);
  let polling: NodeJS.Timeout | undefined;
  const { bot, deliver, sweep } = telegram(cfg, auth, { db, orders, render });
  const tick = tracker(
    db,
    orders,
    Date.now,
    updates(bot, db, cfg, render),
    async (user, reason) => {
      if (
        cfg.TELEGRAM_ALLOWED_USER_IDS &&
        !cfg.TELEGRAM_ALLOWED_USER_IDS.includes(user)
      )
        return;
      await bot.api.sendMessage(
        user,
        reason === "revoked"
          ? "Tracking paused. Use /login to reconnect and check existing orders in Chowdeck."
          : "Tracking paused for orders from a previous login. Check those orders in Chowdeck.",
        { protect_content: true },
      );
    },
  );
  const app = server(d, () => db.ready() && bot.isRunning(), auth, deliver);
  const timer = setInterval(() => {
    sweep();
    void db.sweepAuth().catch(() => log("provider_error"));
    void db.maintainOrders().catch(() => log("provider_error"));
  }, 60000);
  try {
    await db.verifyRecords();
    await db.sweepAuth(true);
    await db.maintainOrders(true);
    if (cfg.CHOWDECK_ENV === "sandbox")
      polling = setInterval(() => {
        void tick().catch(() => log("provider_error"));
      }, 5000);
    await bot.init();
    await app.listen({ host: cfg.HTTP_HOST, port: 3000 });
    const stop = () => {
      if (bot.isRunning()) void bot.stop();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    log("startup");
    await bot.start();
  } finally {
    clearInterval(timer);
    clearInterval(polling);
    await app.close();
    await db.close();
    log("shutdown");
  }
}
main().catch(() => {
  log("config_invalid");
  process.exitCode = 1;
});
