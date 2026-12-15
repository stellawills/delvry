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
      await ctx.reply("Request failed. Check /status or restart /login.");
    }
  });
  bot.command(["start", "login"], async (ctx) => {
    handlers?.reset(String(ctx.chat.id));
    const url = await auth.login(String(ctx.chat.id));
    await ctx.reply("Sign in to Chowdeck. Keep this link private.", {
      protect_content: true,
      reply_markup: new InlineKeyboard().url("Sign in", url),
    });
  });
  bot.command("logout", async (ctx) => {
    handlers?.reset(String(ctx.chat.id));
    await auth.logout(String(ctx.chat.id));
    await ctx.reply("Disconnected.");
  });
  bot.command("status", async (ctx) => {
    const result = await auth.probe(String(ctx.chat.id));
    await ctx.reply(
      "Address read succeeded. MCP " +
        result.protocol +
        ", " +
        result.count +
        " tools. Payment tools: " +
        (result.paymentSchemas.join(", ") || "none"),
    );
  });
  bot.callbackQuery(/^link:([yn]):([\w-]{43})$/, async (ctx) => {
    const message = ctx.callbackQuery.message;
    if (!message) return;
    const yes = ctx.match[1] === "y";
    handlers?.reset(String(ctx.from.id));
    await auth.confirm(
      String(message.chat.id),
      ctx.match[2]!,
      String(message.message_id),
      yes,
    );
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(
      yes ? "Connected. Run /status to verify read access." : "Link cancelled.",
    );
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
    const sent = ref
      ? await bot.api.sendMessage(
          id,
          "Only confirm if you just signed in to your own Chowdeck account.",
          {
            protect_content: true,
            reply_markup: new InlineKeyboard()
              .text("Confirm", "link:y:" + ref)
              .text("Cancel", "link:n:" + ref),
          },
        )
      : await bot.api.sendMessage(id, "Login cancelled.");
    return String(sent.message_id);
  }
  return {
    bot,
    deliver,
    sweep() {
      handlers?.sweep();
      for (const [id, l] of limits)
        if (l.until <= Date.now()) limits.delete(id);
    },
  };
}
