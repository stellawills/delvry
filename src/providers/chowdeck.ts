import { z } from "zod";
import { resolve } from "node:path";
import { discover } from "../auth/discovery.js";
import { oauth } from "../auth/oauth.js";
import { DEFAULT_CURRENCIES } from "../core/currency.js";
import type { openStorage } from "../storage/factory.js";
import type { Config } from "../storage/types.js";
import {
  FAIL_SAFE_LIVE_POLICY,
  FULL_CAPABILITIES,
  type Args,
  type Call,
  type CanonicalTool,
  type DeliveryProvider,
  type ProviderConnection,
  type ProviderLivePolicy,
  type ProviderOAuthSpec,
  type ProviderPlugin,
  type ProviderRunner,
} from "./types.js";

export type { Args, Call, ProviderRunner as Provider };
export type Tool = CanonicalTool;
type Storage = Awaited<ReturnType<typeof openStorage>>;

export function validateChowdeckConfigRules(
  cfg: {
    CHOWDECK_ENV: "sandbox" | "production";
    CHOWDECK_LIVE_READ_ONLY: "true" | "false";
    CHOWDECK_LIVE_CART: "true" | "false";
    DATABASE_TYPE: "sqlite" | "postgres" | "mysql";
    SQLITE_PATH: string;
    TELEGRAM_ALLOWED_USER_IDS?: readonly string[];
    ENCRYPTION_ACTIVE_KEY_ID?: string;
    LLM_PROVIDER?: string;
  },
  invalid: (key: string) => void,
) {
  const live = cfg.CHOWDECK_ENV === "production";
  const cart = cfg.CHOWDECK_LIVE_CART === "true";
  if (
    (cart && !live) ||
    (cfg.CHOWDECK_LIVE_READ_ONLY === "true") !== (live && !cart)
  )
    invalid("CHOWDECK_LIVE_READ_ONLY");
  if (live) {
    if (cfg.TELEGRAM_ALLOWED_USER_IDS?.length !== 1)
      invalid("TELEGRAM_ALLOWED_USER_IDS");
    if (cfg.LLM_PROVIDER) invalid("LLM_PROVIDER");
    if (cfg.DATABASE_TYPE !== "sqlite") invalid("DATABASE_TYPE");
    if (!cfg.ENCRYPTION_ACTIVE_KEY_ID) invalid("ENCRYPTION_ACTIVE_KEY_ID");
  }
  if (
    cfg.DATABASE_TYPE === "sqlite" &&
    live !==
      (resolve(cfg.SQLITE_PATH).toLowerCase() ===
        resolve("data/live-readonly.sqlite").toLowerCase())
  )
    invalid("SQLITE_PATH");
}

const chowdeckEnvSchema = z
  .object({
    CHOWDECK_ENV: z.enum(["sandbox", "production"]).default("sandbox"),
    CHOWDECK_LIVE_READ_ONLY: z.enum(["true", "false"]).default("false"),
    CHOWDECK_LIVE_CART: z.enum(["true", "false"]).default("false"),
    DATABASE_TYPE: z.enum(["sqlite", "postgres", "mysql"]).default("sqlite"),
    SQLITE_PATH: z.string().trim().min(1).default("./data/delvry.sqlite"),
    PUBLIC_BASE_URL: z
      .url()
      .refine((v) => new URL(v).origin === v && v.startsWith("https://"))
      .optional(),
    TELEGRAM_ALLOWED_USER_IDS: z
      .string()
      .regex(/^[1-9]\d*(,[1-9]\d*)*$/)
      .transform((v) => v.split(","))
      .optional(),
    ENCRYPTION_ACTIVE_KEY_ID: z.string().trim().min(1).optional(),
    LLM_PROVIDER: z
      .enum(["openai", "anthropic", "gemini", "openai_compat"])
      .optional(),
  })
  .superRefine((cfg, ctx) => {
    validateChowdeckConfigRules(cfg, (key) =>
      ctx.addIssue({
        code: "custom",
        path: [key],
        message: "Invalid Chowdeck configuration",
      }),
    );
  });

export type ChowdeckConfig = z.infer<typeof chowdeckEnvSchema>;

export function loadChowdeckConfig(
  env: NodeJS.ProcessEnv = process.env,
): ChowdeckConfig {
  const result = chowdeckEnvSchema.safeParse(env);
  if (!result.success)
    throw new Error(
      "Invalid Chowdeck settings: " +
        result.error.issues.map((i) => i.path[0]).join(", "),
    );
  return result.data;
}

const cartLine = z.object({
  item_id: z.number().int().positive(),
  type: z.literal("menu"),
  quantity: z.number().int().positive(),
  menu_group_id: z.null().optional(),
  pack_reference: z.string().nullish(),
  name: z.string().optional(),
  price_per_quantity: z.number().int().nonnegative().optional(),
  modifiers: z.array(z.unknown()).optional(),
});

export function normalizeCart(value: unknown) {
  if (!value || typeof value !== "object" || !("cart_items" in value))
    return value;
  const lines = z.array(cartLine).parse(value.cart_items);
  if (!lines.length) {
    if ("items" in value) throw Error("Ambiguous cart");
    return null;
  }
  const raw = z
    .object({
      id: z.union([z.number().int().positive(), z.string().min(1)]),
      vendor_id: z.number().int().positive(),
      address_id: z.number().int().positive(),
      total_price: z.number().int().nonnegative(),
      currency: z.string(),
      customer_vendor_note: z.string().nullish(),
      customer_delivery_note: z.string().nullish(),
    })
    .parse(value);
  return {
    cart_id: raw.id,
    vendor_id: raw.vendor_id,
    address_id: raw.address_id,
    currency: raw.currency,
    total: raw.total_price,
    customer_vendor_note: raw.customer_vendor_note ?? undefined,
    customer_delivery_note: raw.customer_delivery_note ?? undefined,
    items: lines.map(({ price_per_quantity, pack_reference, ...line }) => ({
      ...line,
      name: line.name?.trim().replace(/\s+/g, " "),
      pack_reference: pack_reference ?? undefined,
      price: price_per_quantity,
    })),
  };
}

const permissions: Record<CanonicalTool, string> = {
  get_saved_addresses: "addresses:read",
  search_addresses: "addresses:write",
  resolve_address: "addresses:write",
  save_address: "addresses:write",
  search_restaurants: "catalog:read",
  get_restaurant_menu: "catalog:read",
  discover_vouchers: "catalog:read",
  get_cart: "cart:write",
  create_cart: "cart:write",
  update_cart: "cart:write",
  get_payment_options: "checkout:write",
  get_voucher_balances: "checkout:write",
  claim_voucher: "checkout:write",
  prepare_checkout: "checkout:write",
  confirm_checkout: "checkout:write",
  get_checkout_status: "checkout:write",
  get_order_status: "orders:read",
  get_order_timeline: "orders:read",
};

const liveReads = [
  "get_saved_addresses",
  "search_restaurants",
  "get_restaurant_menu",
  "get_order_status",
  "get_order_timeline",
] as const;

const liveCartTools = [
  "get_cart",
  "create_cart",
  "update_cart",
  "discover_vouchers",
] as const;

const retryableReads: ReadonlySet<string> = new Set(["get_saved_addresses"]);

export const CHOWDECK_CURRENCIES = DEFAULT_CURRENCIES;
export const CHOWDECK_CAPABILITIES = FULL_CAPABILITIES;

type ChowdeckPolicyConfig = Pick<
  Config,
  "CHOWDECK_ENV" | "CHOWDECK_LIVE_CART" | "PUBLIC_BASE_URL"
>;

export const chowdeckOAuthSpec: ProviderOAuthSpec<ChowdeckPolicyConfig> = {
  id: "chowdeck",
  displayName: "Chowdeck",
  environment: (cfg) => cfg.CHOWDECK_ENV,
  origin: (cfg) =>
    cfg.CHOWDECK_ENV === "sandbox"
      ? "https://console-api.chowdeck.com"
      : "https://api.chowdeck.com",
  resource: (cfg) =>
    (cfg.CHOWDECK_ENV === "sandbox"
      ? "https://console-api.chowdeck.com"
      : "https://api.chowdeck.com") + "/mcp",
  authorizationEndpoint: (origin) => origin + "/oauth/authorize",
  tokenEndpoint: (origin) => origin + "/oauth/token",
  requestedScopes: (cfg) => {
    if (cfg.CHOWDECK_ENV === "production") {
      const scopes = ["addresses:read", "catalog:read", "orders:read"];
      if (cfg.CHOWDECK_LIVE_CART === "true") scopes.push("cart:write");
      return scopes;
    }
    return [
      "addresses:read",
      "addresses:write",
      "catalog:read",
      "cart:write",
      "checkout:write",
      "orders:read",
    ];
  },
  requireAllScopes: (cfg) => cfg.CHOWDECK_ENV === "production",
  strictGrantCheck: (cfg) => cfg.CHOWDECK_ENV === "production",
  mcpPolicy: (cfg, grantedScopes) => {
    if (cfg.CHOWDECK_ENV === "sandbox") {
      return { retryableReadTools: retryableReads };
    }
    const allowedTools = new Set<string>(liveReads);
    if (
      cfg.CHOWDECK_LIVE_CART === "true" &&
      grantedScopes.split(" ").includes("cart:write")
    ) {
      for (const tool of liveCartTools) allowedTools.add(tool);
    }
    return { allowedTools, retryableReadTools: retryableReads };
  },
  probeTool: "get_saved_addresses",
  probeScope: "addresses:read",
  paymentToolNames: ["get_payment_options", "confirm_checkout"],
  cimdPath: "/oauth/client-metadata.json",
  callbackPath: "/oauth/callback",
};

export function chowdeckLivePolicy(
  cfg?: Pick<Config, "CHOWDECK_LIVE_CART">,
): ProviderLivePolicy {
  if (cfg?.CHOWDECK_LIVE_CART === "true") {
    return {
      ...FAIL_SAFE_LIVE_POLICY,
      allowCartWrites: true,
      allowVoucherDiscovery: true,
      cartWriteScope: "cart:write",
    };
  }
  return FAIL_SAFE_LIVE_POLICY;
}

export function chowdeck(
  auth: ProviderConnection,
  cfg?: Pick<Config, "CHOWDECK_LIVE_CART">,
): DeliveryProvider {
  return {
    id: "chowdeck",
    displayName: "Chowdeck",
    capabilities: CHOWDECK_CAPABILITIES,
    supportedCurrencies: CHOWDECK_CURRENCIES,
    livePolicy: chowdeckLivePolicy(cfg),
    orderIdFormat: "auto",
    run: (id, job) =>
      auth.connection(id, (mcp, scopes, generation) =>
        job(generation, async (name, args) => {
          if (!scopes.split(" ").includes(permissions[name]))
            throw Error("Scope unavailable");
          const result = await mcp.call(name, args);
          return name === "get_cart" ? normalizeCart(result) : result;
        }),
      ),
  };
}

export const chowdeckPlugin: ProviderPlugin<ChowdeckConfig, Storage> = {
  id: "chowdeck",
  displayName: "Chowdeck",
  capabilities: CHOWDECK_CAPABILITIES,
  supportedCurrencies: CHOWDECK_CURRENCIES,
  orderIdFormat: "auto",
  authKind: "oauth_discovery",
  oauth: chowdeckOAuthSpec,
  loadConfig: loadChowdeckConfig,
  resolveEnvironment: (cfg) => cfg.CHOWDECK_ENV,
  create: chowdeck,
  async bootstrap({ db, providerConfig, request }) {
    const discovery = await discover(
      providerConfig,
      request,
      chowdeckOAuthSpec,
    );
    const auth = oauth(
      db,
      providerConfig,
      discovery,
      request,
      chowdeckOAuthSpec,
    );
    return {
      provider: chowdeck(auth, providerConfig),
      environment: providerConfig.CHOWDECK_ENV,
      auth: { ...auth, supportsOAuth: true },
      oauthRoutes: [
        {
          cimdPath: discovery.cimdPath,
          callbackPath: discovery.callbackPath,
          cimd: discovery.cimd,
          redirectUri: discovery.redirect_uri,
          callback: auth.callback,
        },
      ],
    };
  },
};
