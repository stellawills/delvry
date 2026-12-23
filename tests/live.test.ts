import { it, expect, vi } from "vitest";
import { loadConfig } from "../src/config/env.js";
import { discover } from "../src/auth/discovery.js";
import { transport } from "../src/mcp/client.js";
import { oauth } from "../src/auth/oauth.js";
import { openStorage } from "../src/storage/factory.js";
import { ordering } from "../src/core/ordering.js";
import { createRuntime } from "../src/runtime.js";
import { telegram } from "../src/channels/telegram/adapter.js";
import { render } from "../src/channels/telegram/presentation.js";
import {
  chowdeck,
  chowdeckLivePolicy,
  chowdeckOAuthSpec,
} from "../src/providers/chowdeck.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const settings = {
  CHOWDECK_ENV: "production",
  CHOWDECK_LIVE_READ_ONLY: "true",
  TELEGRAM_ALLOWED_USER_IDS: "42",
  SQLITE_PATH: "./data/live-readonly.sqlite",
  PUBLIC_BASE_URL: "https://bot.example.org",
  ENCRYPTION_ACTIVE_KEY_ID: "a",
  ENCRYPTION_KEYS_JSON: JSON.stringify({
    a: Buffer.alloc(32, 1).toString("base64"),
  }),
};
const cfg = loadConfig(settings);
const origin = "https://api.chowdeck.com";
it("requires explicit isolated single-user live mode", () => {
  for (const change of [
    { CHOWDECK_LIVE_READ_ONLY: undefined },
    { TELEGRAM_ALLOWED_USER_IDS: undefined },
    { TELEGRAM_ALLOWED_USER_IDS: "42,43" },
    { SQLITE_PATH: "data/sandbox.sqlite" },
    { CHOWDECK_ENV: "sandbox", CHOWDECK_LIVE_READ_ONLY: "false" },
    { DATABASE_TYPE: "postgres", DATABASE_URL: "postgres://localhost/test" },
    { LLM_PROVIDER: "openai", LLM_API_KEY: "test", LLM_MODEL: "test" },
    { ENCRYPTION_ACTIVE_KEY_ID: undefined, ENCRYPTION_KEYS_JSON: undefined },
  ])
    expect(() => loadConfig({ ...settings, ...change })).toThrow();
});
it("requests only read scopes and refuses a broader token before linking", async () => {
  const request: typeof fetch = async (url) => {
    expect(String(url).startsWith(origin + "/")).toBe(true);
    if (String(url).endsWith("/oauth/token"))
      return Response.json({
        token_type: "Bearer",
        access_token: "a",
        refresh_token: "b",
        expires_in: 3600,
        scope: "addresses:read cart:write",
      });
    return Response.json({
      resource: origin + "/mcp",
      authorization_servers: [origin],
      issuer: origin,
      authorization_endpoint: origin + "/oauth/authorize",
      token_endpoint: origin + "/oauth/token",
      client_id_metadata_document_supported: true,
      code_challenge_methods_supported: ["S256"],
      scopes_supported: [
        "addresses:read",
        "catalog:read",
        "orders:read",
        "cart:write",
        "addresses:write",
        "checkout:write",
      ],
    });
  };
  const d = await discover(cfg, request);
  const dir = mkdtempSync(join(tmpdir(), "live-test-"));
  const db = await openStorage({
    ...cfg,
    SQLITE_PATH: join(dir, "temp.sqlite"),
  });
  try {
    const auth = oauth(db, cfg, d, request);
    const login = new URL(await auth.login("42"));
    expect(login.searchParams.get("scope")).toBe(
      "addresses:read catalog:read orders:read",
    );
    const deliver = vi.fn();
    await expect(
      auth.callback(
        new URLSearchParams({
          state: login.searchParams.get("state")!,
          code: "test",
          iss: origin,
        }),
        deliver,
      ),
    ).rejects.toThrow("Unexpected live grant");
    expect(deliver).not.toHaveBeenCalled();
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
it("blocks non-allowlisted dispatch before network access", async () => {
  const request = vi.fn(async () => new Response(null, { status: 403 }));
  const send = transport(origin + "/mcp", "test", request, () => "");
  for (const name of [
    "confirm_checkout",
    "prepare_checkout",
    "get_payment_options",
    "get_cart",
    "create_cart",
    "update_cart",
    "save_address",
    "claim_voucher",
    "discover_vouchers",
    "unknown",
  ])
    await expect(send("tools/call", { name })).rejects.toThrow("Read-only");
  await expect(send("unknown", {})).rejects.toThrow("Read-only");
  expect(request).not.toHaveBeenCalled();
  for (const name of [
    "get_saved_addresses",
    "search_restaurants",
    "get_restaurant_menu",
    "get_order_status",
    "get_order_timeline",
  ])
    await expect(send("tools/call", { name })).rejects.toMatchObject({
      status: 403,
    });
  expect(request).toHaveBeenCalledTimes(5);
});
it("enables cart tools only in explicit live cart mode and never enables payment", async () => {
  const mode = {
    ...settings,
    CHOWDECK_LIVE_READ_ONLY: "false",
    CHOWDECK_LIVE_CART: "true",
  };
  expect(() =>
    loadConfig({ ...settings, CHOWDECK_LIVE_CART: "true" }),
  ).toThrow();
  expect(() => loadConfig({ ...mode, CHOWDECK_ENV: "sandbox" })).toThrow();
  const d = await discover(loadConfig(mode), async () =>
    Response.json({
      resource: origin + "/mcp",
      authorization_servers: [origin],
      issuer: origin,
      authorization_endpoint: origin + "/oauth/authorize",
      token_endpoint: origin + "/oauth/token",
      client_id_metadata_document_supported: true,
      code_challenge_methods_supported: ["S256"],
      scopes_supported: [
        "addresses:read",
        "catalog:read",
        "orders:read",
        "cart:write",
        "checkout:write",
        "addresses:write",
      ],
    }),
  );
  expect(d.scope).toBe("addresses:read catalog:read orders:read cart:write");
  const request = vi.fn(async () => new Response(null, { status: 403 }));
  const send = transport(d.resource, "fixture", request, () => "", true);
  for (const name of [
    "prepare_checkout",
    "confirm_checkout",
    "get_checkout_status",
    "get_payment_options",
    "get_voucher_balances",
    "claim_voucher",
    "save_address",
    "unknown",
  ])
    await expect(send("tools/call", { name })).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
  for (const name of [
    "create_cart",
    "update_cart",
    "get_cart",
    "discover_vouchers",
  ])
    await expect(send("tools/call", { name })).rejects.toMatchObject({
      status: 403,
    });
  expect(request).toHaveBeenCalledTimes(4);
});

it("allows checkout preview tools only in explicit live checkout preview mode and hard-blocks confirm_checkout", async () => {
  const previewSettings = {
    ...settings,
    CHOWDECK_LIVE_READ_ONLY: "false",
    CHOWDECK_LIVE_CART: "false",
    CHOWDECK_LIVE_CHECKOUT_PREVIEW: "true",
  };
  // Mutually exclusive with read-only / cart modes and forbidden in sandbox.
  expect(() =>
    loadConfig({ ...previewSettings, CHOWDECK_LIVE_READ_ONLY: "true" }),
  ).toThrow();
  expect(() =>
    loadConfig({ ...previewSettings, CHOWDECK_LIVE_CART: "true" }),
  ).toThrow();
  expect(() =>
    loadConfig({ ...previewSettings, CHOWDECK_ENV: "sandbox" }),
  ).toThrow();

  const previewCfg = loadConfig(previewSettings);
  const d = await discover(previewCfg, async () =>
    Response.json({
      resource: origin + "/mcp",
      authorization_servers: [origin],
      issuer: origin,
      authorization_endpoint: origin + "/oauth/authorize",
      token_endpoint: origin + "/oauth/token",
      client_id_metadata_document_supported: true,
      code_challenge_methods_supported: ["S256"],
      scopes_supported: [
        "addresses:read",
        "catalog:read",
        "orders:read",
        "cart:write",
        "addresses:write",
        "checkout:write",
      ],
    }),
  );
  expect(d.scope).toBe(
    "addresses:read catalog:read orders:read cart:write checkout:write",
  );

  // Layer 1 (MCP policy): allows get_payment_options & prepare_checkout, hard-blocks confirm_checkout/claim_voucher/save_address.
  const policy = chowdeckOAuthSpec.mcpPolicy(previewCfg, d.scope);
  const request = vi.fn(async () => new Response(null, { status: 403 }));
  const send = transport(d.resource, "fixture", request, () => "", policy);
  for (const blocked of [
    "confirm_checkout",
    "claim_voucher",
    "save_address",
    "get_checkout_status",
    "get_voucher_balances",
  ]) {
    await expect(send("tools/call", { name: blocked })).rejects.toThrow();
  }
  expect(request).not.toHaveBeenCalled();
  for (const allowed of ["get_payment_options", "prepare_checkout"]) {
    await expect(send("tools/call", { name: allowed })).rejects.toMatchObject({
      status: 403,
    });
  }
  expect(request).toHaveBeenCalledTimes(2);

  // Layer 2 (core ordering): allows prepare() quote staging, hard-blocks act(..., true) approval.
  const dir = mkdtempSync(join(tmpdir(), "live-preview-"));
  const db = await openStorage(
    { ...previewCfg, SQLITE_PATH: join(dir, "preview.sqlite") },
    undefined,
    "production",
  );
  try {
    await db.transaction(
      { user_id: "tg-42", provider: "chowdeck", environment: "production" },
      async (r) => {
        await r.insert("channel_users", {
          channel: "telegram",
          external_user_id: "42",
          ai_enabled: 0,
          created_at: 1,
        });
      },
    );
    const called: string[] = [];
    const provider = chowdeck(
      {
        connection: async (_id, job) =>
          job(
            {
              call: async (name) => {
                called.push(name);
                if (name === "get_cart")
                  return {
                    id: 10,
                    vendor_id: 2,
                    address_id: 1,
                    currency: "NGN",
                    total_price: 550000,
                    cart_items: [
                      {
                        item_id: 3,
                        type: "menu",
                        quantity: 1,
                        name: "Jollof",
                        price_per_quantity: 550000,
                      },
                    ],
                  };
                if (name === "prepare_checkout")
                  return {
                    checkout_id: 55,
                    expires_at: new Date(Date.now() + 60000).toISOString(),
                    quote: {
                      fingerprint: "a".repeat(64),
                      currency: "NGN",
                      amounts: {
                        subtotal: 550000,
                        delivery_fee: 100000,
                        total: 650000,
                      },
                    },
                    payment: { label: "Wallet" },
                  };
                throw Error("Forbidden tool reached: " + name);
              },
            },
            d.scope,
            "g-preview",
          ),
      },
      previewCfg,
    );
    const api = ordering(
      db,
      provider,
      "production",
    )({
      sender: "42",
      chat: "42",
      private: true,
    });
    let stagedCard: { kind: "checkout" | "address"; ref: string } | undefined;
    await api.prepare(2, { payment_method: "wallet" }, async (card) => {
      stagedCard = card;
      return "99";
    });
    expect(called).toEqual(["get_cart", "prepare_checkout"]);
    expect(stagedCard?.kind).toBe("checkout");

    // Approving checkout MUST fail closed without ever invoking confirm_checkout.
    await expect(api.act(stagedCard!, "99", true)).rejects.toThrow(
      "Chowdeck live policy disables allowCheckout",
    );
    // Cancelling the preview card succeeds cleanly.
    await api.act(stagedCard!, "99", false);
    expect(called).not.toContain("confirm_checkout");

    // Layer 3 (Telegram presentation): hides Confirm & Pay button and shows preview-only notice.
    const actions: unknown[] = [];
    const view = render(
      {
        kind: "checkout",
        data: {
          cart: { vendor_name: "Richtaste kitchen", items: [] },
          amounts: { subtotal: 550000, total: 650000 },
          currency: "NGN",
          total: "₦6,500.00",
          payment: "Wallet",
        },
      },
      (a) => {
        actions.push(a);
        return "tok";
      },
      {
        providerName: "Chowdeck",
        environment: "production",
        livePolicy: chowdeckLivePolicy(previewCfg),
      },
    );
    expect(view.text).toContain("Preview only");
    expect(actions).toEqual([{ type: "cancel" }]);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("supports multi-user and public production mode via CHOWDECK_LIVE_FULL with strict per-user isolation", async () => {
  const fullBase = {
    CHOWDECK_ENV: "production",
    CHOWDECK_LIVE_READ_ONLY: "false",
    CHOWDECK_LIVE_CART: "false",
    CHOWDECK_LIVE_CHECKOUT_PREVIEW: "false",
    CHOWDECK_LIVE_FULL: "true",
    SQLITE_PATH: "./data/production.sqlite",
    PUBLIC_BASE_URL: "https://bot.example.org",
    TELEGRAM_BOT_TOKEN: "12345:mock",
    ENCRYPTION_ACTIVE_KEY_ID: "a",
    ENCRYPTION_KEYS_JSON: JSON.stringify({
      a: Buffer.alloc(32, 1).toString("base64"),
    }),
  };

  // Public open access (no TELEGRAM_ALLOWED_USER_IDS), multi-user allowlist, Postgres, MySQL, and AI all work.
  expect(loadConfig(fullBase).TELEGRAM_ALLOWED_USER_IDS).toBeUndefined();
  expect(
    loadConfig({ ...fullBase, TELEGRAM_ALLOWED_USER_IDS: "42,43,44" })
      .TELEGRAM_ALLOWED_USER_IDS,
  ).toEqual(["42", "43", "44"]);
  expect(
    loadConfig({
      ...fullBase,
      DATABASE_TYPE: "postgres",
      DATABASE_URL: "postgres://localhost/delvry",
      LLM_PROVIDER: "openai",
      LLM_API_KEY: "test",
      LLM_MODEL: "gpt-4o-mini",
    }).DATABASE_TYPE,
  ).toBe("postgres");

  // Still fails closed on missing encryption, live-testing/sandbox SQLite paths, conflicting flags, or sandbox env.
  for (const invalidChange of [
    { ENCRYPTION_ACTIVE_KEY_ID: undefined, ENCRYPTION_KEYS_JSON: undefined },
    { SQLITE_PATH: "./data/live-readonly.sqlite" },
    { SQLITE_PATH: "./data/sandbox.sqlite" },
    { CHOWDECK_LIVE_READ_ONLY: "true" },
    { CHOWDECK_LIVE_CART: "true" },
    { CHOWDECK_LIVE_CHECKOUT_PREVIEW: "true" },
    { CHOWDECK_ENV: "sandbox" },
  ]) {
    expect(() => loadConfig({ ...fullBase, ...invalidChange })).toThrow();
  }

  const fullCfg = loadConfig(fullBase);
  const d = await discover(fullCfg, async () =>
    Response.json({
      resource: origin + "/mcp",
      authorization_servers: [origin],
      issuer: origin,
      authorization_endpoint: origin + "/oauth/authorize",
      token_endpoint: origin + "/oauth/token",
      client_id_metadata_document_supported: true,
      code_challenge_methods_supported: ["S256"],
      scopes_supported: [
        "addresses:read",
        "addresses:write",
        "catalog:read",
        "cart:write",
        "checkout:write",
        "orders:read",
      ],
    }),
  );
  expect(d.scope).toBe(
    "addresses:read addresses:write catalog:read cart:write checkout:write orders:read",
  );
  expect(chowdeckLivePolicy(fullCfg)).toMatchObject({
    allowCartWrites: true,
    allowAddressWrites: true,
    allowVoucherDiscovery: true,
    allowVoucherRedemption: true,
    allowCheckoutPreview: true,
    allowCheckout: true,
    allowBackgroundTracking: true,
  });

  // Two distinct public Telegram users operate independently with isolated state & callbacks.
  const dir = mkdtempSync(join(tmpdir(), "live-full-multi-"));
  const db = await openStorage(
    { ...fullCfg, SQLITE_PATH: join(dir, "prod.sqlite") },
    undefined,
    "production",
  );
  try {
    for (const uid of ["42", "43"]) {
      await db.transaction(
        {
          user_id: "tg-" + uid,
          provider: "chowdeck",
          environment: "production",
        },
        async (r) => {
          await r.insert("channel_users", {
            channel: "telegram",
            external_user_id: uid,
            ai_enabled: 0,
            created_at: 1,
          });
          await r.insert("oauth_tokens", {
            generation: "gen-" + uid,
            access_token_enc: "tok-" + uid,
            access_expires_at: 9999999999999,
            refresh_in_progress: 0,
            updated_at: 1,
            scopes: d.scope,
          });
        },
      );
    }

    const provider = chowdeck(
      {
        connection: async (uid, job) =>
          job(
            {
              call: async (name) => {
                if (name === "get_saved_addresses") {
                  return [
                    {
                      id: Number(uid),
                      tag: uid === "42" ? "Alice Home" : "Bob Office",
                      city: uid === "42" ? "Lagos" : "Abuja",
                      state: uid === "42" ? "Lagos" : "FCT",
                    },
                  ];
                }
                throw Error("Unexpected tool: " + name);
              },
            },
            d.scope,
            "gen-" + uid,
          ),
      },
      fullCfg,
    );
    const orders = ordering(db, provider, "production");
    const { bot } = telegram(
      fullCfg,
      {
        provider: "chowdeck",
        displayName: "Chowdeck",
        environment: "production",
        login: vi.fn(async () => "https://example.org"),
        logout: vi.fn(),
        callback: vi.fn(),
        confirm: vi.fn(),
        probe: vi.fn(),
      },
      { db, orders, render },
    );
    bot.botInfo = {
      id: 1,
      is_bot: true,
      first_name: "bot",
      username: "delvry_bot",
    } as typeof bot.botInfo;

    const byChat = new Map<
      number,
      Array<{
        id: number;
        text: string;
        buttons: Array<{ text: string; data?: string }>;
      }>
    >();
    const alerts: string[] = [];
    let msgId = 0;
    bot.api.config.use(async (_, method, payload) => {
      if (method === "answerCallbackQuery" && "text" in payload) {
        alerts.push(String(payload.text));
      }
      if (method === "sendMessage" && "chat_id" in payload) {
        const cid = Number(payload.chat_id);
        const list = byChat.get(cid) ?? [];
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
          .map((b) => ({ text: b.text, data: b.callback_data }));
        const id = ++msgId;
        list.push({
          id,
          text: String((payload as { text?: string }).text),
          buttons,
        });
        byChat.set(cid, list);
        return { ok: true, result: { message_id: id } as never };
      }
      return { ok: true, result: true as never };
    });

    let updateId = 0;
    const sendCmd = (uid: number, text: string) =>
      bot.handleUpdate({
        update_id: ++updateId,
        message: {
          message_id: updateId,
          date: 1,
          from: { id: uid, is_bot: false, first_name: "u" + uid },
          chat: { id: uid, type: "private", first_name: "u" + uid },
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

    await sendCmd(42, "/home");
    await sendCmd(43, "/home");
    // Full production mode shows full buttons (including Checkout) and no single-user live-testing banner.
    const home42 = byChat.get(42)!.at(-1)!;
    const home43 = byChat.get(43)!.at(-1)!;
    expect(home42.text).not.toContain("Live testing:");
    expect(home42.buttons.some((b) => b.text.includes("Checkout"))).toBe(true);
    expect(home43.buttons.some((b) => b.text.includes("Checkout"))).toBe(true);

    // User 42 and User 43 each see only their own saved addresses.
    await sendCmd(42, "/address");
    await sendCmd(43, "/address");
    const addr42 = byChat.get(42)!.at(-1)!;
    const addr43 = byChat.get(43)!.at(-1)!;
    expect(addr42.text).toContain("Alice Home");
    expect(addr42.text).not.toContain("Bob Office");
    expect(addr43.text).toContain("Bob Office");
    expect(addr43.text).not.toContain("Alice Home");

    // Cross-user callback replay: User 43 trying User 42's callback token is rejected.
    const btn42 = addr42.buttons.find((b) => b.text.includes("Alice Home"))!;
    await bot.handleUpdate({
      update_id: ++updateId,
      callback_query: {
        id: "cb-replay",
        from: { id: 43, is_bot: false, first_name: "u43" },
        chat_instance: "c43",
        message: {
          message_id: addr42.id,
          date: 1,
          chat: { id: 43, type: "private", first_name: "u43" },
        },
        data: btn42.data,
      },
    });
    expect(alerts.at(-1)).toContain("no longer active");
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("passes a full end-to-end CHOWDECK_LIVE_FULL production dress rehearsal (OAuth, cart, checkout, tracking, recovery, backup/rotate)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "live-full-e2e-"));
  const dbPath = join(dir, "prod-e2e.sqlite");
  const keyA = Buffer.alloc(32, 1).toString("base64");
  const keyB = Buffer.alloc(32, 2).toString("base64");

  const fullScopes =
    "addresses:read addresses:write catalog:read cart:write checkout:write orders:read";
  const carts = new Map<string, Record<string, unknown>>();
  const confirmCounts = new Map<string, number>();
  let failConfirmOnceForUser43 = true;
  let order42Status = "preparing";
  let order42Payment = "paid";

  const mockChowdeckFetch: typeof fetch = async (url, init) => {
    const u = String(url);
    expect(u.startsWith(origin + "/")).toBe(true);
    if (u.endsWith("/.well-known/oauth-protected-resource/mcp")) {
      return Response.json({
        resource: origin + "/mcp",
        authorization_servers: [origin],
        scopes_supported: fullScopes.split(" "),
      });
    }
    if (u.endsWith("/.well-known/oauth-authorization-server")) {
      return Response.json({
        issuer: origin,
        authorization_endpoint: origin + "/oauth/authorize",
        token_endpoint: origin + "/oauth/token",
        client_id_metadata_document_supported: true,
        code_challenge_methods_supported: ["S256"],
        scopes_supported: fullScopes.split(" "),
      });
    }
    if (u.endsWith("/oauth/token")) {
      const form = new URLSearchParams(String(init?.body ?? ""));
      const code = form.get("code") ?? "42";
      const uid = code.startsWith("code-") ? code.slice(5) : "42";
      return Response.json({
        token_type: "Bearer",
        access_token: "acc-" + uid,
        refresh_token: "ref-" + uid,
        expires_in: 3600,
        scope: fullScopes,
      });
    }
    const authHeader = new Headers(init?.headers).get("authorization") ?? "";
    const uid = authHeader.replace("Bearer acc-", "");
    const { method, id, params } = JSON.parse(String(init?.body));
    const rpc = (result: object) =>
      Response.json({ jsonrpc: "2.0", id, result });
    if (method === "initialize") {
      return rpc({
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "chowdeck-prod-sim", version: "1" },
      });
    }
    if (method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (method === "tools/list") {
      return rpc({
        tools: [
          "get_saved_addresses",
          "search_restaurants",
          "get_restaurant_menu",
          "get_cart",
          "create_cart",
          "update_cart",
          "get_payment_options",
          "prepare_checkout",
          "confirm_checkout",
          "get_checkout_status",
          "get_order_status",
          "get_order_timeline",
        ].map((name) => ({ name, inputSchema: { type: "object" } })),
      });
    }
    const ok = (data: unknown) =>
      rpc({ content: [], structuredContent: { status: "success", data } });
    const name = String(params.name);
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    switch (name) {
      case "get_saved_addresses":
        return ok([
          {
            id: Number(uid),
            tag: uid === "42" ? "Home" : "Office",
            city: "Osogbo",
            state: "Osun",
          },
        ]);
      case "search_restaurants":
        return ok([{ id: 172512, name: "Richtaste kitchen", is_open: true }]);
      case "get_restaurant_menu":
        return ok({
          vendor_name: "Richtaste kitchen",
          currency: "NGN",
          items: [
            { item_id: 901, name: "Caribbean Fried Rice", price: 550000 },
          ],
        });
      case "get_cart":
        return ok(carts.get(uid) ?? { cart_items: [], bag_information: {} });
      case "create_cart":
      case "update_cart": {
        // Mirror real live Chowdeck cart shape (cart_items + total_price + no vendor_name).
        const items = (args.items as Array<Record<string, unknown>>) ?? [];
        const total = items.reduce(
          (sum, it) => sum + 550000 * Number(it.quantity ?? 0),
          0,
        );
        const liveShape = {
          id: 800 + Number(uid),
          vendor_id: Number(args.vendor_id),
          address_id: Number(args.address_id),
          currency: "NGN",
          total_price: total,
          customer_vendor_note: args.customer_vendor_note ?? null,
          customer_delivery_note: args.customer_delivery_note ?? null,
          cart_items: items
            .filter((it) => Number(it.quantity ?? 0) > 0)
            .map((it) => ({
              item_id: Number(it.item_id),
              type: "menu",
              quantity: Number(it.quantity),
              menu_group_id: null,
              pack_reference: "pack-1",
              name: "Caribbean Fried Rice",
              price_per_quantity: 550000,
            })),
        };
        carts.set(uid, liveShape);
        return ok(liveShape);
      }
      case "get_payment_options":
        return ok([{ method: "wallet", balance: 2000000, eligible: true }]);
      case "prepare_checkout":
        return ok({
          checkout_id: 9000 + Number(uid),
          expires_at: new Date(Date.now() + 120000).toISOString(),
          quote: {
            fingerprint: (uid === "42" ? "a" : "b").repeat(64),
            currency: "NGN",
            amounts: {
              subtotal: 550000,
              delivery_fee: 100000,
              service_fee: 50000,
              total: 700000,
            },
          },
          payment: { label: "Wallet" },
        });
      case "confirm_checkout": {
        confirmCounts.set(uid, (confirmCounts.get(uid) ?? 0) + 1);
        if (uid === "43" && failConfirmOnceForUser43) {
          failConfirmOnceForUser43 = false;
          throw new Error("Simulated network timeout during confirm_checkout");
        }
        return ok({ order_id: 50000 + Number(uid) });
      }
      case "get_checkout_status":
        return ok({
          payment_status: order42Payment,
          time_payment_confirmed: "2026-12-23T01:00:00Z",
        });
      case "get_order_status":
        return ok({
          order_id: Number(args.order_id),
          vendor_id: 172512,
          total: 700000,
          currency: "NGN",
          checkout_id: 9000 + Number(uid),
          status: uid === "42" ? order42Status : "preparing",
          delivery_pin: uid === "42" ? "778899" : "112233",
        });
      case "get_order_timeline":
        return ok([
          { time: "2026-12-23T01:00:00Z", title: "Order confirmed" },
          {
            time: order42Status === "delivered" ? "2026-12-23T01:30:00Z" : null,
            title: "Delivered",
          },
        ]);
      default:
        throw Error("Unexpected tool: " + name);
    }
  };

  const env: NodeJS.ProcessEnv = {
    DELIVERY_PROVIDER: "chowdeck",
    CHOWDECK_ENV: "production",
    CHOWDECK_LIVE_READ_ONLY: "false",
    CHOWDECK_LIVE_CART: "false",
    CHOWDECK_LIVE_CHECKOUT_PREVIEW: "false",
    CHOWDECK_LIVE_FULL: "true",
    DATABASE_TYPE: "sqlite",
    SQLITE_PATH: dbPath,
    PUBLIC_BASE_URL: "https://bot.example.org",
    TELEGRAM_BOT_TOKEN: "12345:mock",
    ENCRYPTION_ACTIVE_KEY_ID: "a",
    ENCRYPTION_KEYS_JSON: JSON.stringify({ a: keyA }),
  };

  const runtime = await createRuntime(env, { request: mockChowdeckFetch });
  try {
    await runtime.prepare();
    expect(runtime.environment).toBe("production");
    expect(
      (await runtime.app.inject("/oauth/client-metadata.json")).statusCode,
    ).toBe(200);

    runtime.bot.botInfo = {
      id: 1,
      is_bot: true,
      first_name: "Delvry",
      username: "delvry_bot",
    } as typeof runtime.bot.botInfo;

    type Msg = {
      id: number;
      text: string;
      buttons: Array<{ text: string; data?: string; url?: string }>;
    };
    const chats = new Map<number, Msg[]>();
    let nextId = 0;
    let edits = 0;
    runtime.bot.api.config.use(async (_, method, payload) => {
      if (
        method === "deleteMessage" &&
        "chat_id" in payload &&
        "message_id" in payload
      ) {
        const cid = Number(payload.chat_id);
        const mid = Number(payload.message_id);
        const list = chats.get(cid);
        if (list)
          chats.set(
            cid,
            list.filter((m) => m.id !== mid),
          );
        return { ok: true, result: true as never };
      }
      if (
        (method === "sendMessage" || method === "editMessageText") &&
        "chat_id" in payload &&
        "text" in payload
      ) {
        const cid = Number(payload.chat_id);
        const list = chats.get(cid) ?? [];
        const markup = (
          payload as {
            reply_markup?: {
              inline_keyboard?: Array<
                Array<{ text: string; callback_data?: string; url?: string }>
              >;
            };
          }
        ).reply_markup;
        const buttons = (markup?.inline_keyboard ?? []).flat().map((b) => ({
          text: b.text,
          data: b.callback_data,
          url: b.url,
        }));
        if (method === "editMessageText" && "message_id" in payload) {
          edits++;
          const mid = Number(payload.message_id);
          const existing = list.find((m) => m.id === mid);
          if (existing) {
            existing.text = String(payload.text);
            existing.buttons = buttons;
          }
          return { ok: true, result: true as never };
        }
        const id = ++nextId;
        list.push({ id, text: String(payload.text), buttons });
        chats.set(cid, list);
        return { ok: true, result: { message_id: id } as never };
      }
      return { ok: true, result: true as never };
    });

    let upd = 0;
    const last = (uid: number) => chats.get(uid)!.at(-1)!;
    const send = (uid: number, text: string, isCmd = false, replyTo?: number) =>
      runtime.bot.handleUpdate({
        update_id: ++upd,
        message: {
          message_id: ++upd,
          date: 1,
          from: { id: uid, is_bot: false, first_name: "u" + uid },
          chat: { id: uid, type: "private", first_name: "u" + uid },
          text,
          ...(isCmd
            ? {
                entities: [
                  {
                    type: "bot_command",
                    offset: 0,
                    length: text.split(" ")[0]!.length,
                  },
                ],
              }
            : {}),
          ...(replyTo !== undefined
            ? {
                reply_to_message: {
                  message_id: replyTo,
                  date: 1,
                  chat: {
                    id: uid,
                    type: "private" as const,
                    first_name: "u" + uid,
                  },
                  reply_to_message: undefined,
                },
              }
            : {}),
        },
      });
    const click = (uid: number, fragment: string) => {
      const m = last(uid);
      const b = m.buttons.find((btn) => btn.text.includes(fragment));
      if (!b?.data)
        throw Error(
          `Missing button "${fragment}" for user ${uid} in: ${m.buttons.map((x) => x.text).join(", ")}`,
        );
      return runtime.bot.handleUpdate({
        update_id: ++upd,
        callback_query: {
          id: "cb-" + upd,
          from: { id: uid, is_bot: false, first_name: "u" + uid },
          chat_instance: "ci-" + uid,
          message: {
            message_id: m.id,
            date: 1,
            chat: { id: uid, type: "private", first_name: "u" + uid },
          },
          data: b.data,
        },
      });
    };

    // 1. OAuth login + HTTP /oauth/callback + Telegram Confirm Link for BOTH public users 42 and 43.
    for (const uid of [42, 43]) {
      await send(uid, "/login", true);
      const loginUrl = new URL(last(uid).buttons[0]!.url!);
      const state = loginUrl.searchParams.get("state")!;
      const cb = await runtime.app.inject(
        `/oauth/callback?state=${encodeURIComponent(state)}&code=code-${uid}&iss=${encodeURIComponent(origin)}`,
      );
      expect(cb.statusCode).toBe(200);
      await click(uid, "Confirm Link");
      expect(last(uid).text).toContain("Account: Connected");
      expect(last(uid).text).not.toContain("Live testing:");
    }

    // 2. User 42: Full button-driven order -> Confirm & Pay -> Live tracker edit in place.
    await click(42, "Addresses");
    await click(42, "Home");
    await click(42, "Search Food");
    await send(42, "rice");
    await click(42, "Richtaste kitchen");
    await click(42, "1. Caribbean Fried Rice");
    expect(last(42).text).toContain("Cart · Richtaste kitchen");
    expect(last(42).text).toContain("₦5,500.00");
    await click(42, "Checkout");
    await click(42, "Wallet");
    expect(last(42).text).toContain("Richtaste kitchen");
    expect(last(42).text).toContain("₦7,000.00");
    await click(42, "Confirm & Pay");
    expect(confirmCounts.get("42")).toBe(1);
    await click(42, "Track: Richtaste kitchen");
    expect(last(42).text).toContain("778899");

    // Advance order to delivered and verify background tracker edits the live tracking message in place.
    const editsBefore = edits;
    order42Status = "delivered";
    order42Payment = "paid";
    await runtime.tick();
    expect(edits).toBeGreaterThan(editsBefore);
    expect(last(42).text.toLowerCase()).toContain("delivered");

    // 3. User 43: Simulated network drop during confirm_checkout -> duplicate-charge guard -> verified recovery!
    await click(43, "Addresses");
    await click(43, "Office");
    await click(43, "Search Food");
    await send(43, "rice");
    await click(43, "Richtaste kitchen");
    await click(43, "1. Caribbean Fried Rice");
    await click(43, "Checkout");
    await click(43, "Wallet");
    await click(43, "Confirm & Pay");
    // Single-dispatch guarantee: confirm_checkout was NEVER retried automatically.
    expect(confirmCounts.get("43")).toBe(1);
    expect(last(43).text).toContain("Unresolved Checkout Attempt");
    // Reconcile uncertain checkout by supplying the provider order ID.
    await click(43, "Enter Order ID");
    await send(43, "50043", false, last(43).id);
    expect(last(43).text).toContain("Richtaste kitchen");
    await click(43, "Track: Richtaste kitchen");
    expect(last(43).text).toContain("112233");

    // 4. Production backup, restore into fresh DB, key rotation (a -> b), and retirement of key a.
    expect(await runtime.db.verifyRecords()).toBe(2);
    const prodArchive = await runtime.db.backup();
    expect(prodArchive).not.toMatch(/acc-42|acc-43|778899|112233/);
    await runtime.close();

    const restoredPath = join(dir, "prod-restored.sqlite");
    const restoredCfg = loadConfig({
      ...env,
      SQLITE_PATH: restoredPath,
      ENCRYPTION_ACTIVE_KEY_ID: "b",
      ENCRYPTION_KEYS_JSON: JSON.stringify({ a: keyA, b: keyB }),
    });
    let rdb = await openStorage(restoredCfg, undefined, "production");
    expect(await rdb.restore(prodArchive)).toBe(2);
    await rdb.rotateKeys();
    await rdb.close();

    // Reopen with ONLY key b (key a retired) -> both users' production records verify cleanly.
    rdb = await openStorage(
      loadConfig({
        ...env,
        SQLITE_PATH: restoredPath,
        ENCRYPTION_ACTIVE_KEY_ID: "b",
        ENCRYPTION_KEYS_JSON: JSON.stringify({ b: keyB }),
      }),
      undefined,
      "production",
    );
    try {
      expect(await rdb.verifyRecords()).toBe(2);
    } finally {
      await rdb.close();
    }
  } finally {
    await runtime.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});
