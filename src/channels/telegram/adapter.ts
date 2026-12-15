import { Bot, InlineKeyboard } from "grammy";
import type { Config } from "../../storage/types.js";
import type { oauth } from "../../auth/oauth.js";
import { registerOrdering, type Renderer } from "./commands.js";
import type { Storage, ordering } from "../../core/ordering.js";
export function telegram(
  cfg: Config,
  auth: Omit<ReturnType<typeof oauth>, "connection">,
  backend?: {
    db: Storage;
    orders: ReturnType<typeof ordering>;
    render: Renderer;
    request?: typeof fetch;
  },
) {
  if (!cfg.TELEGRAM_BOT_TOKEN) throw Error("Telegram token required");
  const bot = new Bot(cfg.TELEGRAM_BOT_TOKEN);
  const allowed = (id: string) =>
    cfg.TELEGRAM_ALLOWED_USER_IDS?.includes(id) ?? true;
  const seen = new Set<number>();
  const limits = new Map<number, { until: number; count: number }>();
  const loginMessages = new Map<string, { id: number; expires: number }>();
  let handlers: ReturnType<typeof registerOrdering> | undefined;
  bot.use(async (ctx, next) => {
    if (
      ctx.chat?.type !== "private" ||
      ctx.message?.forward_origin ||
      ctx.callbackQuery?.message?.forward_origin ||
      (ctx.callbackQuery && !ctx.callbackQuery.message) ||
      ctx.from?.id !== ctx.chat.id ||
      !allowed(String(ctx.chat.id)) ||
      seen.has(ctx.update.update_id)
    )
      return;
    seen.add(ctx.update.update_id);
    if (seen.size > 4096) seen.delete(seen.values().next().value!);
    const now = Date.now();
    const limit = limits.get(ctx.chat.id);
    if (!limit || limit.until <= now)
      limits.set(ctx.chat.id, { until: now + 60000, count: 1 });
    else if (++limit.count > 60) return;
    try {
      await next();
    } catch {
      await ctx.reply(
        "⚠️ Request failed. Tap /menu to continue, or /status to check your connection.",
      );
    }
  });
  async function startLogin(chatId: string) {
    handlers?.reset(chatId, true);
    const url = await auth.login(chatId);
    const sent = await bot.api.sendMessage(
      chatId,
      "🍽️ Welcome to delvry!\n\n🔐 Tap below to sign in with your Chowdeck account. Keep this link private.",
      {
        protect_content: true,
        reply_markup: new InlineKeyboard().url("🔐 Sign in with Chowdeck", url),
      },
    );
    if (
      sent &&
      typeof sent === "object" &&
      "message_id" in sent &&
      typeof sent.message_id === "number"
    ) {
      loginMessages.set(chatId, {
        id: sent.message_id,
        expires: Date.now() + 300000,
      });
    }
  }
  bot.command("login", async (ctx) => {
    await startLogin(String(ctx.chat.id));
  });
  bot.command("start", async (ctx) => {
    const user = String(ctx.chat.id);
    if (backend && handlers) {
      const linked = await backend.db.transaction(
        {
          user_id: "tg-" + user,
          provider: "chowdeck",
          environment: cfg.CHOWDECK_ENV,
        },
        async (r) => (await r.list("oauth_tokens")).length > 0,
      );
      if (linked) {
        await handlers.home(user);
        return;
      }
    }
    await startLogin(user);
  });
  bot.command("logout", async (ctx) => {
    const user = String(ctx.chat.id);
    handlers?.reset(user, true);
    loginMessages.delete(user);
    await auth.logout(user);
    await ctx.reply(
      "👋 Disconnected from Chowdeck. Send /login anytime to reconnect.",
    );
  });
  bot.command("status", async (ctx) => {
    const result = await auth.probe(String(ctx.chat.id));
    await ctx.reply(
      "✅ Connected to Chowdeck\n\n" +
        `🔌 MCP: ${result.protocol}\n` +
        `🧰 Tools available: ${result.count}\n` +
        `💳 Payment tools: ${result.paymentSchemas.join(", ") || "none"}`,
    );
  });
  bot.callbackQuery(/^link:([yn]):([\w-]{43})$/, async (ctx) => {
    const message = ctx.callbackQuery.message;
    if (!message) return;
    const yes = ctx.match[1] === "y";
    handlers?.reset(String(ctx.from.id), true);
    await auth.confirm(
      String(message.chat.id),
      ctx.match[2]!,
      String(message.message_id),
      yes,
    );
    await ctx.answerCallbackQuery();
    if (yes && handlers) {
      await handlers.home(String(message.chat.id), message.message_id);
    } else {
      await ctx.editMessageText(
        yes
          ? "✅ Connected! Send /menu to start ordering."
          : "❌ Account link cancelled.",
      );
    }
  });
  if (backend)
    handlers = registerOrdering(
      bot,
      cfg,
      backend.db,
      backend.orders,
      auth.logout,
      backend.render,
      backend.request,
    );
  bot.catch(() => {});
  async function deliver(id: string, ref?: string) {
    if (!allowed(id)) throw Error("Access denied");
    const text = ref
      ? "🔐 Confirm Account Link\n\nOnly tap Confirm if you just signed in to your own Chowdeck account."
      : "❌ Login cancelled.";
    const reply_markup = ref
      ? new InlineKeyboard()
          .text("✅ Confirm Link", "link:y:" + ref)
          .text("❌ Cancel", "link:n:" + ref)
      : undefined;
    const existing = loginMessages.get(id);
    loginMessages.delete(id);
    if (existing && existing.expires > Date.now()) {
      try {
        await bot.api.editMessageText(id, existing.id, text, { reply_markup });
        return String(existing.id);
      } catch {
        // Fall back to sending a fresh message if the login message cannot be edited.
      }
    }
    const sent = await bot.api.sendMessage(id, text, {
      protect_content: true,
      reply_markup,
    });
    return String(sent.message_id);
  }
  return {
    bot,
    deliver,
    sweep() {
      handlers?.sweep();
      const now = Date.now();
      for (const [id, l] of limits) if (l.until <= now) limits.delete(id);
      for (const [id, m] of loginMessages)
        if (m.expires <= now) loginMessages.delete(id);
    },
  };
}
