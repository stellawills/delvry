import { expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config/env.js";
import { openStorage } from "../src/storage/factory.js";
import { ordering } from "../src/core/ordering.js";
import { telegram } from "../src/channels/telegram/adapter.js";
import { updates } from "../src/channels/telegram/tracking.js";
import type { Action, Renderer } from "../src/channels/telegram/commands.js";
import { oauth } from "../src/auth/oauth.js";
import { discover } from "../src/auth/discovery.js";
import type { Args, Call } from "../src/providers/chowdeck.js";
it.each([false, true])(
  "routes orders through grammY with AI configured %s",
  async (withAI) => {
    const dir = mkdtempSync(join(tmpdir(), "p4-"));
    const cfg = loadConfig({
      SQLITE_PATH: join(dir, "db"),
      PUBLIC_BASE_URL: "https://example.org",
      TELEGRAM_BOT_TOKEN: "mock",
      ...(withAI
        ? { LLM_PROVIDER: "openai", LLM_MODEL: "test", LLM_API_KEY: "mock" }
        : {}),
      ENCRYPTION_ACTIVE_KEY_ID: "a",
      ENCRYPTION_KEYS_JSON: JSON.stringify({
        a: Buffer.alloc(32, 5).toString("base64"),
      }),
    });
    const db = await openStorage(cfg);
    try {
      const owner = {
        user_id: "tg-42",
        environment: "sandbox",
        provider: "chowdeck",
      } as const;
      await db.transaction(owner, async (r) => {
        await r.insert("channel_users", {
          channel: "telegram",
          external_user_id: "42",
          created_at: 1,
          ai_enabled: 0,
        });
        await r.insert("oauth_tokens", {
          generation: "g",
          access_token_enc: "mock",
          access_expires_at: 9999999999999,
          updated_at: 1,
          refresh_in_progress: 0,
          scopes: "mock",
        });
      });
      let cart: Args | null = null,
        confirmed = 0,
        claims = 0;
      const call: Call = async (name, args) => {
        switch (name) {
          case "get_saved_addresses":
            return [{ id: 1 }];
          case "search_restaurants":
            return Array.from({ length: 5 }, (_, i) => ({
              id: i + 2,
              name: "Rice Kitchen",
            }));
          case "get_restaurant_menu":
            return [{ item_id: 3, name: "Rice" }];
          case "get_cart":
            return cart;
          case "update_cart":
          case "create_cart":
            if (
              (args.items as { quantity: number }[]).every(
                (i) => i.quantity === 0,
              )
            )
              return (cart = null);
            cart = {
              ...JSON.parse(JSON.stringify(args)),
              cart_id: 4,
              vendor_name: "Test",
              currency: "NGN",
              total: 1000,
            };
            return cart;
          case "discover_vouchers":
            return [{ code: "v", security_question: "test" }];
          case "get_voucher_balances":
            return [];
          case "claim_voucher":
            expect(args.security_answer).toBe("answer");
            claims++;
            return {};
          case "get_payment_options":
            return [{ method: "wallet" }];
          case "prepare_checkout":
            return {
              checkout_id: 5,
              expires_at: new Date(Date.now() + 60000).toISOString(),
              quote: {
                fingerprint: "a".repeat(64),
                currency: "NGN",
                amounts: { total: 1000 },
              },
              payment: { label: "Wallet" },
            };
          case "confirm_checkout":
            if (++confirmed === 2) throw Error("timeout");
            return { order_id: 123 };
          case "get_order_status":
            return { status: "preparing" };
          case "get_checkout_status":
            return { payment_status: "pending" };
          case "get_order_timeline":
            return [];
          default:
            throw Error(name);
        }
      };
      const orders = ordering(db, (_, job) => job("g", call), "sandbox");
      const auth = oauth(
        db,
        cfg,
        await discover(cfg, async (url) =>
          String(url).includes("protected-resource")
            ? Response.json({
                resource: "https://console-api.chowdeck.com/mcp",
                authorization_servers: ["https://console-api.chowdeck.com"],
                scopes_supported: ["addresses:read"],
              })
            : Response.json({
                issuer: "https://console-api.chowdeck.com",
                authorization_endpoint:
                  "https://console-api.chowdeck.com/oauth/authorize",
                token_endpoint: "https://console-api.chowdeck.com/oauth/token",
                client_id_metadata_document_supported: true,
                code_challenge_methods_supported: ["S256"],
                scopes_supported: ["addresses:read"],
              }),
        ),
      );
      let kind = "",
        bind: Parameters<Renderer>[1] = () => "",
        msg = 0,
        n = 0,
        edits = 0;
      const render: Renderer = (model, register) => {
        kind = model.kind;
        bind = register;
        return { text: kind };
      };
      let requests = 0;
      const request: typeof fetch = async (_, options) => {
        requests++;
        const body = JSON.parse(String(options?.body));
        const ref = JSON.parse(body.messages[1].content).choices[0].ref;
        return Response.json({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    function: {
                      name: body.tools[0].function.name,
                      arguments: JSON.stringify({ ref }),
                    },
                  },
                ],
              },
            },
          ],
        });
      };
      const { bot } = telegram(cfg, auth, { db, orders, render, request });
      bot.botInfo = {
        id: 99,
        is_bot: true,
        first_name: "Test",
        username: "test_bot",
      } as typeof bot.botInfo;
      bot.api.config.use(async (_, method, payload) => {
        if (method === "editMessageText") edits++;
        if (
          method === "sendMessage" &&
          "text" in payload &&
          String(payload.text).includes("Request failed")
        )
          kind = "error";
        return {
          ok: true,
          result: (method === "sendMessage"
            ? { message_id: ++msg }
            : true) as never,
        };
      });
      const from = { id: 42, is_bot: false, first_name: "test" },
        chat = { id: 42, type: "private" as const, first_name: "test" };
      const message = () => ({ date: 1, from, chat, message_id: msg });
      const command = (text: string) =>
        bot.handleUpdate({
          update_id: ++n,
          message: {
            ...message(),
            text,
            entities: [
              {
                type: "bot_command",
                offset: 0,
                length: text.split(" ")[0]!.length,
              },
            ],
          },
        });
      const tap = (data: string, m = msg) =>
        bot.handleUpdate({
          update_id: ++n,
          callback_query: {
            id: String(n),
            from,
            chat_instance: "1",
            message: { ...message(), message_id: m },
            data,
          },
        });
      const choose = (a: Action) => tap(bind(a));
      await command("/address");
      expect(kind).toBe("addresses");
      await choose({ type: "selectAddress", id: 1 });
      const chatText = () =>
        bot.handleUpdate({
          update_id: ++n,
          message: { ...message(), text: "order rice" },
        });
      await command("/ai on");
      await chatText();
      expect(requests).toBe(0);
      if (withAI) {
        await command("/ai on");
        await chatText();
        expect(requests).toBe(2);
        expect(kind).toBe("cart");
        expect(confirmed).toBe(0);
        await command("/ai off");
        await chatText();
        expect(requests).toBe(2);
        expect(
          (
            await db.transaction(owner, (r) => r.list("conversation_sessions"))
          )[0]?.ai_history_enc,
        ).toBeNull();
      }
      await command("/search rice");
      expect(kind).toBe("results");
      await choose({ type: "page", page: 1 });
      expect(kind).toBe("error");
      await command("/search rice");
      await choose({ type: "vendor", id: 2 });
      expect(kind).toBe("menu");
      if (!withAI) {
        await command("/cart");
        expect(kind).toBe("cart");
        await choose({ type: "add", item: { item_id: 3, quantity: 1 } });
        await choose({ type: "quantity", index: 0, quantity: 0 });
        expect(kind).toBe("cart");
        expect(cart).toBeNull();
      }
      if (!withAI)
        await choose({ type: "add", item: { item_id: 3, quantity: 1 } });
      await command("/cart");
      expect(kind).toBe("cart");
      await choose({ type: "quantity", index: 0, quantity: 2 });
      await command("/vouchers");
      await choose({ type: "claim", code: "v", question: "test" });
      expect(kind).toBe("prompt");
      await bot.handleUpdate({
        update_id: ++n,
        message: {
          ...message(),
          text: "answer",
          reply_to_message: { ...message(), reply_to_message: undefined },
        },
      });
      expect(claims).toBe(1);
      await command("/checkout");
      expect(kind).toBe("payments");
      await choose({ type: "payment", method: "wallet" });
      expect(kind).toBe("checkout");
      const data = bind({ type: "approve" }),
        original = msg;
      expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
      await tap(data, original + 1);
      expect(confirmed).toBe(0);
      await tap(data);
      await tap(data, original);
      expect(confirmed).toBe(1);
      await command("/track");
      expect(kind).toBe("orders");
      const row = (await db.transaction(owner, (r) => r.list("orders")))[0]!;
      const key = String(row.id);
      await choose({ type: "track", key });
      expect(kind).toBe("tracking");
      const publish = updates(bot, db, cfg, render);
      const state = await orders({
        sender: "42",
        chat: "42",
        private: true,
      }).track(key);
      const beforeTrackingEdits = edits;
      await publish("42", key, msg, state);
      await publish("42", key, msg, state);
      expect(edits - beforeTrackingEdits).toBe(1);
      await command("/reorder");
      await choose({ type: "reorder", key });
      expect(kind).toBe("payments");
      await choose({ type: "payment", method: "wallet" });
      await choose({ type: "approve" });
      expect(kind).toBe("recovery");
      await command("/delete_data");
      expect(kind).toBe("delete");
      await choose({ type: "erase" });
      expect(kind).toBe("deleted");
      await db.transaction(owner, async (r) => {
        expect(await r.list("checkout_guards")).toHaveLength(1);
        expect(await r.list("oauth_tokens")).toHaveLength(0);
        expect(await r.list("orders")).toHaveLength(0);
      });
      await command("/track");
      expect(kind).toBe("recovery");
      await choose({ type: "checkedNoOrder" });
      await db.transaction(owner, async (r) => {
        expect(await r.list("checkout_guards")).toHaveLength(0);
        expect(await r.list("channel_users")).toHaveLength(0);
      });
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
