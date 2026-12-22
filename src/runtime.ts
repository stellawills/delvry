import { loadConfig } from "./config/env.js";
import { openStorage } from "./storage/factory.js";
import { telegram } from "./channels/telegram/adapter.js";
import { createHttpServer } from "./auth/server.js";
import { createLogger } from "./security/logger.js";
import { ordering } from "./core/ordering.js";
import { tracker } from "./core/tracker.js";
import {
  defaultProviders,
  type ProviderRegistry,
} from "./providers/registry.js";
import { render } from "./channels/telegram/presentation.js";
import { updates } from "./channels/telegram/tracking.js";

export type RuntimeOptions = {
  readonly registry?: ProviderRegistry;
  readonly request?: typeof fetch;
  readonly now?: () => number;
  readonly onLoss?: () => void;
  readonly log?: ReturnType<typeof createLogger>;
  readonly port?: number;
};

export async function createRuntime(
  env: NodeJS.ProcessEnv = process.env,
  options: RuntimeOptions = {},
) {
  const registry = options.registry ?? defaultProviders;
  const request = options.request ?? fetch;
  const now = options.now ?? Date.now;
  const log = options.log ?? createLogger();
  const cfg = loadConfig(env, registry);
  if (!cfg.TELEGRAM_BOT_TOKEN) throw Error("Telegram token required");
  const plugin = registry.get(cfg.DELIVERY_PROVIDER);
  const providerConfig = plugin.loadConfig(env);
  const environment = plugin.resolveEnvironment(providerConfig);

  const db = await openStorage(
    cfg,
    options.onLoss ??
      (() => {
        log("provider_error");
        process.exit(1);
      }),
    {
      defaultEnvironment: environment,
      providerEnvironments: { [plugin.id]: environment },
    },
  );

  try {
    const bundle = await plugin.bootstrap({ db, providerConfig, request });
    if (bundle.provider.id !== plugin.id || bundle.environment !== environment)
      throw Error("Provider bootstrap scope mismatch");
    const orders = ordering(db, bundle.provider, environment, now);
    const { bot, deliver, sweep } = telegram(cfg, bundle.auth, {
      db,
      orders,
      render,
      request,
    });
    const tick = tracker(
      db,
      orders,
      now,
      updates(bot, db, cfg, render, environment),
      async (user, reason) => {
        if (
          cfg.TELEGRAM_ALLOWED_USER_IDS &&
          !cfg.TELEGRAM_ALLOWED_USER_IDS.includes(user)
        )
          return;
        await bot.api.sendMessage(
          user,
          reason === "revoked"
            ? `Tracking paused. Use /login to reconnect and check existing orders in ${bundle.provider.displayName}.`
            : `Tracking paused for orders from a previous login. Check those orders in ${bundle.provider.displayName}.`,
          { protect_content: true },
        );
      },
    );
    const app = createHttpServer(
      () => db.ready() && bot.isRunning(),
      bundle.oauthRoutes,
      deliver,
    );

    let timer: NodeJS.Timeout | undefined;
    let polling: NodeJS.Timeout | undefined;
    let closed = false;

    async function close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      clearInterval(polling);
      if (bot.isRunning()) await bot.stop();
      await app.close();
      await db.close();
    }

    async function prepare() {
      await db.verifyRecords();
      await db.sweepAuth(true);
      await db.maintainOrders(true);
    }

    async function run() {
      const stop = () => {
        if (bot.isRunning()) void bot.stop();
      };
      timer = setInterval(() => {
        sweep();
        void db.sweepAuth().catch(() => log("provider_error"));
        void db.maintainOrders().catch(() => log("provider_error"));
      }, 60000);
      try {
        await prepare();
        if (
          bundle.provider.capabilities.tracking &&
          (environment === "sandbox" ||
            (bundle.provider.livePolicy?.allowBackgroundTracking ?? false))
        ) {
          polling = setInterval(() => {
            void tick().catch(() => log("provider_error"));
          }, 5000);
        }
        await bot.init();
        await app.listen({ host: cfg.HTTP_HOST, port: options.port ?? 3000 });
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
        log("startup");
        await bot.start();
      } finally {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        await close();
        log("shutdown");
      }
    }

    return {
      cfg,
      plugin,
      environment,
      db,
      bundle,
      orders,
      bot,
      app,
      deliver,
      sweep,
      tick,
      prepare,
      run,
      close,
    };
  } catch (error) {
    await db.close();
    throw error;
  }
}
