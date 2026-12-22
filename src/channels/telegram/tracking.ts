import { GrammyError, type Bot } from "grammy";
import { createHash } from "node:crypto";
import type { tracker } from "../../core/tracker.js";
import type { Storage } from "../../core/ordering.js";
import type { Config } from "../../storage/types.js";
import type { ProviderEnvironment } from "../../providers/types.js";
import type { Renderer } from "./commands.js";
export function updates(
  bot: Bot,
  db: Storage,
  cfg: Config,
  render: Renderer,
  environment: ProviderEnvironment = cfg.CHOWDECK_ENV,
): NonNullable<Parameters<typeof tracker>[3]> {
  const hashes = new Map<string, string>();
  return async (
    user,
    key,
    message,
    state,
    provider = "chowdeck",
    rowEnv = environment,
  ) => {
    if (
      cfg.TELEGRAM_ALLOWED_USER_IDS &&
      !cfg.TELEGRAM_ALLOWED_USER_IDS.includes(user)
    )
      return;
    const owner = {
      user_id: "tg-" + user,
      provider,
      environment: rowEnv,
    } as const;
    const { text } = render({ kind: "tracking", data: state }, () => {
      throw Error("Passive tracker");
    });
    const digest = createHash("sha256")
      .update(message + ":" + text)
      .digest("hex");
    if (hashes.get(key) === digest) return;
    try {
      await bot.api.editMessageText(user, message, text);
    } catch (e) {
      if (!(e instanceof GrammyError) || e.error_code !== 400) throw e;
      if (e.description.includes("message to edit not found")) {
        const replacement = await bot.api.sendMessage(user, text, {
          protect_content: true,
        });
        if (!state.is_terminal)
          await db.transaction(owner, (r) =>
            r.update(
              "orders",
              { id: key, tracker_message_id: String(message) },
              { tracker_message_id: String(replacement.message_id) },
            ),
          );
      } else if (!e.description.includes("message is not modified")) throw e;
    }
    if (state.is_terminal) hashes.delete(key);
    else hashes.set(key, digest);
    if (hashes.size > 4096) hashes.delete(hashes.keys().next().value!);
  };
}
