import { it, expect, vi } from "vitest";
import { LoginRequired } from "../src/auth/oauth.js";
import { telegram } from "../src/channels/telegram/adapter.js";
import { loadConfig } from "../src/config/env.js";
it("limits login to permitted private senders and ignores duplicate updates", async () => {
  const login = vi.fn(async () => "https://example.org/login");
  const { bot } = telegram(
    loadConfig({
      TELEGRAM_BOT_TOKEN: "fixture",
      TELEGRAM_ALLOWED_USER_IDS: "42",
    }),
    {
      login,
      logout: vi.fn(),
      callback: vi.fn(),
      confirm: vi.fn(),
      probe: vi.fn(),
    },
  );
  bot.botInfo = {
    id: 1,
    is_bot: true,
    first_name: "bot",
    username: "test_bot",
    can_join_groups: false,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  } as typeof bot.botInfo;

  bot.api.config.use(async () => ({ ok: true, result: true as never }));
  const update = (id: number, n: number, group = false) =>
    bot.handleUpdate({
      update_id: n,
      message: {
        message_id: 1,
        date: 1,
        from: { id, is_bot: false, first_name: "tester" },
        chat: group
          ? { id: -1, type: "group", title: "group" }
          : { id, type: "private", first_name: "tester" },
        text: "/login",
        entities: [{ type: "bot_command", offset: 0, length: 6 }],
      },
    });
  await update(42, 1, true);
  await update(43, 2);
  expect(login).not.toHaveBeenCalled();
  await update(42, 3);
  await update(42, 3);
  expect(login).toHaveBeenCalledExactlyOnceWith("42");
});

it("edits the sign-in message in place through account link confirmation", async () => {
  const login = vi.fn(async () => "https://example.org/login");
  const confirm = vi.fn(async () => {});
  const { bot, deliver } = telegram(
    loadConfig({
      TELEGRAM_BOT_TOKEN: "fixture",
      TELEGRAM_ALLOWED_USER_IDS: "42",
    }),
    {
      login,
      logout: vi.fn(),
      callback: vi.fn(),
      confirm,
      probe: vi.fn(),
    },
  );
  bot.botInfo = {
    id: 1,
    is_bot: true,
    first_name: "bot",
    username: "test_bot",
    can_join_groups: false,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  } as typeof bot.botInfo;

  let sentCount = 0;
  const editedIds: number[] = [];
  bot.api.config.use(async (_, method, payload) => {
    if (method === "sendMessage") {
      return { ok: true, result: { message_id: ++sentCount } as never };
    }
    if (method === "editMessageText") {
      editedIds.push(Number((payload as { message_id: number }).message_id));
      return { ok: true, result: true as never };
    }
    return { ok: true, result: true as never };
  });

  await bot.handleUpdate({
    update_id: 1,
    message: {
      message_id: 10,
      date: 1,
      from: { id: 42, is_bot: false, first_name: "tester" },
      chat: { id: 42, type: "private", first_name: "tester" },
      text: "/login",
      entities: [{ type: "bot_command", offset: 0, length: 6 }],
    },
  });
  expect(sentCount).toBe(1);

  const ref = "a".repeat(43);
  const deliveredMsgId = await deliver("42", ref);
  expect(deliveredMsgId).toBe("1");
  expect(sentCount).toBe(1);
  expect(editedIds).toEqual([1]);

  await bot.handleUpdate({
    update_id: 2,
    callback_query: {
      id: "cb1",
      from: { id: 42, is_bot: false, first_name: "tester" },
      chat_instance: "1",
      message: {
        message_id: 1,
        date: 1,
        from: { id: 1, is_bot: true, first_name: "bot" },
        chat: { id: 42, type: "private", first_name: "tester" },
        text: "Confirm",
      },
      data: "link:y:" + ref,
    },
  });
  expect(confirm).toHaveBeenCalledWith("42", ref, "1", true);
  expect(sentCount).toBe(1);
  expect(editedIds).toEqual([1, 1]);
});

it("replies with a clear login prompt when /status is called while disconnected", async () => {
  const { bot } = telegram(
    loadConfig({
      TELEGRAM_BOT_TOKEN: "fixture",
      TELEGRAM_ALLOWED_USER_IDS: "42",
    }),
    {
      login: vi.fn(async () => "https://example.org/login"),
      logout: vi.fn(),
      callback: vi.fn(),
      confirm: vi.fn(),
      probe: vi.fn(async () => {
        throw new LoginRequired("Login required");
      }),
    },
  );
  bot.botInfo = {
    id: 1,
    is_bot: true,
    first_name: "bot",
    username: "test_bot",
    can_join_groups: false,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  } as typeof bot.botInfo;

  const replies: string[] = [];
  bot.api.config.use(async (_, method, payload) => {
    if (method === "sendMessage" && "text" in payload) {
      replies.push(String(payload.text));
      return { ok: true, result: { message_id: replies.length } as never };
    }
    return { ok: true, result: true as never };
  });

  await bot.handleUpdate({
    update_id: 1,
    message: {
      message_id: 10,
      date: 1,
      from: { id: 42, is_bot: false, first_name: "tester" },
      chat: { id: 42, type: "private", first_name: "tester" },
      text: "/status",
      entities: [{ type: "bot_command", offset: 0, length: 7 }],
    },
  });
  expect(replies.at(-1)).toContain("Not connected to Chowdeck");
  expect(replies.at(-1)).toContain("/login");
});
