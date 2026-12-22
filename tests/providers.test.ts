import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config/env.js";
import { createRuntime } from "../src/runtime.js";
import { money } from "../src/core/currency.js";
import { ordering } from "../src/core/ordering.js";
import { tracker } from "../src/core/tracker.js";
import { assistant } from "../src/core/ai/agent.js";
import { transport } from "../src/mcp/client.js";
import { openStorage } from "../src/storage/factory.js";
import { discover } from "../src/auth/discovery.js";
import { LoginRequired, oauth } from "../src/auth/oauth.js";
import { server } from "../src/auth/server.js";
import { telegram } from "../src/channels/telegram/adapter.js";
import { render } from "../src/channels/telegram/presentation.js";
import { chowdeckPlugin } from "../src/providers/chowdeck.js";
import { createProviderRegistry } from "../src/providers/registry.js";
import type { Config } from "../src/storage/types.js";
import {
  FAIL_SAFE_LIVE_POLICY,
  FULL_CAPABILITIES,
  type AnyProviderPlugin,
  type DeliveryProvider,
  type ProviderCapabilities,
  type ProviderEnvironment,
  type ProviderOAuthSpec,
  type ProviderPlugin,
} from "../src/providers/types.js";

const keyA = Buffer.alloc(32, 3).toString("base64");
const keyB = Buffer.alloc(32, 4).toString("base64");

function makeMockSpec(
  id: string,
  displayName: string,
  origin: string,
): ProviderOAuthSpec<Config> {
  return {
    id,
    displayName,
    environment: () => "sandbox",
    origin: () => origin,
    resource: () => origin + "/mcp",
    authorizationEndpoint: (o) => o + "/oauth/authorize",
    tokenEndpoint: (o) => o + "/oauth/token",
    requestedScopes: () => ["catalog:read"],
    requireAllScopes: () => true,
    strictGrantCheck: () => false,
    mcpPolicy: () => ({
      allowedTools: new Set(["search_restaurants", "get_restaurant_menu"]),
      retryableReadTools: new Set(["search_restaurants"]),
    }),
    probeTool: "search_restaurants",
    probeScope: "catalog:read",
    paymentToolNames: [],
    cimdPath: `/oauth/${id}/client-metadata.json`,
    callbackPath: `/oauth/${id}/callback`,
  };
}

describe("multi-provider readiness", () => {
  it("validates DELIVERY_PROVIDER config and custom provider registries", () => {
    expect(loadConfig({}).DELIVERY_PROVIDER).toBe("chowdeck");
    expect(() => loadConfig({ DELIVERY_PROVIDER: "glovo" })).toThrow(
      /DELIVERY_PROVIDER/,
    );
    expect(() => loadConfig({ DELIVERY_PROVIDER: "BAD ID" })).toThrow(
      /DELIVERY_PROVIDER/,
    );

    const mockSpec = makeMockSpec(
      "mock_eu",
      "MockEU",
      "https://api.mock-eu.example",
    );
    const mockPlugin: ProviderPlugin<Config> = {
      id: "mock_eu",
      displayName: "MockEU",
      capabilities: {
        addresses: true,
        addressWrite: false,
        search: true,
        menu: true,
        cart: false,
        vouchers: false,
        checkout: false,
        tracking: false,
        reorder: false,
      },
      supportedCurrencies: new Set(["EUR"]),
      authKind: "oauth_discovery",
      oauth: mockSpec,
      loadConfig: (env) => loadConfig(env, { has: () => true }),
      resolveEnvironment: () => "sandbox",
      bootstrap: async () => {
        throw Error("Unused");
      },
      create: () => ({
        id: "mock_eu",
        displayName: "MockEU",
        capabilities: mockPlugin.capabilities,
        supportedCurrencies: mockPlugin.supportedCurrencies,
        run: async () => {
          throw Error("Unused");
        },
      }),
    };
    const registry = createProviderRegistry([
      chowdeckPlugin as unknown as AnyProviderPlugin,
      mockPlugin as unknown as AnyProviderPlugin,
    ]);
    expect(registry.list()).toEqual(["chowdeck", "mock_eu"]);
    expect(registry.get("mock_eu").displayName).toBe("MockEU");
    expect(() =>
      createProviderRegistry([
        chowdeckPlugin as unknown as AnyProviderPlugin,
        chowdeckPlugin as unknown as AnyProviderPlugin,
      ]),
    ).toThrow("Duplicate provider");
  });

  it("formats provider-scoped currencies while keeping default Chowdeck allowlist fail-closed", () => {
    expect(() => money(1299, "EUR")).toThrow("Invalid money");
    const eu = new Set(["EUR", "GBP", "JPY"]);
    expect(money(1299, "EUR", eu)).toBe("€12.99");
    expect(money(-950, "GBP", eu)).toBe("-£9.50");
    expect(money(500, "JPY", eu)).toBe("¥500");
    expect(() => money(100, "USD", eu)).toThrow("Invalid money");
    expect(() => money(100, "ZZZ", new Set(["ZZZ"]))).toThrow("Invalid money");
  });

  it("isolates storage, key rotation, backup/restore, and tracking across multiple providers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delvry-multi-"));
    const baseCfg = loadConfig({
      SQLITE_PATH: join(dir, "source.sqlite"),
      PUBLIC_BASE_URL: "https://bot.example.org",
      ENCRYPTION_ACTIVE_KEY_ID: "a",
      ENCRYPTION_KEYS_JSON: JSON.stringify({ a: keyA }),
    });
    let db = await openStorage(baseCfg);
    try {
      const ownerA = {
        user_id: "tg-50",
        provider: "chowdeck",
        environment: "sandbox",
      } as const;
      const ownerB = {
        user_id: "tg-50",
        provider: "mock_b",
        environment: "sandbox",
      } as const;

      await db.transaction(ownerA, async (r) => {
        await r.insert("channel_users", {
          channel: "telegram",
          external_user_id: "50",
          ai_enabled: 0,
          created_at: 1,
        });
        await r.insert("oauth_tokens", {
          generation: "gen-a",
          access_token_enc: "tok-a",
          access_expires_at: 9999999999999,
          refresh_in_progress: 0,
          updated_at: 1,
          scopes: "orders:read checkout:write",
        });
        await r.insert("orders", {
          id: "ord-a",
          provider_order_id: "CD-1",
          vendor_id: "7",
          vendor_name: "Chow Kitchen",
          cart_snapshot_enc: JSON.stringify({
            generation: "gen-a",
            order: "CD-1",
          }),
          currency: "NGN",
          total_minor: 50000,
          payment_status: "pending",
          fulfillment_status: "preparing",
          tracker_chat_id: "50",
          tracker_message_id: "11",
          is_terminal: 0,
          created_at: Date.now(),
        });
      });

      await db.transaction(ownerB, async (r) => {
        await r.insert("oauth_tokens", {
          generation: "gen-b",
          access_token_enc: "tok-b",
          access_expires_at: 9999999999999,
          refresh_in_progress: 0,
          updated_at: 1,
          scopes: "orders:read",
        });
        await r.insert("orders", {
          id: "ord-b",
          provider_order_id: "MB-9",
          vendor_id: "store_b",
          vendor_name: "Mock Bistro",
          cart_snapshot_enc: JSON.stringify({
            generation: "gen-b",
            order: "MB-9",
          }),
          currency: "EUR",
          total_minor: 1450,
          payment_status: "pending",
          fulfillment_status: "preparing",
          tracker_chat_id: "50",
          tracker_message_id: "22",
          is_terminal: 0,
          created_at: Date.now(),
        });
        await r.insert("checkout_attempts", {
          id: "att-b",
          approval_id: "app-b",
          recovery_enc: "quote-b",
          generation: "gen-b",
          started_at: 1,
          status: "executing",
        });
        await r.insert("checkout_guards", { attempt_id: "att-b" });
      });

      const published: Array<{ provider?: string; key: string }> = [];
      const notified: Array<{ provider?: string; reason: string }> = [];
      const ordersA = ordering(
        db,
        {
          id: "chowdeck",
          displayName: "Chowdeck",
          capabilities: chowdeckPlugin.capabilities,
          supportedCurrencies: chowdeckPlugin.supportedCurrencies,
          run: (_, job) =>
            job("gen-a", async (tool) => {
              if (tool === "get_checkout_status")
                return {
                  payment_status: "paid",
                  time_payment_confirmed: "2026-01-01T00:00:00Z",
                };
              if (tool === "get_order_status") return { status: "preparing" };
              return [];
            }),
        },
        "sandbox",
      );
      const ordersB = ordering(
        db,
        {
          id: "mock_b",
          displayName: "MockB",
          capabilities: chowdeckPlugin.capabilities,
          supportedCurrencies: new Set(["EUR"]),
          run: async () => {
            throw new LoginRequired("revoked");
          },
        },
        "sandbox",
      );

      const tick = tracker(
        db,
        new Map([
          ["chowdeck", ordersA],
          ["mock_b", ordersB],
        ]),
        Date.now,
        async (_user, key, _msg, _state, provider) => {
          published.push({ provider, key });
        },
        async (_user, reason, provider) => {
          notified.push({ provider, reason });
        },
      );
      await tick();
      expect(published).toEqual([{ provider: "chowdeck", key: "ord-a" }]);
      expect(notified).toEqual([{ provider: "mock_b", reason: "revoked" }]);

      // Backup, restore, and key rotation cover BOTH providers.
      const archive = await db.backup();
      expect(archive).not.toContain("quote-b");
      await db.close();

      const targetCfg = { ...baseCfg, SQLITE_PATH: join(dir, "target.sqlite") };
      db = await openStorage(targetCfg);
      await db.restore(archive);
      await db.close();

      db = await openStorage({
        ...targetCfg,
        ENCRYPTION_ACTIVE_KEY_ID: "b",
        ENCRYPTION_KEYS_JSON: { a: keyA, b: keyB },
      });
      await db.rotateKeys();
      await db.close();

      db = await openStorage({
        ...targetCfg,
        ENCRYPTION_ACTIVE_KEY_ID: "b",
        ENCRYPTION_KEYS_JSON: { b: keyB },
      });
      await db.verifyRecords();
      await db.transaction(ownerA, async (r) => {
        expect(await r.list("orders")).toHaveLength(1);
      });
      await db.transaction(ownerB, async (r) => {
        expect(await r.list("orders")).toHaveLength(1);
        expect((await r.list("checkout_attempts"))[0]).toMatchObject({
          status: "uncertain",
          recovery_enc: "quote-b",
        });
        expect(await r.list("checkout_guards")).toHaveLength(1);
      });
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces declarative MCP policies and serves multi-provider OAuth routes with state isolation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delvry-oauth-multi-"));
    const cfg = loadConfig({
      SQLITE_PATH: join(dir, "oauth.sqlite"),
      PUBLIC_BASE_URL: "https://bot.example.org",
      ENCRYPTION_ACTIVE_KEY_ID: "a",
      ENCRYPTION_KEYS_JSON: JSON.stringify({ a: keyA }),
    });
    const db = await openStorage(cfg);
    try {
      // Declarative MCP policy: blocks non-allowlisted tool before fetch, retries read tool once, never retries write.
      let calls = 0;
      const send = transport(
        "https://mcp.second-provider.example/mcp",
        "tok",
        async () => {
          calls++;
          return new Response(null, { status: 503 });
        },
        () => "2025-11-25",
        {
          allowedTools: new Set(["search_restaurants", "create_cart"]),
          retryableReadTools: new Set(["search_restaurants"]),
        },
      );
      await expect(
        send("tools/call", { name: "confirm_checkout", arguments: {} }),
      ).rejects.toThrow("Read-only");
      expect(calls).toBe(0);
      await expect(
        send("tools/call", { name: "search_restaurants", arguments: {} }),
      ).rejects.toMatchObject({ status: 503 });
      expect(calls).toBe(2);
      calls = 0;
      await expect(
        send("tools/call", { name: "create_cart", arguments: {} }),
      ).rejects.toMatchObject({ status: 503 });
      expect(calls).toBe(1);

      const specB = makeMockSpec(
        "mock_b",
        "MockB",
        "https://api.mock-b.example",
      );
      const mockFetch =
        (origin: string, scopes: string[]): typeof fetch =>
        async (url) => {
          const s = String(url);
          if (s.includes("protected-resource")) {
            return Response.json({
              resource: origin + "/mcp",
              authorization_servers: [origin],
              scopes_supported: scopes,
            });
          }
          if (s.includes("authorization-server")) {
            return Response.json({
              issuer: origin,
              authorization_endpoint: origin + "/oauth/authorize",
              token_endpoint: origin + "/oauth/token",
              client_id_metadata_document_supported: true,
              code_challenge_methods_supported: ["S256"],
              scopes_supported: scopes,
            });
          }
          return Response.json({
            access_token: "acc",
            refresh_token: "ref",
            expires_in: 3600,
            token_type: "Bearer",
          });
        };

      const dA = await discover(
        cfg,
        mockFetch("https://console-api.chowdeck.com", ["addresses:read"]),
        chowdeckPlugin.oauth,
      );
      const dB = await discover(
        cfg,
        mockFetch("https://api.mock-b.example", ["catalog:read"]),
        specB,
      );
      const authA = oauth(
        db,
        cfg,
        dA,
        mockFetch("https://console-api.chowdeck.com", ["addresses:read"]),
        chowdeckPlugin.oauth,
      );
      const authB = oauth(
        db,
        cfg,
        dB,
        mockFetch("https://api.mock-b.example", ["catalog:read"]),
        specB,
      );

      const deliver = vi.fn(async () => "99");
      const app = server(dA, db.ready, authA, deliver, [
        { discovery: dB, auth: authB },
      ]);
      try {
        expect(
          (await app.inject("/oauth/client-metadata.json")).json(),
        ).toEqual(dA.cimd);
        expect(
          (await app.inject("/oauth/mock_b/client-metadata.json")).json(),
        ).toEqual(dB.cimd);

        const loginB = new URL(await authB.login("42"));
        const stateB = loginB.searchParams.get("state")!;
        expect(await db.stateBinding(stateB)).toEqual({
          user_id: "tg-42",
          provider: "mock_b",
          environment: "sandbox",
        });
        // Chowdeck callback must reject MockB's state.
        const wrongProvider = await app.inject(
          `/oauth/callback?state=${stateB}&code=abc`,
        );
        expect(wrongProvider.statusCode).toBe(400);
        // MockB callback accepts MockB's state.
        const rightProvider = await app.inject(
          `/oauth/mock_b/callback?state=${stateB}&code=abc`,
        );
        expect(rightProvider.statusCode).toBe(200);

        // Erasing MockB must not fail or remove channel_users when Chowdeck still has state.
        await authA.login("42");
        await authB.logout("42", true);
        await db.transaction(
          { user_id: "tg-42", provider: "chowdeck", environment: "sandbox" },
          async (r) => {
            expect(await r.list("channel_users")).toHaveLength(1);
          },
        );
      } finally {
        await app.close();
      }
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports discovery-only providers with string IDs, EUR currency, missing prices, and capability gating", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delvry-discovery-"));
    const cfg = loadConfig({
      SQLITE_PATH: join(dir, "disc.sqlite"),
      PUBLIC_BASE_URL: "https://bot.example.org",
      TELEGRAM_BOT_TOKEN: "12345:mock",
      ENCRYPTION_ACTIVE_KEY_ID: "a",
      ENCRYPTION_KEYS_JSON: JSON.stringify({ a: keyA }),
    });
    const db = await openStorage(cfg);
    try {
      const capabilities: ProviderCapabilities = {
        addresses: true,
        addressWrite: false,
        search: true,
        menu: true,
        cart: false,
        vouchers: false,
        checkout: false,
        tracking: false,
        reorder: false,
      };
      const currencies = new Set(["EUR"]);
      const provider: DeliveryProvider = {
        id: "mock_discover",
        displayName: "MockDiscover",
        capabilities,
        supportedCurrencies: currencies,
        run: (_, job) =>
          job("gen-disc", async (tool) => {
            if (tool === "get_saved_addresses")
              return [{ id: "addr_eu_1", city: "Madrid", state: "Madrid" }];
            if (tool === "search_restaurants")
              return [
                {
                  id: "store_eu_1",
                  name: "Pasta Lab",
                  rating: 4.8,
                  currency: "EUR",
                },
              ];
            if (tool === "get_restaurant_menu")
              return {
                vendor_name: "Pasta Lab",
                currency: "EUR",
                items: [
                  { item_id: "item_1", name: "Carbonara", price: 1250 },
                  { item_id: "item_2", name: "Chef Special" },
                ],
              };
            throw Error("Unexpected tool: " + tool);
          }),
      };

      const orders = ordering(db, provider, "sandbox");
      const api = orders({ sender: "42", chat: "42", private: true });
      await expect(api.read("get_cart", {})).rejects.toThrow(
        "MockDiscover does not support cart",
      );
      await expect(api.edit("create_cart", {})).rejects.toThrow(
        "MockDiscover does not support cart",
      );
      await expect(
        api.prepare("store_eu_1", {}, async () => "1"),
      ).rejects.toThrow("MockDiscover does not support checkout");

      await db.transaction(
        { user_id: "tg-42", provider: "mock_discover", environment: "sandbox" },
        async (r) => {
          await r.insert("channel_users", {
            channel: "telegram",
            external_user_id: "42",
            ai_enabled: 0,
            created_at: 1,
          });
          await r.insert("oauth_tokens", {
            generation: "gen-disc",
            access_token_enc: "tok",
            access_expires_at: 9999999999999,
            refresh_in_progress: 0,
            updated_at: 1,
            scopes: "catalog:read",
          });
        },
      );

      const { bot } = telegram(
        cfg,
        {
          provider: "mock_discover",
          displayName: "MockDiscover",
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
        username: "test_bot",
        can_join_groups: false,
        can_read_all_group_messages: false,
        supports_inline_queries: false,
        can_connect_to_business: false,
        has_main_web_app: false,
      } as typeof bot.botInfo;

      const messages: Array<{ id: number; text: string; buttons: string[] }> =
        [];
      let nextMsg = 100;
      bot.api.config.use(async (_, method, payload) => {
        const p = payload as {
          text?: string;
          message_id?: number;
          reply_markup?: {
            inline_keyboard?: Array<
              Array<{ text: string; callback_data?: string }>
            >;
          };
        };
        const buttons =
          p.reply_markup?.inline_keyboard?.flat().map((b) => b.text) ?? [];
        if (method === "sendMessage") {
          const id = ++nextMsg;
          messages.push({ id, text: p.text ?? "", buttons });
          return { ok: true, result: { message_id: id } as never };
        }
        if (method === "editMessageText") {
          messages.push({
            id: p.message_id ?? 0,
            text: p.text ?? "",
            buttons,
          });
          return { ok: true, result: true as never };
        }
        return { ok: true, result: true as never };
      });

      let updateId = 1;
      const sendCmd = (text: string) =>
        bot.handleUpdate({
          update_id: updateId++,
          message: {
            message_id: updateId,
            date: 1,
            from: { id: 42, is_bot: false, first_name: "tester" },
            chat: { id: 42, type: "private", first_name: "tester" },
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

      await sendCmd("/home");
      expect(messages.at(-1)?.text).toContain("MockDiscover Menu");
      expect(messages.at(-1)?.text).toContain("Discovery mode");
      expect(messages.at(-1)?.buttons).not.toContain("🛒 My Cart");
      expect(messages.at(-1)?.buttons).not.toContain("💳 Checkout");

      await sendCmd("/cart");
      expect(messages.at(-1)?.text).toContain(
        "MockDiscover does not support in-chat carts yet.",
      );

      await sendCmd("/search pasta");
      expect(messages.at(-1)?.text).toContain("Pasta Lab");
      expect(messages.at(-1)?.text).toContain("Fee unknown");

      const menuView = render(
        {
          kind: "menu",
          data: {
            vendor_name: "Pasta Lab",
            currency: "EUR",
            items: [
              { item_id: "item_1", name: "Carbonara", price: 1250 },
              { item_id: "item_2", name: "Chef Special" },
            ],
          },
        },
        (action) => {
          expect(action.type).not.toBe("add");
          return "tok";
        },
        {
          providerName: "MockDiscover",
          capabilities,
          supportedCurrencies: currencies,
        },
      );
      expect(menuView.text).toContain("€12.50");
      expect(menuView.text).toContain("Price unavailable");

      // AI planner works with string IDs and EUR currency.
      const aiCfg = loadConfig({
        LLM_PROVIDER: "openai",
        LLM_MODEL: "test-model",
        LLM_API_KEY: "secret",
      });
      const ai = assistant(
        aiCfg,
        async (_url, options) => {
          const body = JSON.parse(String(options?.body));
          const msg = JSON.parse(body.messages.at(-1).content);
          return Response.json({
            choices: [
              {
                message: {
                  tool_calls: [
                    {
                      function: {
                        name: body.tools[0].function.name,
                        arguments: JSON.stringify({ ref: msg.choices[0].ref }),
                      },
                    },
                  ],
                },
              },
            ],
          });
        },
        Date.now,
        { allowedCurrencies: currencies },
      );
      const plan = await ai.plan(
        "42",
        "order 2 carbonara",
        "addr_eu_1",
        api.read,
      );
      expect(plan.vendor).toBe("store_eu_1");
      expect(plan.item).toEqual({
        item_id: "item_1",
        quantity: 2,
        type: "menu",
      });
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs a fake second provider with its own independent config, currencies, and partial capabilities", async () => {
    type FakePartnerConfig = {
      PUBLIC_BASE_URL: string;
      PARTNER_MODE: ProviderEnvironment;
      PARTNER_REGION: "es" | "ke";
      PARTNER_ALLOW_CART: boolean;
    };

    const partnerCapabilities = (allowCart: boolean): ProviderCapabilities => ({
      addresses: true,
      addressWrite: false,
      search: true,
      menu: true,
      cart: allowCart,
      vouchers: false,
      checkout: false,
      tracking: false,
      reorder: false,
    });

    const partnerCurrencies = (region: "es" | "ke") =>
      new Set(region === "es" ? ["EUR"] : ["KES"]);

    const partnerOAuthSpec: ProviderOAuthSpec<FakePartnerConfig> = {
      id: "fake_partner",
      displayName: "FakePartner",
      environment: (c) => c.PARTNER_MODE,
      origin: (c) =>
        `https://${c.PARTNER_MODE === "production" ? "api" : "sandbox"}.${c.PARTNER_REGION}.fakepartner.example`,
      resource: (c) =>
        `https://${c.PARTNER_MODE === "production" ? "api" : "sandbox"}.${c.PARTNER_REGION}.fakepartner.example/mcp`,
      authorizationEndpoint: (o) => o + "/auth/authorize",
      tokenEndpoint: (o) => o + "/auth/token",
      requestedScopes: (c) =>
        c.PARTNER_ALLOW_CART
          ? ["partner:catalog", "partner:cart"]
          : ["partner:catalog"],
      requireAllScopes: () => true,
      strictGrantCheck: (c) => c.PARTNER_MODE === "production",
      mcpPolicy: (c) => ({
        allowedTools: new Set(
          c.PARTNER_ALLOW_CART
            ? [
                "get_saved_addresses",
                "search_restaurants",
                "get_restaurant_menu",
                "get_cart",
                "create_cart",
                "update_cart",
              ]
            : [
                "get_saved_addresses",
                "search_restaurants",
                "get_restaurant_menu",
              ],
        ),
        retryableReadTools: new Set(["get_saved_addresses"]),
      }),
      probeTool: "get_saved_addresses",
      probeScope: "partner:catalog",
      paymentToolNames: [],
      cimdPath: "/oauth/fake_partner/client-metadata.json",
      callbackPath: "/oauth/fake_partner/callback",
    };

    const fakePartnerPlugin: ProviderPlugin<FakePartnerConfig> = {
      id: "fake_partner",
      displayName: "FakePartner",
      capabilities: partnerCapabilities(true),
      supportedCurrencies: partnerCurrencies("ke"),
      authKind: "oauth_discovery",
      oauth: partnerOAuthSpec,
      loadConfig: () => ({
        PUBLIC_BASE_URL: "https://bot.example.org",
        PARTNER_MODE: "production",
        PARTNER_REGION: "ke",
        PARTNER_ALLOW_CART: true,
      }),
      resolveEnvironment: (c) => c.PARTNER_MODE,
      bootstrap: async () => {
        throw Error("Unused");
      },
      create(auth, partnerCfg) {
        const allowCart = partnerCfg?.PARTNER_ALLOW_CART ?? false;
        const region = partnerCfg?.PARTNER_REGION ?? "es";
        return {
          id: "fake_partner",
          displayName: "FakePartner",
          capabilities: partnerCapabilities(allowCart),
          supportedCurrencies: partnerCurrencies(region),
          livePolicy: {
            ...FAIL_SAFE_LIVE_POLICY,
            allowCartWrites: allowCart,
            cartWriteScope: "partner:cart",
          },
          run: (userId, job) =>
            auth.connection(userId, (mcp, _scopes, generation) =>
              job(generation, (tool, args) => mcp.call(tool, args)),
            ),
        };
      },
    };

    // Completely separate config with NO CHOWDECK_ENV, running in production mode for Kenya (KES).
    const partnerCfg: FakePartnerConfig = {
      PUBLIC_BASE_URL: "https://bot.example.org",
      PARTNER_MODE: "production",
      PARTNER_REGION: "ke",
      PARTNER_ALLOW_CART: true,
    };

    const expectedOrigin = "https://api.ke.fakepartner.example";
    const expectedResource = expectedOrigin + "/mcp";
    let remoteCart: Record<string, unknown> | null = null;
    const mcpCalls: string[] = [];

    const request: typeof fetch = async (url, options) => {
      const s = String(url);
      if (s === expectedOrigin + "/.well-known/oauth-protected-resource/mcp") {
        return Response.json({
          resource: expectedResource,
          authorization_servers: [expectedOrigin],
          scopes_supported: ["partner:catalog", "partner:cart"],
        });
      }
      if (s === expectedOrigin + "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: expectedOrigin,
          authorization_endpoint: expectedOrigin + "/auth/authorize",
          token_endpoint: expectedOrigin + "/auth/token",
          client_id_metadata_document_supported: true,
          code_challenge_methods_supported: ["S256"],
          scopes_supported: ["partner:catalog", "partner:cart"],
        });
      }
      if (s === expectedOrigin + "/auth/token") {
        return Response.json({
          access_token: "partner-acc",
          refresh_token: "partner-ref",
          expires_in: 3600,
          scope: "partner:catalog partner:cart",
          token_type: "Bearer",
        });
      }
      expect(s).toBe(expectedResource);
      const { method, id, params } = JSON.parse(String(options?.body));
      const rpc = (result: object) => ({ jsonrpc: "2.0", id, result });
      if (method === "initialize") {
        return Response.json(
          rpc({
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "fake-partner", version: "1" },
          }),
        );
      }
      if (method === "notifications/initialized")
        return new Response(null, { status: 202 });
      if (method === "tools/list") {
        return Response.json(
          rpc({
            tools: [
              "get_saved_addresses",
              "search_restaurants",
              "get_restaurant_menu",
              "get_cart",
              "create_cart",
              "update_cart",
            ].map((name) => ({ name, inputSchema: { type: "object" } })),
          }),
        );
      }
      mcpCalls.push(params.name);
      if (params.name === "get_saved_addresses") {
        return Response.json(
          rpc({
            content: [],
            structuredContent: {
              status: "success",
              data: [{ id: "ke_addr_1", city: "Nairobi", state: "Nairobi" }],
            },
          }),
        );
      }
      if (params.name === "create_cart") {
        remoteCart = {
          cart_id: "ke_cart_1",
          vendor_id: params.arguments.vendor_id,
          vendor_name: "Nairobi Grill",
          address_id: params.arguments.address_id,
          currency: "KES",
          total: 150000,
          items: params.arguments.items,
        };
        return Response.json(
          rpc({
            content: [],
            structuredContent: { status: "success", data: remoteCart },
          }),
        );
      }
      if (params.name === "get_cart") {
        return Response.json(
          rpc({
            content: [],
            structuredContent: { status: "success", data: remoteCart },
          }),
        );
      }
      throw Error("Unexpected tool: " + params.name);
    };

    const dir = mkdtempSync(join(tmpdir(), "delvry-partner-"));
    // Notice baseCfg has CHOWDECK_ENV="sandbox" while partnerCfg runs in "production".
    const baseCfg = loadConfig({
      SQLITE_PATH: join(dir, "partner.sqlite"),
      PUBLIC_BASE_URL: "https://bot.example.org",
      TELEGRAM_BOT_TOKEN: "12345:mock",
      ENCRYPTION_ACTIVE_KEY_ID: "a",
      ENCRYPTION_KEYS_JSON: JSON.stringify({ a: keyA }),
    });
    const env = fakePartnerPlugin.resolveEnvironment(partnerCfg);
    expect(env).toBe("production");
    const db = await openStorage(baseCfg, undefined, env);
    try {
      const d = await discover(partnerCfg, request, partnerOAuthSpec);
      expect(d.provider).toBe("fake_partner");
      expect(d.environment).toBe("production");
      expect(d.resource).toBe(expectedResource);

      const auth = oauth(db, partnerCfg, d, request, partnerOAuthSpec);
      const loginUrl = new URL(await auth.login("42"));
      let stagedRef = "";
      await auth.callback(
        new URLSearchParams({
          state: loginUrl.searchParams.get("state")!,
          code: "partner-code",
        }),
        async (_id, ref) => {
          stagedRef = ref ?? "";
          return "88";
        },
      );
      await auth.confirm("42", stagedRef, "88", true);

      const probe = await auth.probe("42");
      expect(probe).toMatchObject({
        provider: "fake_partner",
        environment: "production",
        count: 6,
      });

      const provider = fakePartnerPlugin.create!(auth, partnerCfg);
      const orders = ordering(db, provider, env);
      const api = orders({ sender: "42", chat: "42", private: true });

      // Cart works in production for FakePartner without CHOWDECK_LIVE_CART, using string IDs and KES.
      const cart = await api.edit("create_cart", {
        vendor_id: "ke_vendor_1",
        address_id: "ke_addr_1",
        items: [{ item_id: "nyama_1", type: "menu", quantity: 1 }],
      });
      expect(cart).toMatchObject({
        cart_id: "ke_cart_1",
        currency: "KES",
        total: 150000,
      });
      expect(money(150000, "KES", provider.supportedCurrencies)).toBe(
        "KSh 1,500.00",
      );
      expect(() => money(150000, "NGN", provider.supportedCurrencies)).toThrow(
        "Invalid money",
      );

      // Disabled capabilities fail closed before network calls.
      await expect(
        api.prepare("ke_vendor_1", {}, async () => "1"),
      ).rejects.toThrow("FakePartner does not support checkout");
      await expect(api.voucher("PROMO", "KES")).rejects.toThrow(
        "FakePartner does not support vouchers",
      );
      expect(mcpCalls).toEqual([
        "get_saved_addresses",
        "create_cart",
        "get_cart",
      ]);

      // Telegram adapter uses FakePartner's environment/displayName and does not apply Chowdeck live-testing notices.
      const { bot } = telegram(baseCfg, auth, { db, orders, render });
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
      const texts: string[] = [];
      bot.api.config.use(async (_, method, payload) => {
        if (method === "sendMessage" || method === "editMessageText") {
          texts.push(String((payload as { text?: string }).text ?? ""));
          return { ok: true, result: { message_id: texts.length } as never };
        }
        return { ok: true, result: true as never };
      });
      await bot.handleUpdate({
        update_id: 1,
        message: {
          message_id: 1,
          date: 1,
          from: { id: 42, is_bot: false, first_name: "tester" },
          chat: { id: 42, type: "private", first_name: "tester" },
          text: "/home",
          entities: [{ type: "bot_command", offset: 0, length: 5 }],
        },
      });
      expect(texts.at(-1)).toContain("FakePartner Menu");
      await bot.handleUpdate({
        update_id: 2,
        message: {
          message_id: 2,
          date: 1,
          from: { id: 42, is_bot: false, first_name: "tester" },
          chat: { id: 42, type: "private", first_name: "tester" },
          text: "/checkout",
          entities: [{ type: "bot_command", offset: 0, length: 9 }],
        },
      });
      expect(texts.at(-1)).toContain(
        "FakePartner does not support in-chat checkout yet.",
      );
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces fail-safe production policies independently of Chowdeck live config", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delvry-live-policy-"));
    try {
      // Case A: Chowdeck config has CHOWDECK_LIVE_CART=true, but FakeProd omits livePolicy -> must fail closed in production.
      const chowdeckCartCfg = loadConfig({
        CHOWDECK_ENV: "production",
        CHOWDECK_LIVE_READ_ONLY: "false",
        CHOWDECK_LIVE_CART: "true",
        TELEGRAM_ALLOWED_USER_IDS: "42",
        SQLITE_PATH: "./data/live-readonly.sqlite",
        PUBLIC_BASE_URL: "https://bot.example.org",
        TELEGRAM_BOT_TOKEN: "12345:mock",
        ENCRYPTION_ACTIVE_KEY_ID: "a",
        ENCRYPTION_KEYS_JSON: JSON.stringify({ a: keyA }),
      });
      const dbA = await openStorage(
        { ...chowdeckCartCfg, SQLITE_PATH: join(dir, "a.sqlite") },
        undefined,
        "production",
      );
      try {
        const remoteCalls: string[] = [];
        const failSafeProvider: DeliveryProvider = {
          id: "fake_prod",
          displayName: "FakeProd",
          capabilities: FULL_CAPABILITIES,
          supportedCurrencies: new Set(["EUR"]),
          // Intentionally omit livePolicy to verify fail-safe default in production.
          run: (_, job) =>
            job("gen-p", async (tool) => {
              remoteCalls.push(tool);
              if (tool === "get_saved_addresses")
                return [{ id: "eu_1", city: "Paris", state: "IDF" }];
              if (tool === "search_restaurants")
                return [{ id: "st_1", name: "Bistro" }];
              if (tool === "get_restaurant_menu")
                return [{ item_id: "it_1", name: "Pasta", price: 900 }];
              throw Error("Forbidden live write reached provider: " + tool);
            }),
        };

        await dbA.transaction(
          {
            user_id: "tg-42",
            provider: "fake_prod",
            environment: "production",
          },
          async (r) => {
            await r.insert("channel_users", {
              channel: "telegram",
              external_user_id: "42",
              ai_enabled: 0,
              created_at: 1,
            });
            await r.insert("oauth_tokens", {
              generation: "gen-p",
              access_token_enc: "tok",
              access_expires_at: 9999999999999,
              refresh_in_progress: 0,
              updated_at: 1,
              scopes: "cart:write checkout:write addresses:write",
            });
          },
        );

        const ordersA = ordering(dbA, failSafeProvider, "production");
        const apiA = ordersA({ sender: "42", chat: "42", private: true });

        // Core ordering layer blocks all production writes fail-closed despite FULL_CAPABILITIES & CHOWDECK_LIVE_CART=true.
        await expect(apiA.edit("create_cart", {})).rejects.toThrow(
          "FakeProd live policy disables allowCartWrites",
        );
        await expect(apiA.prepare("st_1", {}, async () => "1")).rejects.toThrow(
          "FakeProd live policy disables allowCheckout",
        );
        await expect(apiA.voucher("CODE", "EUR")).rejects.toThrow(
          "FakeProd live policy disables allowVoucherRedemption",
        );
        await expect(
          apiA.address(
            {
              street: "1 Rue",
              pretty_name: "Home",
              city: "Paris",
              state: "IDF",
              country: "France",
              latitude: 48.85,
              longitude: 2.35,
            },
            async () => "1",
          ),
        ).rejects.toThrow("FakeProd live policy disables allowAddressWrites");
        await expect(apiA.read("get_cart", {})).rejects.toThrow(
          "FakeProd live policy disables allowCartWrites",
        );
        await expect(apiA.read("get_payment_options", {})).rejects.toThrow(
          "FakeProd live policy disables allowCheckout",
        );

        // Read-only catalog/address reads still work.
        expect(await apiA.read("get_saved_addresses", {})).toHaveLength(1);
        expect(remoteCalls).toEqual(["get_saved_addresses"]);

        // Telegram layer also fails closed and does NOT inherit CHOWDECK_LIVE_CART=true.
        const { bot } = telegram(
          chowdeckCartCfg,
          {
            provider: "fake_prod",
            displayName: "FakeProd",
            environment: "production",
            login: vi.fn(async () => "https://example.org"),
            logout: vi.fn(),
            callback: vi.fn(),
            confirm: vi.fn(),
            probe: vi.fn(),
          },
          { db: dbA, orders: ordersA, render },
        );
        bot.botInfo = {
          id: 1,
          is_bot: true,
          first_name: "bot",
          username: "test_bot",
        } as typeof bot.botInfo;
        const replies: string[] = [];
        bot.api.config.use(async (_, method, payload) => {
          if (method === "sendMessage" || method === "editMessageText") {
            replies.push(String((payload as { text?: string }).text ?? ""));
            return {
              ok: true,
              result: { message_id: replies.length } as never,
            };
          }
          return { ok: true, result: true as never };
        });
        let uid = 1;
        const cmd = (text: string) =>
          bot.handleUpdate({
            update_id: uid++,
            message: {
              message_id: uid,
              date: 1,
              from: { id: 42, is_bot: false, first_name: "t" },
              chat: { id: 42, type: "private", first_name: "t" },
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

        await cmd("/cart");
        expect(replies.at(-1)).toContain("read-only");
        await cmd("/checkout");
        expect(replies.at(-1)).toContain("disabled in live testing");
        await cmd("/vouchers");
        expect(replies.at(-1)).toContain("read-only");
        await cmd("/address");
        expect(replies.at(-1)).toContain("Paris");
        await cmd("/address 10 Rue de Rivoli");
        expect(replies.at(-1)).toContain("Saving addresses is disabled");
        expect(remoteCalls).toEqual([
          "get_saved_addresses",
          "get_saved_addresses",
        ]);
      } finally {
        await dbA.close();
      }

      // Case B: Chowdeck config is sandbox (CHOWDECK_LIVE_CART=false), while FakeProd runs in production with scoped cart writes.
      const chowdeckSandboxCfg = loadConfig({
        CHOWDECK_ENV: "sandbox",
        CHOWDECK_LIVE_CART: "false",
        SQLITE_PATH: join(dir, "b.sqlite"),
        PUBLIC_BASE_URL: "https://bot.example.org",
        TELEGRAM_BOT_TOKEN: "12345:mock",
        LLM_PROVIDER: "openai",
        LLM_MODEL: "test-model",
        LLM_API_KEY: "secret",
        ENCRYPTION_ACTIVE_KEY_ID: "a",
        ENCRYPTION_KEYS_JSON: JSON.stringify({ a: keyA }),
      });
      const dbB = await openStorage(
        chowdeckSandboxCfg,
        undefined,
        "production",
      );
      try {
        const providerB: DeliveryProvider = {
          id: "fake_prod",
          displayName: "FakeProd",
          capabilities: FULL_CAPABILITIES,
          supportedCurrencies: new Set(["EUR"]),
          livePolicy: {
            ...FAIL_SAFE_LIVE_POLICY,
            allowCartWrites: true,
            cartWriteScope: "fake:cart",
          },
          run: (_, job) =>
            job("gen-b", async (tool) => {
              if (tool === "get_saved_addresses")
                return [{ id: "eu_1", city: "Berlin", state: "BE" }];
              if (tool === "search_restaurants")
                return [{ id: "st_1", name: "Pasta Spot" }];
              if (tool === "get_restaurant_menu")
                return [{ item_id: "it_1", name: "Pasta", price: 1100 }];
              if (tool === "get_cart") return null;
              throw Error("Unexpected tool: " + tool);
            }),
        };

        const ownerB = {
          user_id: "tg-42",
          provider: "fake_prod",
          environment: "production",
        } as const;
        await dbB.transaction(ownerB, async (r) => {
          await r.insert("channel_users", {
            channel: "telegram",
            external_user_id: "42",
            ai_enabled: 1,
            created_at: 1,
          });
          await r.insert("oauth_tokens", {
            generation: "gen-b",
            access_token_enc: "tok",
            access_expires_at: 9999999999999,
            refresh_in_progress: 0,
            updated_at: 1,
            scopes: "fake:read",
          });
          await r.insert("conversation_sessions", {
            revision: 1,
            menu_state_enc: JSON.stringify({ address: "eu_1", vendor: "st_1" }),
            ai_history_enc: JSON.stringify({
              provider: "openai",
              model: "test-model",
              endpoint: "https://api.openai.com/v1/chat/completions",
            }),
            updated_at: Date.now(),
          });
        });

        const ordersB = ordering(dbB, providerB, "production");
        const aiFetch: typeof fetch = async (_u, opts) => {
          const body = JSON.parse(String(opts?.body));
          const msg = JSON.parse(body.messages.at(-1).content);
          return Response.json({
            choices: [
              {
                message: {
                  tool_calls: [
                    {
                      function: {
                        name: body.tools[0].function.name,
                        arguments: JSON.stringify({ ref: msg.choices[0].ref }),
                      },
                    },
                  ],
                },
              },
            ],
          });
        };
        const { bot } = telegram(
          chowdeckSandboxCfg,
          {
            provider: "fake_prod",
            displayName: "FakeProd",
            environment: "production",
            login: vi.fn(async () => "https://example.org"),
            logout: vi.fn(),
            callback: vi.fn(),
            confirm: vi.fn(),
            probe: vi.fn(),
          },
          { db: dbB, orders: ordersB, render, request: aiFetch },
        );
        bot.botInfo = {
          id: 1,
          is_bot: true,
          first_name: "bot",
          username: "test_bot",
        } as typeof bot.botInfo;
        const replies: string[] = [];
        bot.api.config.use(async (_, method, payload) => {
          if (method === "sendMessage" || method === "editMessageText") {
            replies.push(String((payload as { text?: string }).text ?? ""));
            return {
              ok: true,
              result: { message_id: replies.length } as never,
            };
          }
          return { ok: true, result: true as never };
        });
        let uid = 1;
        const send = (text: string, isCmd = false) =>
          bot.handleUpdate({
            update_id: uid++,
            message: {
              message_id: uid,
              date: 1,
              from: { id: 42, is_bot: false, first_name: "t" },
              chat: { id: 42, type: "private", first_name: "t" },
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
            },
          });

        // Without fake:cart scope, both /cart AND AI natural-language "order 1 pasta" are blocked.
        await send("/cart", true);
        expect(replies.at(-1)).toContain("approve cart access");
        await send("order 1 pasta", false);
        expect(replies.some((t) => t.includes("approve cart access"))).toBe(
          true,
        );
        // Checkout remains blocked even though CHOWDECK_ENV is sandbox.
        await send("/checkout", true);
        expect(replies.at(-1)).toContain("disabled in live testing");

        // Grant fake:cart scope -> /cart now succeeds despite CHOWDECK_LIVE_CART=false, while /checkout stays blocked.
        await dbB.transaction(ownerB, (r) =>
          r.update("oauth_tokens", {}, { scopes: "fake:read fake:cart" }),
        );
        await send("/cart", true);
        expect(replies.at(-1)).toContain("Your cart is empty");
        await send("/checkout", true);
        expect(replies.at(-1)).toContain("disabled in live testing");
      } finally {
        await dbB.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports per-provider environments in one deployment across runtime, verify, backup, restore, rotation, and legacy Chowdeck v1 archives", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delvry-multi-env-"));
    const scope = {
      defaultEnvironment: "sandbox" as const,
      providerEnvironments: {
        fake_sandbox: "sandbox" as const,
        fake_prod: "production" as const,
      },
    };
    const baseCfg = loadConfig({
      SQLITE_PATH: join(dir, "mixed.sqlite"),
      PUBLIC_BASE_URL: "https://bot.example.org",
      ENCRYPTION_ACTIVE_KEY_ID: "a",
      ENCRYPTION_KEYS_JSON: JSON.stringify({ a: keyA }),
    });

    const ownerSbx = {
      user_id: "tg-88",
      provider: "fake_sandbox",
      environment: "sandbox" as const,
    };
    const ownerPrd = {
      user_id: "tg-88",
      provider: "fake_prod",
      environment: "production" as const,
    };

    let db = await openStorage(baseCfg, undefined, scope);
    try {
      // Strict per-provider environment isolation: wrong environment for either provider fails closed.
      await expect(
        db.transaction(
          { ...ownerSbx, environment: "production" },
          async () => {},
        ),
      ).rejects.toThrow("Wrong environment");
      await expect(
        db.transaction({ ...ownerPrd, environment: "sandbox" }, async () => {}),
      ).rejects.toThrow("Wrong environment");

      await db.transaction(ownerSbx, async (r) => {
        await r.insert("channel_users", {
          channel: "telegram",
          external_user_id: "88",
          ai_enabled: 0,
          created_at: 1,
        });
        await r.insert("oauth_states", {
          state: "sbx_live_state_1234567890123456789012345678",
          private_chat_id: "88",
          code_verifier_enc: "ver-sbx",
          redirect_uri: "https://bot.example.org/oauth/fake_sandbox/callback",
          expires_at: Date.now() + 300000,
        });
        await r.insert("oauth_states", {
          state: "sbx_old_state_12345678901234567890123456789",
          private_chat_id: "88",
          code_verifier_enc: "ver-old",
          redirect_uri: "https://bot.example.org/oauth/fake_sandbox/callback",
          expires_at: 1,
        });
        await r.insert("oauth_tokens", {
          generation: "g-sbx",
          access_token_enc: "tok-sbx",
          access_expires_at: 9999999999999,
          refresh_in_progress: 0,
          updated_at: 1,
          scopes: "orders:read",
        });
        await r.insert("orders", {
          id: "ord-sbx",
          provider_order_id: "SBX-1",
          vendor_id: "v-sbx",
          vendor_name: "Sandbox Cafe",
          cart_snapshot_enc: JSON.stringify({
            generation: "g-sbx",
            order: "SBX-1",
          }),
          currency: "NGN",
          total_minor: 25000,
          payment_status: "pending",
          fulfillment_status: "preparing",
          tracker_chat_id: "88",
          tracker_message_id: "101",
          is_terminal: 0,
          created_at: Date.now(),
        });
        await r.insert("checkout_attempts", {
          id: "att-sbx",
          approval_id: "app-sbx",
          recovery_enc: "quote-sbx",
          generation: "g-sbx",
          started_at: 1,
          status: "executing",
        });
        await r.insert("checkout_guards", { attempt_id: "att-sbx" });
      });

      await db.transaction(ownerPrd, async (r) => {
        await r.insert("oauth_states", {
          state: "prd_live_state_1234567890123456789012345678",
          private_chat_id: "88",
          code_verifier_enc: "ver-prd",
          redirect_uri: "https://bot.example.org/oauth/fake_prod/callback",
          expires_at: Date.now() + 300000,
        });
        await r.insert("oauth_states", {
          state: "prd_old_state_12345678901234567890123456789",
          private_chat_id: "88",
          code_verifier_enc: "ver-old",
          redirect_uri: "https://bot.example.org/oauth/fake_prod/callback",
          expires_at: 1,
        });
        await r.insert("oauth_tokens", {
          generation: "g-prd",
          access_token_enc: "tok-prd",
          access_expires_at: 9999999999999,
          refresh_in_progress: 0,
          updated_at: 1,
          scopes: "orders:read",
        });
        await r.insert("orders", {
          id: "ord-prd",
          provider_order_id: "PRD-1",
          vendor_id: "v-prd",
          vendor_name: "Prod Bistro",
          cart_snapshot_enc: JSON.stringify({
            generation: "g-prd",
            order: "PRD-1",
          }),
          currency: "EUR",
          total_minor: 1899,
          payment_status: "pending",
          fulfillment_status: "preparing",
          tracker_chat_id: "88",
          tracker_message_id: "202",
          is_terminal: 0,
          created_at: Date.now(),
        });
        await r.insert("checkout_attempts", {
          id: "att-prd",
          approval_id: "app-prd",
          recovery_enc: "quote-prd",
          generation: "g-prd",
          started_at: 1,
          status: "executing",
        });
        await r.insert("checkout_guards", { attempt_id: "att-prd" });
      });

      // OAuth state lookups work across both environments and isolate providers.
      expect(
        await db.stateBinding("sbx_live_state_1234567890123456789012345678"),
      ).toEqual({
        user_id: "tg-88",
        provider: "fake_sandbox",
        environment: "sandbox",
      });
      expect(
        await db.stateBinding("prd_live_state_1234567890123456789012345678"),
      ).toEqual({
        user_id: "tg-88",
        provider: "fake_prod",
        environment: "production",
      });
      expect(
        await db.stateOwner(
          "prd_live_state_1234567890123456789012345678",
          "fake_sandbox",
        ),
      ).toBeUndefined();

      // Sweeps and startup maintenance cover BOTH sandbox and production providers.
      await db.sweepAuth(true);
      expect(
        await db.stateBinding("sbx_old_state_12345678901234567890123456789"),
      ).toBeUndefined();
      expect(
        await db.stateBinding("prd_old_state_12345678901234567890123456789"),
      ).toBeUndefined();

      await db.maintainOrders(true);
      await db.transaction(ownerSbx, async (r) => {
        expect((await r.list("checkout_attempts"))[0]?.status).toBe(
          "uncertain",
        );
      });
      await db.transaction(ownerPrd, async (r) => {
        expect((await r.list("checkout_attempts"))[0]?.status).toBe(
          "uncertain",
        );
      });

      // Tracking returns both providers with their exact environments and routes polling cleanly.
      const tracked = await db.tracking();
      expect(
        tracked.map((r) => [r.provider, r.environment, r.id]).sort(),
      ).toEqual([
        ["fake_prod", "production", "ord-prd"],
        ["fake_sandbox", "sandbox", "ord-sbx"],
      ]);

      const published: Array<[string | undefined, string | undefined, string]> =
        [];
      const makeTrackerOrders = (
        id: string,
        env: ProviderEnvironment,
        gen: string,
        currency: string,
      ) =>
        ordering(
          db,
          {
            id,
            displayName: id,
            capabilities: FULL_CAPABILITIES,
            supportedCurrencies: new Set([currency]),
            livePolicy: {
              ...FAIL_SAFE_LIVE_POLICY,
              allowBackgroundTracking: true,
            },
            run: (_, job) =>
              job(gen, async (tool) => {
                if (tool === "get_checkout_status")
                  return {
                    payment_status: "paid",
                    time_payment_confirmed: "2026-01-01T00:00:00Z",
                  };
                if (tool === "get_order_status") return { status: "preparing" };
                return [];
              }),
          },
          env,
        );
      const tick = tracker(
        db,
        new Map([
          [
            "fake_sandbox",
            makeTrackerOrders("fake_sandbox", "sandbox", "g-sbx", "NGN"),
          ],
          [
            "fake_prod",
            makeTrackerOrders("fake_prod", "production", "g-prd", "EUR"),
          ],
        ]),
        Date.now,
        async (_u, key, _msg, _state, prov, env) => {
          published.push([prov, env, key]);
        },
      );
      await tick();
      expect(published.sort()).toEqual([
        ["fake_prod", "production", "ord-prd"],
        ["fake_sandbox", "sandbox", "ord-sbx"],
      ]);

      // Verify & backup cover BOTH environments without leaking plaintext.
      expect(await db.verifyRecords()).toBe(1);
      const mixedArchive = await db.backup();
      expect(mixedArchive).not.toMatch(/quote-sbx|quote-prd|tok-sbx|tok-prd/);
      await db.close();

      // Reject restoring mixed archive into wrong single-env or swapped-env target.
      const wrongTarget = {
        ...baseCfg,
        SQLITE_PATH: join(dir, "wrong-target.sqlite"),
      };
      db = await openStorage(wrongTarget);
      await expect(db.restore(mixedArchive)).rejects.toThrow();
      await db.close();

      db = await openStorage(wrongTarget, undefined, {
        defaultEnvironment: "sandbox",
        providerEnvironments: {
          fake_sandbox: "production",
          fake_prod: "sandbox",
        },
      });
      await expect(db.restore(mixedArchive)).rejects.toThrow();
      await db.close();

      // Restore into matching multi-environment target and rotate keys across BOTH environments.
      const restoredCfg = {
        ...baseCfg,
        SQLITE_PATH: join(dir, "restored.sqlite"),
      };
      db = await openStorage(restoredCfg, undefined, scope);
      await expect(db.restore(mixedArchive + "x")).rejects.toThrow();
      expect(await db.restore(mixedArchive)).toBe(1);
      await db.close();

      db = await openStorage(
        {
          ...restoredCfg,
          ENCRYPTION_ACTIVE_KEY_ID: "b",
          ENCRYPTION_KEYS_JSON: { a: keyA, b: keyB },
        },
        undefined,
        scope,
      );
      await db.rotateKeys();
      await db.close();

      // Reopen with ONLY key b (old key retired) and verify BOTH sandbox and production rows decrypt cleanly.
      db = await openStorage(
        {
          ...restoredCfg,
          ENCRYPTION_ACTIVE_KEY_ID: "b",
          ENCRYPTION_KEYS_JSON: { b: keyB },
        },
        undefined,
        scope,
      );
      expect(await db.verifyRecords()).toBe(1);
      await db.transaction(ownerSbx, async (r) => {
        expect(await r.list("orders")).toHaveLength(1);
        expect((await r.list("checkout_attempts"))[0]).toMatchObject({
          recovery_enc: "quote-sbx",
          status: "uncertain",
        });
        expect(await r.list("checkout_guards")).toHaveLength(1);
      });
      await db.transaction(ownerPrd, async (r) => {
        expect(await r.list("orders")).toHaveLength(1);
        expect((await r.list("checkout_attempts"))[0]).toMatchObject({
          recovery_enc: "quote-prd",
          status: "uncertain",
        });
        expect(await r.list("checkout_guards")).toHaveLength(1);
      });
      await db.close();

      // Opening the mixed DB with a mismatched provider environment fails closed on verifyRecords().
      db = await openStorage(
        {
          ...restoredCfg,
          ENCRYPTION_ACTIVE_KEY_ID: "b",
          ENCRYPTION_KEYS_JSON: { b: keyB },
        },
        undefined,
        "sandbox",
      );
      await expect(db.verifyRecords()).rejects.toThrow("Wrong environment");
      await db.close();

      // Legacy Chowdeck v1 sandbox archive restores forward cleanly into a mixed deployment where chowdeck=sandbox,
      // and rejects restoring into a deployment where chowdeck=production.
      const legacyCfg = {
        ...baseCfg,
        SQLITE_PATH: join(dir, "legacy-chowdeck.sqlite"),
      };
      db = await openStorage(legacyCfg);
      const chowOwner = {
        user_id: "tg-91",
        provider: "chowdeck",
        environment: "sandbox" as const,
      };
      await db.transaction(chowOwner, async (r) => {
        await r.insert("channel_users", {
          channel: "telegram",
          external_user_id: "91",
          ai_enabled: 0,
          created_at: 1,
        });
        await r.insert("checkout_attempts", {
          id: "att-cd",
          approval_id: "app-cd",
          recovery_enc: "legacy-chowdeck-quote",
          generation: "g-cd",
          started_at: 1,
          status: "executing",
        });
        await r.insert("checkout_guards", { attempt_id: "att-cd" });
      });
      const legacyArchive = await db.backup();
      await db.close();

      // Reject legacy sandbox Chowdeck archive when target maps chowdeck -> production.
      const mismatchCdCfg = {
        ...baseCfg,
        SQLITE_PATH: join(dir, "mismatch-cd.sqlite"),
      };
      db = await openStorage(mismatchCdCfg, undefined, {
        defaultEnvironment: "sandbox",
        providerEnvironments: {
          chowdeck: "production",
          fake_prod: "production",
        },
      });
      await expect(db.restore(legacyArchive)).rejects.toThrow(
        "Archive scope mismatch",
      );
      await db.close();

      // Accept legacy sandbox Chowdeck archive into mixed deployment even when defaultEnvironment="production"
      // as long as chowdeck is explicitly mapped to "sandbox".
      const upgradedCfg = {
        ...baseCfg,
        SQLITE_PATH: join(dir, "upgraded-cd.sqlite"),
      };
      db = await openStorage(upgradedCfg, undefined, {
        defaultEnvironment: "production",
        providerEnvironments: { chowdeck: "sandbox", fake_prod: "production" },
      });
      expect(await db.restore(legacyArchive)).toBe(1);
      await db.verifyRecords();
      await db.transaction(chowOwner, async (r) => {
        expect((await r.list("checkout_attempts"))[0]).toMatchObject({
          recovery_enc: "legacy-chowdeck-quote",
          status: "uncertain",
        });
        expect(await r.list("checkout_guards")).toHaveLength(1);
      });
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("boots a non-OAuth provider end-to-end with provider-owned config/environment and fails closed on invalid setup", async () => {
    type ApiKeyConfig = {
      FAKE_ENV: ProviderEnvironment;
      FAKE_API_KEY: string;
      FAKE_CURRENCY: "EUR" | "GBP";
    };

    const discoveryCapabilities: ProviderCapabilities = {
      addresses: true,
      addressWrite: false,
      search: true,
      menu: true,
      cart: false,
      vouchers: false,
      checkout: false,
      tracking: false,
      reorder: false,
    };

    let transportCalls = 0;
    const apiKeyPlugin: ProviderPlugin<ApiKeyConfig> = {
      id: "fake_apikey",
      displayName: "FakeApiKey",
      capabilities: discoveryCapabilities,
      supportedCurrencies: new Set(["EUR", "GBP"]),
      authKind: "custom",
      staticSessionGeneration: "apikey-v1",
      loadConfig(env) {
        const mode = env.FAKE_ENV;
        const apiKey = env.FAKE_API_KEY?.trim();
        const currency = env.FAKE_CURRENCY ?? "EUR";
        if (mode !== "sandbox" && mode !== "production")
          throw Error("Invalid FAKE_ENV");
        if (!apiKey) throw Error("Missing FAKE_API_KEY");
        if (currency !== "EUR" && currency !== "GBP")
          throw Error("Invalid FAKE_CURRENCY");
        return {
          FAKE_ENV: mode,
          FAKE_API_KEY: apiKey,
          FAKE_CURRENCY: currency,
        };
      },
      resolveEnvironment: (cfg) => cfg.FAKE_ENV,
      async bootstrap({ providerConfig }) {
        const currencies = new Set([providerConfig.FAKE_CURRENCY]);
        const provider: DeliveryProvider = {
          id: "fake_apikey",
          displayName: "FakeApiKey",
          capabilities: discoveryCapabilities,
          supportedCurrencies: currencies,
          livePolicy: FAIL_SAFE_LIVE_POLICY,
          staticSessionGeneration: "apikey-v1",
          run: (_userId, job) =>
            job("apikey-v1", async (tool) => {
              transportCalls++;
              if (tool === "get_saved_addresses")
                return [
                  { id: "uk_1", city: "London", state: "Greater London" },
                ];
              if (tool === "search_restaurants")
                return [
                  {
                    id: "store_uk_1",
                    name: "Sushi Hub",
                    rating: 4.9,
                    currency: providerConfig.FAKE_CURRENCY,
                  },
                ];
              if (tool === "get_restaurant_menu")
                return {
                  vendor_name: "Sushi Hub",
                  currency: providerConfig.FAKE_CURRENCY,
                  items: [
                    { item_id: "roll_1", name: "Salmon Roll", price: 850 },
                  ],
                };
              throw Error("Forbidden tool: " + tool);
            }),
        };
        return {
          provider,
          environment: providerConfig.FAKE_ENV,
          auth: {
            provider: "fake_apikey",
            displayName: "FakeApiKey",
            environment: providerConfig.FAKE_ENV,
            supportsOAuth: false,
            login: async () => {
              throw Error("OAuth unused");
            },
            logout: async () => {},
            probe: async () => ({
              provider: "fake_apikey",
              environment: providerConfig.FAKE_ENV,
              protocol: "rest-v1",
              count: 3,
              paymentSchemas: [],
            }),
            isLinked: async () => true,
          },
          oauthRoutes: [],
        };
      },
    };

    const mismatchPlugin: ProviderPlugin<ApiKeyConfig> = {
      ...apiKeyPlugin,
      id: "broken_plugin",
      displayName: "BrokenPlugin",
      async bootstrap(ctx) {
        const bundle = await apiKeyPlugin.bootstrap(ctx);
        return {
          ...bundle,
          environment: "sandbox",
        };
      },
    };

    const registry = createProviderRegistry([
      chowdeckPlugin as unknown as AnyProviderPlugin,
      apiKeyPlugin as unknown as AnyProviderPlugin,
      mismatchPlugin as unknown as AnyProviderPlugin,
    ]);

    const dir = mkdtempSync(join(tmpdir(), "delvry-runtime-"));
    try {
      const baseEnv: NodeJS.ProcessEnv = {
        DELIVERY_PROVIDER: "fake_apikey",
        FAKE_ENV: "production",
        FAKE_API_KEY: "test-api-key",
        FAKE_CURRENCY: "GBP",
        // Notice: NO CHOWDECK_* vars, NO PUBLIC_BASE_URL, custom SQLite path!
        DATABASE_TYPE: "sqlite",
        SQLITE_PATH: join(dir, "apikey.sqlite"),
        TELEGRAM_BOT_TOKEN: "12345:mock",
        TELEGRAM_ALLOWED_USER_IDS: "42",
        ENCRYPTION_ACTIVE_KEY_ID: "a",
        ENCRYPTION_KEYS_JSON: JSON.stringify({ a: keyA }),
      };

      // Fail-closed cases before starting.
      const outbound = vi.fn<typeof fetch>(async () => {
        throw Error("Unexpected external network call");
      });
      await expect(
        createRuntime(
          { ...baseEnv, FAKE_API_KEY: "" },
          { registry, request: outbound },
        ),
      ).rejects.toThrow("Missing FAKE_API_KEY");
      await expect(
        createRuntime(
          { ...baseEnv, FAKE_ENV: "staging" },
          { registry, request: outbound },
        ),
      ).rejects.toThrow("Invalid FAKE_ENV");
      await expect(
        createRuntime(
          { ...baseEnv, DELIVERY_PROVIDER: "unknown_provider" },
          { registry, request: outbound },
        ),
      ).rejects.toThrow("Invalid settings: DELIVERY_PROVIDER");
      // Mismatched bootstrap environment fails closed AND releases the SQLite lock cleanly.
      const mismatchPath = join(dir, "mismatch.sqlite");
      await expect(
        createRuntime(
          {
            ...baseEnv,
            DELIVERY_PROVIDER: "broken_plugin",
            SQLITE_PATH: mismatchPath,
          },
          { registry, request: outbound },
        ),
      ).rejects.toThrow("Provider bootstrap scope mismatch");
      // Reopening the same DB succeeds immediately because the failed bootstrap closed the lock.
      const lockCheck = await openStorage(
        loadConfig({ ...baseEnv, SQLITE_PATH: mismatchPath }, registry),
        undefined,
        "production",
      );
      await lockCheck.close();

      // Valid non-OAuth provider boots cleanly with zero OAuth discovery calls.
      const runtime = await createRuntime(baseEnv, {
        registry,
        request: outbound,
      });
      try {
        expect(outbound).not.toHaveBeenCalled();
        expect(runtime.environment).toBe("production");
        await runtime.prepare();

        // HTTP server exposes /healthz with security headers and does NOT mount OAuth routes.
        const healthBefore = await runtime.app.inject("/healthz");
        expect(healthBefore.statusCode).toBe(503);
        expect(healthBefore.headers["cache-control"]).toBe("no-store");
        expect(healthBefore.headers["referrer-policy"]).toBe("no-referrer");
        expect(
          (await runtime.app.inject("/oauth/client-metadata.json")).statusCode,
        ).toBe(404);
        expect(
          (await runtime.app.inject("/oauth/callback?state=abc")).statusCode,
        ).toBe(404);

        // End-to-end Telegram routing without OAuth login or pre-seeded channel_users.
        runtime.bot.botInfo = {
          id: 1,
          is_bot: true,
          first_name: "bot",
          username: "test_bot",
        } as typeof runtime.bot.botInfo;
        const sent: string[] = [];
        runtime.bot.api.config.use(async (_, method, payload) => {
          if (method === "sendMessage" || method === "editMessageText") {
            sent.push(String((payload as { text?: string }).text ?? ""));
            return { ok: true, result: { message_id: sent.length } as never };
          }
          return { ok: true, result: true as never };
        });

        let uid = 1;
        const sendCmd = (text: string) =>
          runtime.bot.handleUpdate({
            update_id: uid++,
            message: {
              message_id: uid,
              date: 1,
              from: { id: 42, is_bot: false, first_name: "t" },
              chat: { id: 42, type: "private", first_name: "t" },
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

        await sendCmd("/start");
        expect(sent.at(-1)).toContain("FakeApiKey Menu");
        expect(sent.at(-1)).toContain("Account: Connected");
        expect(sent.at(-1)).toContain("Discovery mode");

        await sendCmd("/status");
        expect(sent.at(-1)).toContain("Connected to FakeApiKey");
        expect(sent.at(-1)).toContain("rest-v1");

        // /search auto-selects saved address and creates channel_users without FK errors.
        await sendCmd("/search sushi");
        expect(sent.at(-1)).toContain("Sushi Hub");
        expect(sent.at(-1)).toContain("Fee unknown");

        // Disabled writes stay blocked before touching provider transport.
        const beforeBlocked = transportCalls;
        await sendCmd("/cart");
        expect(sent.at(-1)).toContain(
          "FakeApiKey does not support in-chat carts yet.",
        );
        await sendCmd("/checkout");
        expect(sent.at(-1)).toContain(
          "FakeApiKey does not support in-chat checkout yet.",
        );
        expect(transportCalls).toBe(beforeBlocked);

        // /address with search argument is blocked before mutating session or calling search_addresses.
        await sendCmd("/address 10 Downing Street");
        expect(sent.at(-1)).toContain(
          "FakeApiKey does not support saving addresses in chat yet.",
        );
        expect(transportCalls).toBe(beforeBlocked);

        // /delete_data -> Confirm Delete My Data erases non-OAuth local session and channel_users rows.
        await runtime.db.transaction(
          {
            user_id: "tg-42",
            provider: "fake_apikey",
            environment: "production",
          },
          async (r) => {
            expect(await r.list("conversation_sessions")).toHaveLength(1);
            expect(await r.list("channel_users")).toHaveLength(1);
          },
        );
        let deleteCb = "";
        runtime.bot.api.config.use(async (prev, method, payload, signal) => {
          if (method === "sendMessage" || method === "editMessageText") {
            const p = payload as {
              reply_markup?: {
                inline_keyboard?: Array<
                  Array<{ text: string; callback_data?: string }>
                >;
              };
            };
            for (const btn of p.reply_markup?.inline_keyboard?.flat() ?? []) {
              if (btn.text.includes("Confirm Delete") && btn.callback_data)
                deleteCb = btn.callback_data;
            }
          }
          return prev(method, payload, signal);
        });
        await sendCmd("/delete_data");
        expect(deleteCb).toMatch(/^ord:/);
        await runtime.bot.handleUpdate({
          update_id: uid++,
          callback_query: {
            id: "cb-erase",
            from: { id: 42, is_bot: false, first_name: "t" },
            chat_instance: "ci",
            message: {
              message_id: sent.length,
              date: 1,
              chat: { id: 42, type: "private", first_name: "t" },
            },
            data: deleteCb,
          },
        });
        expect(sent.at(-1)).toContain("local data has been deleted");
        await runtime.db.transaction(
          {
            user_id: "tg-42",
            provider: "fake_apikey",
            environment: "production",
          },
          async (r) => {
            expect(await r.list("conversation_sessions")).toHaveLength(0);
            expect(await r.list("channel_users")).toHaveLength(0);
          },
        );

        // Legacy bare ProviderRunner in production still fails closed on checkout, address writes, and voucher claims.
        const legacyProdOrders = ordering(
          runtime.db,
          async () => {
            throw Error("Should never reach provider");
          },
          "production",
        );
        const legacyApi = legacyProdOrders({
          sender: "42",
          chat: "42",
          private: true,
        });
        await expect(legacyApi.prepare(7, {}, async () => "1")).rejects.toThrow(
          "Chowdeck live policy disables allowCheckout",
        );
        await expect(legacyApi.voucher("CODE", "NGN")).rejects.toThrow(
          "Chowdeck live policy disables allowVoucherRedemption",
        );
        await expect(
          legacyApi.address(
            {
              street: "10 Road",
              pretty_name: "Home",
              city: "Lagos",
              state: "Lagos",
              country: "Nigeria",
              latitude: 6.45,
              longitude: 3.47,
            },
            async () => "1",
          ),
        ).rejects.toThrow("Chowdeck live policy disables allowAddressWrites");

        // Stray OAuth link callback is ignored fail-closed for non-OAuth provider.
        const beforeCb = sent.length;
        await runtime.bot.handleUpdate({
          update_id: uid++,
          callback_query: {
            id: "cb1",
            from: { id: 42, is_bot: false, first_name: "t" },
            chat_instance: "ci",
            message: {
              message_id: 1,
              date: 1,
              chat: { id: 42, type: "private", first_name: "t" },
            },
            data: "link:y:" + "a".repeat(43),
          },
        });
        expect(sent.length).toBe(beforeCb);
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves opaque numeric-looking string order IDs during recovery and tracking while keeping Chowdeck/legacy behavior", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delvry-order-ids-"));
    const cfg = loadConfig({
      SQLITE_PATH: join(dir, "ids.sqlite"),
      PUBLIC_BASE_URL: "https://bot.example.org",
      ENCRYPTION_ACTIVE_KEY_ID: "a",
      ENCRYPTION_KEYS_JSON: JSON.stringify({ a: keyA }),
    });
    const db = await openStorage(cfg);
    try {
      const ctx = { sender: "42", chat: "42", private: true };
      const ownerStr = {
        user_id: "tg-42",
        provider: "fake_str",
        environment: "sandbox" as const,
      };
      await db.transaction(ownerStr, async (r) => {
        await r.insert("channel_users", {
          channel: "telegram",
          external_user_id: "42",
          ai_enabled: 0,
          created_at: 1,
        });
      });

      const seenStatusIds: unknown[] = [];
      const seenTrackIds: unknown[] = [];
      let expectedRemoteId: string | number = "123";
      const makeSnapshot = (checkoutId: string | number) =>
        JSON.stringify({
          cart: {
            cart_id: "cart_1",
            vendor_id: "vendor_1",
            vendor_name: "Opaque Kitchen",
            address_id: "addr_1",
            items: [{ item_id: "item_1", quantity: 1 }],
          },
          prepared: {
            checkout_id: checkoutId,
            expires_at: new Date(Date.now() + 60000).toISOString(),
            quote: {
              fingerprint: "c".repeat(64),
              currency: "EUR",
              amounts: { total: 1200 },
            },
            payment: { label: "Card" },
          },
        });

      const strProvider: DeliveryProvider = {
        id: "fake_str",
        displayName: "FakeStr",
        capabilities: FULL_CAPABILITIES,
        supportedCurrencies: new Set(["EUR"]),
        // Omitting orderIdFormat defaults non-Chowdeck providers to opaque "string".
        run: (_, job) =>
          job("g-str", async (tool, args) => {
            if (tool === "get_order_status") {
              seenStatusIds.push(args.order_id);
              if (typeof args.order_id !== "string")
                throw Error("Expected string order_id");
              return {
                order_id: expectedRemoteId,
                vendor_id: "vendor_1",
                total: 1200,
                currency: "EUR",
                checkout_id: "chk_" + args.order_id,
                status: "preparing",
              };
            }
            if (
              tool === "get_checkout_status" ||
              tool === "get_order_timeline"
            ) {
              seenTrackIds.push(args.order_id);
              if (typeof args.order_id !== "string")
                throw Error("Expected string order_id in tracking");
              return tool === "get_checkout_status"
                ? {
                    payment_status: "paid",
                    time_payment_confirmed: "2026-01-01T00:00:00Z",
                  }
                : [{ time: "2026-01-01T00:00:00Z", title: "Confirmed" }];
            }
            throw Error("Unexpected tool: " + tool);
          }),
      };

      const strApi = ordering(db, strProvider, "sandbox")(ctx);

      // Test "123", "00123", and a large numeric string > Number.MAX_SAFE_INTEGER.
      const cases = ["123", "00123", "9007199254740993123456"];
      for (const [idx, orderId] of cases.entries()) {
        const attemptId = `att-${idx}`;
        expectedRemoteId = orderId;
        await db.transaction(ownerStr, async (r) => {
          await r.insert("checkout_attempts", {
            id: attemptId,
            approval_id: `app-${idx}`,
            recovery_enc: makeSnapshot("chk_" + orderId),
            generation: "g-str",
            started_at: 1,
            status: "uncertain",
            provider_order_id: orderId === "00123" ? "00123" : null,
          });
          await r.insert("checkout_guards", { attempt_id: attemptId });
        });

        // For "00123", submitting "123" must fail closed (no ambiguity with leading zeros).
        if (orderId === "00123") {
          await expect(
            strApi.resolve(attemptId, { order: "123" }),
          ).rejects.toThrow();
        }
        // Invalid values fail closed before calling provider.
        await expect(strApi.resolve(attemptId, { order: "0" })).rejects.toThrow(
          "Invalid order ID",
        );
        await expect(
          strApi.resolve(attemptId, { order: "123\n456" }),
        ).rejects.toThrow("Invalid order ID");

        await strApi.resolve(attemptId, { order: orderId });
        const tracked = await strApi.track(attemptId, true);
        expect(tracked.payment_status).toBe("paid");
      }

      // Every get_order_status and tracking call received exact strings (never coerced to Number).
      expect(seenStatusIds).toContain("123");
      expect(seenStatusIds).toContain("00123");
      expect(seenStatusIds).toContain("9007199254740993123456");
      expect(seenStatusIds.every((v) => typeof v === "string")).toBe(true);
      expect(seenTrackIds).toEqual([
        "123",
        "123",
        "00123",
        "00123",
        "9007199254740993123456",
        "9007199254740993123456",
      ]);

      // Reject mismatched remote type (remote returns numeric 123 when string "123" was expected).
      expectedRemoteId = 123;
      await db.transaction(ownerStr, async (r) => {
        await r.insert("checkout_attempts", {
          id: "att-type-mismatch",
          approval_id: "app-type-mismatch",
          recovery_enc: makeSnapshot("chk_123"),
          generation: "g-str",
          started_at: 1,
          status: "uncertain",
        });
        await r.insert("checkout_guards", { attempt_id: "att-type-mismatch" });
      });
      await expect(
        strApi.resolve("att-type-mismatch", { order: "123" }),
      ).rejects.toThrow("Action unavailable");

      // Strict "number" provider accepts safe numeric strings as numbers and rejects "00123" and large strings.
      const numSeen: unknown[] = [];
      const numProvider: DeliveryProvider = {
        id: "fake_num",
        displayName: "FakeNum",
        capabilities: FULL_CAPABILITIES,
        supportedCurrencies: new Set(["NGN"]),
        orderIdFormat: "number",
        run: (_, job) =>
          job("g-num", async (tool, args) => {
            if (tool === "get_order_status") {
              numSeen.push(args.order_id);
              return {
                order_id: 123,
                vendor_id: 7,
                total: 1000,
                currency: "NGN",
                checkout_id: 55,
                status: "preparing",
              };
            }
            if (tool === "get_checkout_status") {
              numSeen.push(args.order_id);
              return {
                payment_status: "paid",
                time_payment_confirmed: "2026-01-01T00:00:00Z",
              };
            }
            throw Error("Unexpected tool: " + tool);
          }),
      };
      await db.transaction(
        { user_id: "tg-42", provider: "fake_num", environment: "sandbox" },
        async (r) => {
          await r.insert("checkout_attempts", {
            id: "att-num",
            approval_id: "app-num",
            recovery_enc: JSON.stringify({
              cart: {
                cart_id: 1,
                vendor_id: 7,
                vendor_name: "Num Kitchen",
                address_id: 2,
                items: [{ item_id: 3, quantity: 1 }],
              },
              prepared: {
                checkout_id: 55,
                expires_at: new Date(Date.now() + 60000).toISOString(),
                quote: {
                  fingerprint: "d".repeat(64),
                  currency: "NGN",
                  amounts: { total: 1000 },
                },
                payment: { label: "Wallet" },
              },
            }),
            generation: "g-num",
            started_at: 1,
            status: "uncertain",
          });
          await r.insert("checkout_guards", { attempt_id: "att-num" });
        },
      );
      const numApi = ordering(db, numProvider, "sandbox")(ctx);
      await expect(
        numApi.resolve("att-num", { order: "00123" }),
      ).rejects.toThrow("Invalid order ID");
      await expect(
        numApi.resolve("att-num", { order: "9007199254740993" }),
      ).rejects.toThrow("Invalid order ID");
      await expect(
        numApi.resolve("att-num", { order: "ORD-42" }),
      ).rejects.toThrow("Invalid order ID");
      await numApi.resolve("att-num", { order: "123" });
      await numApi.track("att-num");
      expect(numSeen).toEqual([123, 123, 123]);

      // Chowdeck/legacy "auto" preserves numeric coercion for "123" and string pass-through for "ORD-42" & large IDs.
      const autoSeen: unknown[] = [];
      const autoApi = ordering(
        db,
        (_, job) =>
          job("g-cd", async (_tool, args) => {
            autoSeen.push(args.order_id);
            return {
              order_id: args.order_id,
              vendor_id: 7,
              total: 1000,
              currency: "NGN",
              checkout_id: 77,
              status: "preparing",
            };
          }),
        "sandbox",
      )(ctx);
      for (const [idx, input] of ["123", "9007199254740993"].entries()) {
        await db.transaction(
          { user_id: "tg-42", provider: "chowdeck", environment: "sandbox" },
          async (r) => {
            await r.insert("checkout_attempts", {
              id: `att-cd-${idx}`,
              approval_id: `app-cd-${idx}`,
              recovery_enc: JSON.stringify({
                cart: {
                  cart_id: 1,
                  vendor_id: 7,
                  vendor_name: "CD",
                  address_id: 2,
                  items: [{ item_id: 3, quantity: 1 }],
                },
                prepared: {
                  checkout_id: 77,
                  expires_at: new Date(Date.now() + 60000).toISOString(),
                  quote: {
                    fingerprint: "e".repeat(64),
                    currency: "NGN",
                    amounts: { total: 1000 },
                  },
                  payment: { label: "Wallet" },
                },
              }),
              generation: "g-cd",
              started_at: 1,
              status: "uncertain",
            });
            await r.insert("checkout_guards", { attempt_id: `att-cd-${idx}` });
          },
        );
        await autoApi.resolve(`att-cd-${idx}`, { order: input });
      }
      expect(autoSeen).toEqual([123, "9007199254740993"]);
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("restores and verifies cleanly when per-provider overrides map Chowdeck away from defaultEnvironment", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delvry-chowdeck-override-"));
    const baseCfg = loadConfig({
      CHOWDECK_ENV: "sandbox",
      SQLITE_PATH: join(dir, "override-src.sqlite"),
      PUBLIC_BASE_URL: "https://bot.example.org",
      ENCRYPTION_ACTIVE_KEY_ID: "a",
      ENCRYPTION_KEYS_JSON: JSON.stringify({ a: keyA }),
    });
    const prodChowdeckScope = {
      defaultEnvironment: "sandbox" as const,
      providerEnvironments: { chowdeck: "production" as const },
    };
    const equivScope = {
      defaultEnvironment: "sandbox" as const,
      providerEnvironments: {
        chowdeck: "production" as const,
        fake_sbx: "sandbox" as const,
      },
    };
    const invertedScope = {
      defaultEnvironment: "production" as const,
      providerEnvironments: { chowdeck: "sandbox" as const },
    };

    let db = await openStorage(baseCfg, undefined, prodChowdeckScope);
    try {
      const chowProd = {
        user_id: "tg-77",
        provider: "chowdeck",
        environment: "production" as const,
      };
      const fakeSbx = {
        user_id: "tg-77",
        provider: "fake_sbx",
        environment: "sandbox" as const,
      };
      // Chowdeck in defaultEnvironment ("sandbox") is rejected when overridden to "production".
      await expect(
        db.transaction({ ...chowProd, environment: "sandbox" }, async () => {}),
      ).rejects.toThrow("Wrong environment");

      await db.transaction(chowProd, async (r) => {
        await r.insert("channel_users", {
          channel: "telegram",
          external_user_id: "77",
          ai_enabled: 1,
          created_at: 1,
        });
        await r.insert("checkout_attempts", {
          id: "att-cd-prod",
          approval_id: "app-cd-prod",
          recovery_enc: "cd-prod-secret",
          generation: "g-cd-prod",
          started_at: 1,
          status: "executing",
        });
        await r.insert("checkout_guards", { attempt_id: "att-cd-prod" });
        await r.insert("orders", {
          id: "ord-cd-prod",
          provider_order_id: "CD-900",
          vendor_id: "7",
          vendor_name: "Lagos Grill",
          cart_snapshot_enc: JSON.stringify({ order: "CD-900" }),
          currency: "NGN",
          total_minor: 50000,
          payment_status: "pending",
          fulfillment_status: "preparing",
          tracker_chat_id: "77",
          tracker_message_id: "55",
          is_terminal: 0,
          created_at: Date.now(),
        });
      });
      await db.transaction(fakeSbx, async (r) => {
        await r.insert("checkout_attempts", {
          id: "att-fk-sbx",
          approval_id: "app-fk-sbx",
          recovery_enc: "fk-sbx-secret",
          generation: "g-fk-sbx",
          started_at: 1,
          status: "executing",
        });
        await r.insert("checkout_guards", { attempt_id: "att-fk-sbx" });
      });

      expect(await db.verifyRecords()).toBe(1);
      const overrideArchive = await db.backup();
      expect(overrideArchive).not.toMatch(/cd-prod-secret|fk-sbx-secret/);
      await db.close();

      // Reject restoring into single-env sandbox, single-env production, or inverted override.
      const rejectCfg = { ...baseCfg, SQLITE_PATH: join(dir, "reject.sqlite") };
      for (const badScope of [
        "sandbox" as const,
        "production" as const,
        invertedScope,
      ]) {
        db = await openStorage(rejectCfg, undefined, badScope);
        await expect(db.restore(overrideArchive)).rejects.toThrow();
        await db.close();
      }

      // Restore into equivalent scope (explicit redundant fake_sbx=sandbox matches defaultEnvironment)
      // and rotate keys cleanly without mis-scoping Chowdeck to defaultEnvironment.
      const restoredCfg = {
        ...baseCfg,
        SQLITE_PATH: join(dir, "override-restored.sqlite"),
      };
      db = await openStorage(restoredCfg, undefined, equivScope);
      expect(await db.restore(overrideArchive)).toBe(1);
      expect(await db.verifyRecords()).toBe(1);
      await db.transaction(chowProd, async (r) => {
        expect((await r.list("channel_users"))[0]?.ai_enabled).toBe(0);
        expect((await r.list("checkout_attempts"))[0]).toMatchObject({
          recovery_enc: "cd-prod-secret",
          status: "uncertain",
        });
        expect((await r.list("orders"))[0]).toMatchObject({
          tracker_chat_id: null,
          tracker_message_id: null,
        });
      });
      await db.transaction(fakeSbx, async (r) => {
        expect((await r.list("checkout_attempts"))[0]).toMatchObject({
          recovery_enc: "fk-sbx-secret",
          status: "uncertain",
        });
      });
      await db.close();

      // Rotate key a -> b, retire key a, and verify both Chowdeck (production) and fake_sbx (sandbox).
      db = await openStorage(
        {
          ...restoredCfg,
          ENCRYPTION_ACTIVE_KEY_ID: "b",
          ENCRYPTION_KEYS_JSON: { a: keyA, b: keyB },
        },
        undefined,
        prodChowdeckScope,
      );
      await db.rotateKeys();
      await db.close();

      db = await openStorage(
        {
          ...restoredCfg,
          ENCRYPTION_ACTIVE_KEY_ID: "b",
          ENCRYPTION_KEYS_JSON: { b: keyB },
        },
        undefined,
        prodChowdeckScope,
      );
      expect(await db.verifyRecords()).toBe(1);
      await db.close();

      // Reopening with Chowdeck mapped back to sandbox fails closed.
      db = await openStorage(
        {
          ...restoredCfg,
          ENCRYPTION_ACTIVE_KEY_ID: "b",
          ENCRYPTION_KEYS_JSON: { b: keyB },
        },
        undefined,
        invertedScope,
      );
      await expect(db.verifyRecords()).rejects.toThrow("Wrong environment");
      await db.close();

      // Legacy v1 production Chowdeck archive restores into default=sandbox + chowdeck=production,
      // and fails closed into default=production + chowdeck=sandbox.
      const legacyProdCfg = {
        ...baseCfg,
        SQLITE_PATH: join(dir, "legacy-cd-prod.sqlite"),
      };
      db = await openStorage(legacyProdCfg, undefined, "production");
      await db.transaction(chowProd, async (r) => {
        await r.insert("channel_users", {
          channel: "telegram",
          external_user_id: "77",
          ai_enabled: 1,
          created_at: 1,
        });
        await r.insert("checkout_attempts", {
          id: "att-v1-prod",
          approval_id: "app-v1-prod",
          recovery_enc: "legacy-prod-quote",
          generation: "g-v1",
          started_at: 1,
          status: "executing",
        });
        await r.insert("checkout_guards", { attempt_id: "att-v1-prod" });
      });
      const legacyProdArchive = await db.backup();
      await db.close();

      db = await openStorage(
        { ...baseCfg, SQLITE_PATH: join(dir, "v1-prod-reject.sqlite") },
        undefined,
        invertedScope,
      );
      await expect(db.restore(legacyProdArchive)).rejects.toThrow(
        "Archive scope mismatch",
      );
      await db.close();

      db = await openStorage(
        { ...baseCfg, SQLITE_PATH: join(dir, "v1-prod-ok.sqlite") },
        undefined,
        prodChowdeckScope,
      );
      expect(await db.restore(legacyProdArchive)).toBe(1);
      expect(await db.verifyRecords()).toBe(1);
      await db.transaction(chowProd, async (r) => {
        expect((await r.list("channel_users"))[0]?.ai_enabled).toBe(0);
        expect((await r.list("checkout_attempts"))[0]).toMatchObject({
          recovery_enc: "legacy-prod-quote",
          status: "uncertain",
        });
      });
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
