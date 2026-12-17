import { it, expect, vi } from "vitest";
import { loadConfig } from "../src/config/env.js";
import { discover } from "../src/auth/discovery.js";
import { transport } from "../src/mcp/client.js";
import { oauth } from "../src/auth/oauth.js";
import { openStorage } from "../src/storage/factory.js";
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
