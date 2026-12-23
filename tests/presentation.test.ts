import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "../src/channels/telegram/presentation.js";
import type { Action } from "../src/channels/telegram/commands.js";
import { telegram } from "../src/channels/telegram/adapter.js";
import { updates } from "../src/channels/telegram/tracking.js";
import { loadConfig } from "../src/config/env.js";
import { openStorage } from "../src/storage/factory.js";
import { ordering } from "../src/core/ordering.js";
import { oauth } from "../src/auth/oauth.js";
import { discover } from "../src/auth/discovery.js";
import {
  normalizeCart,
  type Args,
  type Call,
} from "../src/providers/chowdeck.js";

function capture(kind: string, data: unknown) {
  const bound: Array<{ token: string; action: Action }> = [];
  const output = render({ kind, data }, (action) => {
    const token = `tok_${bound.length}`;
    bound.push({ token, action });
    return token;
  });
  return { output, bound, actions: bound.map((b) => b.action) };
}

describe("Telegram presentation renderer", () => {
  it("renders addresses, suggestions, resolved, and selected models with valid actions", () => {
    const addresses = capture("addresses", [
      { id: 7, tag: "Home", street: "10 Admiralty Way", city: "Lagos" },
    ]);
    expect(addresses.output.text).toContain("10 Admiralty Way");
    expect(addresses.actions).toEqual([
      { type: "selectAddress", id: 7 },
      { type: "prompt", field: "address" },
      { type: "back" },
    ]);

    const suggestions = capture("suggestions", [
      { place_id: "place_abc", description: "10 Admiralty Way, Lekki" },
    ]);
    expect(suggestions.actions).toContainEqual({
      type: "resolve",
      place_id: "place_abc",
    });

    const resolvedFields = {
      street: "10 Admiralty Way",
      pretty_name: "Home",
      city: "Lagos",
      state: "Lagos",
      country: "Nigeria",
      latitude: 6.4474,
      longitude: 3.4723,
      tag: "Home",
    };
    const resolved = capture("resolved", resolvedFields);
    expect(resolved.actions).toContainEqual({
      type: "address",
      fields: resolvedFields,
    });

    const incomplete = capture("resolved", { street: "Only street" });
    expect(incomplete.actions.some((a) => a.type === "address")).toBe(false);

    const selected = capture("selected", {
      address: 7,
      selectedAddress: {
        id: 7,
        area: { name: "Lekki" },
        city: "Lagos",
        state: "Lagos",
        street: "Private street",
      },
    });
    expect(selected.output.text).toContain("Delivery area: Lekki, Lagos\n");
    expect(selected.output.text).not.toMatch(/#7|Private street/);
    expect(
      capture("home", { address: 7, selectedAddress: { id: 8, city: "Wrong" } })
        .output.text,
    ).not.toMatch(/#7|Wrong/);
    expect(selected.actions).toContainEqual({
      type: "prompt",
      field: "search",
    });
  });

  it("renders paginated restaurant results and menu items with valid modifiers", () => {
    const page0 = capture("results", {
      page: 0,
      total: 8,
      results: [
        {
          id: 12,
          name: "Mama Put",
          rating: 4.7,
          eta: "25 mins",
          delivery_fee: 150000,
          currency: "NGN",
        },
      ],
    });
    expect(page0.output.text).toContain("Mama Put");
    expect(page0.output.text).toContain("₦1,500.00");
    expect(page0.actions).toContainEqual({ type: "vendor", id: 12 });
    expect(page0.actions).toContainEqual({ type: "page", page: 1 });
    expect(page0.actions.some((a) => a.type === "page" && a.page === -1)).toBe(
      false,
    );

    const lastPage = capture("results", {
      page: 1,
      total: 8,
      results: [{ id: 13, name: "Grill House" }],
    });
    expect(lastPage.actions).toContainEqual({ type: "page", page: 0 });
    expect(
      lastPage.actions.some((a) => a.type === "page" && a.page === 2),
    ).toBe(false);

    const menu = capture("menu", {
      vendor_name: "Mama Put",
      currency: "NGN",
      categories: [{ id: 4, name: "Rice Dishes" }],
      items: [
        {
          item_id: 99,
          name: "Jollof Rice",
          price: 250000,
          modifier_groups: [
            {
              id: 21,
              required: true,
              min_selection: 1,
              options: [
                { id: 301, name: "Chicken" },
                { id: 302, name: "Beef" },
              ],
            },
          ],
        },
      ],
    });
    expect(menu.output.text).toContain("Jollof Rice");
    expect(menu.output.text).toContain("₦2,500.00");
    expect(menu.actions).toContainEqual({ type: "category", id: 4 });
    expect(menu.actions).toContainEqual({
      type: "add",
      item: {
        item_id: 99,
        type: "menu",
        quantity: 1,
        modifiers: [{ id: 301, menu_group_id: 21, quantity: 1 }],
      },
    });
    expect(menu.actions).toContainEqual({
      type: "add",
      item: {
        item_id: 99,
        type: "menu",
        quantity: 1,
        modifiers: [{ id: 302, menu_group_id: 21, quantity: 1 }],
      },
    });
    const longMenu = capture("menu", {
      vendorName: "Lagos Bistro",
      page: 0,
      menu: Array.from({ length: 12 }, (_, idx) => ({
        item_id: idx + 1,
        name: `Dish ${idx + 1}`,
        price: 250000,
        currency: "NGN",
      })),
    });
    expect(longMenu.output.text).toContain(
      "Lagos Bistro · Page 1/3 (12 items)",
    );
    expect(longMenu.output.text).toContain("5. Dish 5");
    expect(longMenu.output.text).not.toContain("6. Dish 6");
    expect(longMenu.actions).toContainEqual({ type: "menuPage", page: 1 });
    expect(
      longMenu.actions.some((a) => a.type === "menuPage" && a.page === -1),
    ).toBe(false);

    const menuPage1 = capture("menu", {
      vendorName: "Lagos Bistro",
      page: 1,
      menu: Array.from({ length: 12 }, (_, idx) => ({
        item_id: idx + 1,
        name: `Dish ${idx + 1}`,
        price: 250000,
        currency: "NGN",
      })),
    });
    expect(menuPage1.output.text).toContain("Page 2/3");
    expect(menuPage1.output.text).toContain("6. Dish 6");
    expect(menuPage1.output.text).toContain("10. Dish 10");
    expect(menuPage1.output.text).not.toContain("11. Dish 11");
    expect(menuPage1.actions).toContainEqual({ type: "menuPage", page: 0 });
    expect(menuPage1.actions).toContainEqual({ type: "menuPage", page: 2 });
  });

  it("renders cart indices including zero removal, vouchers, and prompts safely", () => {
    const emptyCart = capture("cart", null);
    expect(emptyCart.output.text.toLowerCase()).toContain("empty");
    expect(emptyCart.actions).toEqual([
      { type: "prompt", field: "search" },
      { type: "back" },
    ]);

    const cart = capture("cart", {
      vendor_id: 12,
      vendor_name: "Mama Put",
      address_id: 7,
      currency: "NGN",
      total: 500000,
      items: [
        { item_id: 99, name: "Jollof Rice", quantity: 2 },
        { item_id: 100, name: "Plantain", quantity: 1 },
      ],
    });
    expect(cart.output.text).toContain("₦5,000.00");
    expect(cart.actions).toContainEqual({
      type: "quantity",
      index: 0,
      quantity: 1,
    });
    expect(cart.actions).toContainEqual({
      type: "quantity",
      index: 0,
      quantity: 3,
    });
    expect(cart.actions).toContainEqual({
      type: "quantity",
      index: 0,
      quantity: 0,
    });
    expect(cart.actions).toContainEqual({
      type: "quantity",
      index: 1,
      quantity: 0,
    });
    expect(cart.actions).toContainEqual({
      type: "prompt",
      field: "vendorNote",
    });
    expect(cart.actions).toContainEqual({
      type: "prompt",
      field: "deliveryNote",
    });

    const vouchers = capture("vouchers", {
      currency: "NGN",
      offers: [
        { code: "PROMO1", security_question: "What city?" },
        { code: "OPEN2", amount: 50000 },
      ],
      balances: [{ code: "SAVE500", balance: 50000 }],
    });
    expect(vouchers.actions).toContainEqual({
      type: "claim",
      code: "PROMO1",
      question: "What city?",
    });
    expect(vouchers.actions).toContainEqual({ type: "claim", code: "OPEN2" });
    expect(vouchers.actions).toContainEqual({
      type: "apply",
      codes: ["SAVE500"],
    });

    const tipPrompt = capture("prompt", { field: "tip" });
    expect(tipPrompt.output.text.toLowerCase()).toContain("reply directly");
    expect(tipPrompt.output.text.toLowerCase()).toContain("minor units");
    expect(tipPrompt.actions).toEqual([{ type: "back" }]);

    const answerPrompt = capture("prompt", {
      field: "answer",
      question: "What city?",
    });
    expect(answerPrompt.output.text).toContain("What city?");
    expect(answerPrompt.output.text.toLowerCase()).toContain("reply directly");
  });

  it("renders eligible payments with split options and binds approve/cancel only on approvals", () => {
    const payments = capture("payments", {
      cart: {
        vendor_name: "Mama Put",
        currency: "NGN",
        total: 300000,
        items: [{ item_id: 1, quantity: 1 }],
      },
      tip: 50000,
      codes: ["SAVE500"],
      options: [
        { method: "wallet", balance: 100000, eligible: true },
        {
          method: "card",
          id: 55,
          brand: "Visa",
          last4: "4242",
          eligible: true,
          split_eligible: true,
        },
        {
          method: "card",
          id: 56,
          brand: "Mastercard",
          last4: "9999",
          eligible: false,
        },
      ],
    });
    expect(payments.actions).toContainEqual({
      type: "payment",
      method: "wallet",
    });
    expect(payments.actions).toContainEqual({
      type: "payment",
      method: "card",
      card: 55,
      split: false,
    });
    expect(payments.actions).toContainEqual({
      type: "payment",
      method: "card",
      card: 55,
      split: true,
    });
    expect(
      payments.actions.some((a) => a.type === "payment" && a.card === 56),
    ).toBe(false);
    expect(
      payments.actions.some((a) => a.type === "approve" || a.type === "cancel"),
    ).toBe(false);

    const checkout = capture("checkout", {
      cart: {
        vendor_name: "Mama Put",
        address_id: 7,
        items: [{ item_id: 99, name: "Jollof Rice", quantity: 2 }],
      },
      amounts: { subtotal: 500000, delivery_fee: 100000, total: 600000 },
      currency: "NGN",
      total: "₦6,000.00",
      payment: "Visa •••• 4242",
      expires: Date.now() + 180000,
    });
    expect(checkout.output.text).toContain("₦6,000.00");
    expect(checkout.output.text).toContain("Visa •••• 4242");
    expect(checkout.output.text).toContain("Delivery Fee: ₦1,000.00");
    expect(checkout.actions).toEqual([{ type: "approve" }, { type: "cancel" }]);

    const addressApproval = capture("address", {
      street: "10 Admiralty Way",
      pretty_name: "Home",
      city: "Lagos",
      state: "Lagos",
      country: "Nigeria",
      latitude: 6.4474,
      longitude: 3.4723,
      expires: Date.now() + 180000,
    });
    expect(addressApproval.output.text).toContain("10 Admiralty Way");
    expect(addressApproval.actions).toEqual([
      { type: "approve" },
      { type: "cancel" },
    ]);
  });

  it("renders passive tracking without buttons, recovery warnings, deletion notice, orders, and ai/cancelled states", () => {
    const tracking = render(
      {
        kind: "tracking",
        data: {
          payment_status: "paid",
          fulfillment_status: "in_transit",
          is_terminal: 0,
          pin: "482910",
          timeline: [
            { time: "2026-12-15T20:00:00Z", title: "Order confirmed" },
            { time: null, title: "Delivered" },
          ],
        },
      },
      () => {
        throw Error("Passive tracker must not bind actions");
      },
    );
    expect(tracking.reply_markup).toBeUndefined();
    expect(tracking.text).toContain("Paid (verified)");
    expect(tracking.text).toContain("482910");
    expect(tracking.text).toContain("Order confirmed");
    expect(tracking.text).not.toContain("Delivered");

    const unknownRecovery = capture("recovery", {
      attempt: "att-1",
      order: null,
      status: "uncertain",
      warning: "A second order could charge you twice.",
    });
    expect(unknownRecovery.output.text).toContain("charge you twice");
    expect(unknownRecovery.actions).toEqual([
      { type: "prompt", field: "order" },
      { type: "checkedNoOrder" },
      { type: "back" },
    ]);

    const knownRecovery = capture("recovery", {
      attempt: "att-2",
      order: "ORD-99",
      status: "uncertain",
      warning: "A second order could charge you twice.",
    });
    expect(knownRecovery.actions).toEqual([
      { type: "prompt", field: "order" },
      { type: "back" },
    ]);

    const del = capture("delete", { deferred: true });
    expect(del.output.text.toLowerCase()).toContain("retained");
    expect(del.actions).toEqual([{ type: "erase" }, { type: "back" }]);

    const orders = capture("orders", [
      { key: "k1", vendor: "Mama Put", status: "preparing", payment: "paid" },
    ]);
    expect(orders.actions).toEqual([
      { type: "track", key: "k1" },
      { type: "back" },
    ]);

    const history = capture("history", [
      { key: "k1", vendor: "Mama Put", total: 600000, currency: "NGN" },
    ]);
    expect(history.actions).toEqual([
      { type: "reorder", key: "k1" },
      { type: "back" },
    ]);

    const home = capture("home", {
      linked: true,
      address: 7,
      aiAvailable: true,
      aiEnabled: false,
      hasUnresolved: false,
    });
    expect(home.actions).toContainEqual({ type: "command", name: "address" });
    expect(home.actions).toContainEqual({ type: "prompt", field: "search" });
    expect(home.actions).toContainEqual({ type: "command", name: "cart" });
    expect(home.actions).toContainEqual({ type: "command", name: "checkout" });

    const ai = capture("ai", { available: false, enabled: false });
    expect(ai.output.text.toLowerCase()).toContain("not configured");

    const aiConsent = capture("ai", {
      available: true,
      linked: true,
      provider: "gemini",
      model: "gemini-2.5-flash",
      endpoint:
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
      enabled: false,
      requiresConsent: true,
    });
    expect(aiConsent.output.text).toContain("gemini-2.5-flash");
    expect(aiConsent.actions).toContainEqual({
      type: "command",
      name: "ai",
      input: "on",
    });

    const aiFallback = capture("aiFallback", {
      commands: ["/address", "/search", "/cart", "/checkout"],
    });
    expect(aiFallback.actions).toContainEqual({
      type: "command",
      name: "search",
    });

    const deleted = capture("deleted", {});
    expect(deleted.output.text.toLowerCase()).toContain("deleted");

    const cancelled = capture("cancelled", {});
    expect(cancelled.output.text.toLowerCase()).toContain("cancelled");
  });

  it.each([1, 2, "live", "cart"])("menu flow: %s", async (count) => {
    const dir = mkdtempSync(join(tmpdir(), "pres-"));
    const cfg = loadConfig({
      ...(typeof count === "string"
        ? {
            CHOWDECK_ENV: "production",
            CHOWDECK_LIVE_READ_ONLY: count === "live" ? "true" : "false",
            CHOWDECK_LIVE_CART: count === "cart" ? "true" : "false",
            TELEGRAM_ALLOWED_USER_IDS: "42",
          }
        : {}),
      SQLITE_PATH:
        typeof count === "string"
          ? "./data/live-readonly.sqlite"
          : join(dir, "db"),
      PUBLIC_BASE_URL: "https://example.org",
      TELEGRAM_BOT_TOKEN: "mock",
      ENCRYPTION_ACTIVE_KEY_ID: "a",
      ENCRYPTION_KEYS_JSON: JSON.stringify({
        a: Buffer.alloc(32, 7).toString("base64"),
      }),
    });
    const db = await openStorage({ ...cfg, SQLITE_PATH: join(dir, "db") });
    try {
      const owner = {
        user_id: "tg-42",
        environment: cfg.CHOWDECK_ENV,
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
          generation: "g1",
          access_token_enc: "mock",
          access_expires_at: 9999999999999,
          updated_at: 1,
          refresh_in_progress: 0,
          scopes: count === "cart" ? "cart:write" : "mock",
        });
      });

      let cart: Args | null = null;
      let failSearch = false;
      let failPrepare = false;
      let confirmed = 0;
      const calls: string[] = [];
      const call: Call = async (name, args) => {
        calls.push(name);
        switch (name) {
          case "get_saved_addresses":
            return [
              { id: 1, tag: "Home", street: "10 Admiralty Way", city: "Lagos" },
              { id: 2, tag: "Office", street: "20 Admiralty Way" },
            ].slice(0, typeof count === "string" ? 1 : Number(count));
          case "search_restaurants":
            expect(args.address_id).toBe(1);
            if (failSearch) throw Error("Temporary failure");
            return [{ id: 2, name: "Mama Put" }];
          case "get_restaurant_menu":
            return {
              vendor_name: "Mama Put",
              currency: "NGN",
              items: [{ item_id: 3, name: "Jollof", price: 100000 }],
            };
          case "get_cart":
            if (count === "cart") {
              const line = (cart?.items as Args[] | undefined)?.[0];
              if (!line?.quantity)
                return normalizeCart({ cart_items: [], bag_information: {} });
              return normalizeCart({
                id: 4,
                vendor_id: 2,
                address_id: 1,
                currency: "NGN",
                total_price: 550000 * Number(line.quantity),
                customer_vendor_note: null,
                customer_delivery_note: null,
                cart_items: [
                  {
                    ...line,
                    pack_reference: "pack",
                    menu_group_id: null,
                    name: "Caribbean Fried  Rice ",
                    price_per_quantity: 550000,
                  },
                ],
                bag_information: {},
              });
            }
            return cart;
          case "create_cart":
          case "update_cart":
            cart = {
              ...JSON.parse(JSON.stringify(args)),
              cart_id: 4,
              vendor_name: "Mama Put",
              currency: "NGN",
              total: 100000,
            };
            return cart;
          case "get_payment_options":
            return [{ method: "wallet", balance: 500000, eligible: true }];
          case "prepare_checkout":
            if (failPrepare) throw Error("Restaurant closed");
            return {
              checkout_id: 5,
              expires_at: new Date(Date.now() + 60000).toISOString(),
              quote: {
                fingerprint: "b".repeat(64),
                currency: "NGN",
                amounts: { subtotal: 100000, total: 100000 },
              },
              payment: { label: "Wallet" },
            };
          case "confirm_checkout":
            confirmed++;
            return { order_id: 777 };
          case "get_order_status":
            return { status: "preparing", delivery_pin: "123456" };
          case "get_checkout_status":
            return {
              payment_status: "paid",
              time_payment_confirmed: "2026-12-15T20:00:00Z",
            };
          case "get_order_timeline":
            return [
              { time: "2026-12-15T20:00:00Z", title: "Accepted" },
              { time: null, title: "Delivered" },
            ];
          default:
            throw Error("Unexpected tool: " + name);
        }
      };

      const orders = ordering(
        db,
        (_, job) => job("g1", call),
        cfg.CHOWDECK_ENV,
      );
      const origin =
        typeof count === "string"
          ? "https://api.chowdeck.com"
          : "https://console-api.chowdeck.com";
      const scopes_supported = [
        "cart:write",
        "addresses:read",
        "catalog:read",
        "orders:read",
      ];
      const auth = oauth(
        db,
        cfg,
        await discover(cfg, async (url) =>
          String(url).includes("protected-resource")
            ? Response.json({
                resource: origin + "/mcp",
                authorization_servers: [origin],
                scopes_supported,
              })
            : Response.json({
                issuer: origin,
                authorization_endpoint: origin + "/oauth/authorize",
                token_endpoint: origin + "/oauth/token",
                client_id_metadata_document_supported: true,
                code_challenge_methods_supported: ["S256"],
                scopes_supported,
              }),
        ),
      );

      type SentMsg = {
        id: number;
        text: string;
        buttons: Array<{ text: string; data: string }>;
      };
      const sent: SentMsg[] = [];
      let edits = 0;
      let updateId = 0;

      const { bot } = telegram(cfg, auth, { db, orders, render });
      bot.botInfo = {
        id: 99,
        is_bot: true,
        first_name: "Delvry",
        username: "delvry_bot",
      } as typeof bot.botInfo;

      const removed: number[] = [];
      let helper = 900;
      const alerts: string[] = [];
      bot.api.config.use(async (_, method, payload) => {
        if (
          method === "answerCallbackQuery" &&
          "show_alert" in payload &&
          payload.show_alert &&
          "text" in payload
        )
          alerts.push(String(payload.text));
        if (method === "deleteMessage" && "message_id" in payload)
          removed.push(Number(payload.message_id));
        if (
          method === "sendMessage" &&
          "reply_markup" in payload &&
          payload.reply_markup &&
          "force_reply" in payload.reply_markup
        ) {
          expect(payload.reply_markup.force_reply).toBe(true);
          return { ok: true, result: { message_id: ++helper } as never };
        }
        if (method === "editMessageText" && "text" in payload) {
          edits++;
          const markup = (
            payload as {
              reply_markup?: {
                inline_keyboard?: Array<
                  Array<{ text: string; callback_data?: string }>
                >;
              };
            }
          ).reply_markup;
          const buttons = (markup?.inline_keyboard ?? [])
            .flat()
            .filter((b): b is { text: string; callback_data: string } =>
              Boolean(b.callback_data),
            )
            .map((b) => ({ text: b.text, data: b.callback_data }));
          const messageId = Number(
            (payload as { message_id: number }).message_id,
          );
          const existing = sent.find((m) => m.id === messageId);
          if (existing) {
            existing.text = String(payload.text);
            existing.buttons = buttons;
          }
          return { ok: true, result: true as never };
        }
        if (method === "sendMessage" && "text" in payload) {
          const markup = (
            payload as {
              reply_markup?: {
                inline_keyboard?: Array<
                  Array<{ text: string; callback_data?: string }>
                >;
              };
            }
          ).reply_markup;
          const buttons = (markup?.inline_keyboard ?? [])
            .flat()
            .filter((b): b is { text: string; callback_data: string } =>
              Boolean(b.callback_data),
            )
            .map((b) => ({ text: b.text, data: b.callback_data }));
          const id = sent.length + 1;
          sent.push({ id, text: String(payload.text), buttons });
          return { ok: true, result: { message_id: id } as never };
        }
        return { ok: true, result: true as never };
      });

      const from = { id: 42, is_bot: false, first_name: "Alice" };
      const chat = { id: 42, type: "private" as const, first_name: "Alice" };
      const last = () => sent[sent.length - 1]!;
      const cmd = (text: string) =>
        bot.handleUpdate({
          update_id: ++updateId,
          message: {
            date: 1,
            from,
            chat,
            message_id: sent.length + 100,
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
      const click = (labelFragment: string) => {
        const msg = last();
        const btn = msg.buttons.find((b) => b.text.includes(labelFragment));
        if (!btn)
          throw Error(
            `Missing button "${labelFragment}" in: ${msg.buttons.map((b) => b.text).join(", ")}`,
          );
        expect(Buffer.byteLength(btn.data)).toBeLessThanOrEqual(64);
        return bot.handleUpdate({
          update_id: ++updateId,
          callback_query: {
            id: String(updateId),
            from,
            chat_instance: "c1",
            message: { date: 1, from, chat, message_id: msg.id },
            data: btn.data,
          },
        });
      };

      await cmd("/home");
      const homeMsgId = last().id;
      if (count === "cart") {
        expect(last().text).toContain("browsing & cart enabled");
        expect(last().buttons.some((b) => b.text.includes("Checkout"))).toBe(
          false,
        );
      }
      if (count === "live") {
        expect(last().text).toContain("read-only mode");
        expect(last().buttons.some((b) => b.text.includes("My Cart"))).toBe(
          false,
        );
        expect(last().buttons.some((b) => b.text.includes("Checkout"))).toBe(
          false,
        );
      }
      await click("Search Food");
      if (count === 2) {
        expect(helper).toBe(900);
        await click("10 Admiralty Way");
      }
      expect(helper).toBe(901);
      expect(last().id).toBe(homeMsgId);
      await click("← Back");
      expect(removed).toEqual([901]);
      expect(last().id).toBe(homeMsgId);
      if (count === 2) {
        expect(last().text).toContain("Saved Delivery Addresses");
        await click("← Back");
      }
      expect(last().text).toContain("Chowdeck Menu");
      expect(last().text).toContain("Delivery area: Lagos");
      await click("Addresses");
      expect(last().id).toBe(homeMsgId);
      if (count === "cart" || count === "live") {
        expect(last().buttons.some((b) => b.text.includes("Add Address"))).toBe(
          false,
        );
      }
      await click("10 Admiralty Way");
      expect(last().id).toBe(homeMsgId);
      const searchText = (id: number, target?: number) =>
        bot.handleUpdate({
          update_id: ++updateId,
          message: {
            date: 1,
            from,
            chat,
            message_id: id,
            text: "Jollof Rice",
            reply_to_message:
              target === undefined
                ? undefined
                : {
                    date: 1,
                    chat,
                    message_id: target,
                    reply_to_message: undefined,
                  },
          },
        });
      await click("Search Food");
      await searchText(501, 901);
      expect(removed).toEqual([901]);
      failSearch = true;
      await searchText(510, 902);
      expect(removed).toEqual([901]);
      expect(last().text).toContain("Request failed");
      sent.pop();
      failSearch = false;
      await searchText(502, 902);
      expect(last().id).toBe(homeMsgId);
      expect(last().text).toContain("Restaurants");
      expect(removed).toEqual([901, 902, 502]);
      await click("New Search");
      await searchText(503);
      expect(last().text).toContain("Restaurants");
      expect(removed).toEqual([901, 902, 502, 903, 503]);
      await cmd("/search jollof");
      expect(removed).toContain(101);
      const browseMsgId = last().id;
      await click("Mama Put");
      expect(last().id).toBe(browseMsgId);
      expect(last().text).toContain("Mama Put");
      await click("← Back");
      expect(last().id).toBe(browseMsgId);
      expect(last().text).toContain("Restaurants");
      await click("Mama Put");
      expect(last().id).toBe(browseMsgId);
      if (count === "live") {
        expect(last().buttons.some((b) => b.text.includes("1. Jollof"))).toBe(
          false,
        );
        expect(last().buttons.some((b) => b.text.includes("Cart"))).toBe(false);
        expect(last().buttons.some((b) => b.text.includes("Checkout"))).toBe(
          false,
        );
        await click("← Back");
        expect(last().text).toContain("Restaurants");
        await cmd("/cart");
        expect(last().text).toContain("read-only");
        await cmd("/checkout");
        expect(last().text).toContain("disabled");
        expect(calls).not.toContain("get_cart");
        expect(cart).toBeNull();
        return;
      }
      const staleMenuBtn = last().buttons.find((b) =>
        b.text.includes("1. Jollof"),
      )!;
      await click("1. Jollof");
      if (count === "cart") {
        expect(calls).toContain("create_cart");
        expect(last().text).toContain("Cart · Mama Put");
        expect(last().text).toContain("Caribbean Fried Rice ×1");
        expect(last().buttons.some((b) => b.text.includes("Checkout"))).toBe(
          false,
        );
        // Clicking a superseded menu button shows an alert instead of failing silently.
        await bot.handleUpdate({
          update_id: ++updateId,
          callback_query: {
            id: String(updateId),
            from,
            chat_instance: "c1",
            message: { date: 1, from, chat, message_id: browseMsgId - 1 },
            data: staleMenuBtn.data,
          },
        });
        expect(alerts.at(-1)).toContain("no longer active");
        await click("1 · ➕");
        expect(calls).toContain("update_cart");
        expect(last().text).toContain("Caribbean Fried Rice ×2");
        expect(last().text).toContain("₦11,000.00");
        await click("1 · ➖");
        expect(last().text).toContain("Caribbean Fried Rice ×1");
        await click("1 · 🗑️");
        expect(last().text).toContain("Your cart is empty");
        await cmd("/checkout");
        expect(last().text).toContain("disabled");
        expect(calls).not.toContain("get_payment_options");
        expect(confirmed).toBe(0);
        return;
      }
      expect(last().id).toBe(browseMsgId);
      await click("Checkout");
      expect(last().id).toBe(browseMsgId);
      await click("← Back");
      expect(last().id).toBe(browseMsgId);
      expect(last().text).toContain("Cart");
      await click("Checkout");
      expect(last().id).toBe(browseMsgId);
      // If a non-approval callback fails (e.g. closed restaurant on prepare_checkout), buttons stay active.
      failPrepare = true;
      await click("Wallet");
      failPrepare = false;
      expect(last().text).toContain("Request failed");
      sent.pop();
      await click("Cart");
      expect(last().id).toBe(browseMsgId);
      expect(last().text).toContain("Cart");
      await click("Checkout");
      expect(last().id).toBe(browseMsgId);
      await click("Wallet");
      expect(last().text).toContain("₦1,000.00");
      await click("Confirm & Pay");
      expect(confirmed).toBe(1);

      await click("Track: Mama Put");
      expect(last().text).toContain("123456");
      expect(last().buttons).toHaveLength(0);

      const editsBefore = edits;
      const publish = updates(bot, db, cfg, render);
      const row = (await db.transaction(owner, (r) => r.list("orders")))[0]!;
      const state = await orders({
        sender: "42",
        chat: "42",
        private: true,
      }).track(String(row.id), true);
      await publish("42", String(row.id), last().id, state);
      expect(edits - editsBefore).toBe(1);
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
