import { z } from "zod";
import type { McpPolicy } from "../mcp/client.js";

export const providerIdSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,63}$/, "Invalid provider ID");
export type ProviderId = string;

export const providerEnvironmentSchema = z.enum(["sandbox", "production"]);
export type ProviderEnvironment = z.infer<typeof providerEnvironmentSchema>;

export const entityIdSchema = z.union([
  z.number().int().positive(),
  z.string().trim().min(1).max(128),
]);
export type EntityId = z.infer<typeof entityIdSchema>;

export type Args = Record<string, unknown>;

export type CanonicalTool =
  | "get_saved_addresses"
  | "search_addresses"
  | "resolve_address"
  | "save_address"
  | "search_restaurants"
  | "get_restaurant_menu"
  | "discover_vouchers"
  | "get_cart"
  | "create_cart"
  | "update_cart"
  | "get_payment_options"
  | "get_voucher_balances"
  | "claim_voucher"
  | "prepare_checkout"
  | "confirm_checkout"
  | "get_checkout_status"
  | "get_order_status"
  | "get_order_timeline";

export type Call = (tool: CanonicalTool, args: Args) => Promise<unknown>;

export type ProviderRunner = <T>(
  id: string,
  job: (generation: string, call: Call) => Promise<T>,
) => Promise<T>;

export type ProviderCapabilities = {
  readonly addresses: boolean;
  readonly addressWrite: boolean;
  readonly search: boolean;
  readonly menu: boolean;
  readonly cart: boolean;
  readonly vouchers: boolean;
  readonly checkout: boolean;
  readonly tracking: boolean;
  readonly reorder: boolean;
};

export const FULL_CAPABILITIES: ProviderCapabilities = {
  addresses: true,
  addressWrite: true,
  search: true,
  menu: true,
  cart: true,
  vouchers: true,
  checkout: true,
  tracking: true,
  reorder: true,
};

export type ProviderLivePolicy = {
  readonly allowCartWrites: boolean;
  readonly allowAddressWrites: boolean;
  readonly allowVoucherDiscovery: boolean;
  readonly allowVoucherRedemption: boolean;
  readonly allowCheckoutPreview?: boolean;
  readonly allowCheckout: boolean;
  readonly allowBackgroundTracking: boolean;
  readonly cartWriteScope?: string;
  readonly checkoutScope?: string;
};

export const FAIL_SAFE_LIVE_POLICY: ProviderLivePolicy = {
  allowCartWrites: false,
  allowAddressWrites: false,
  allowVoucherDiscovery: false,
  allowVoucherRedemption: false,
  allowCheckoutPreview: false,
  allowCheckout: false,
  allowBackgroundTracking: false,
};

export type OrderIdFormat = "auto" | "string" | "number";

export type ProviderMeta = {
  readonly id: ProviderId;
  readonly displayName: string;
  readonly capabilities: ProviderCapabilities;
  readonly supportedCurrencies: ReadonlySet<string>;
  readonly livePolicy?: ProviderLivePolicy;
  readonly staticSessionGeneration?: string;
  readonly orderIdFormat?: OrderIdFormat;
};

export type DeliveryProvider = ProviderMeta & {
  readonly run: ProviderRunner;
};

export type ProviderOAuthConfig = {
  readonly PUBLIC_BASE_URL?: string;
};

export type ProviderOAuthSpec<
  TConfig extends ProviderOAuthConfig = ProviderOAuthConfig,
> = {
  readonly id: ProviderId;
  readonly displayName: string;
  readonly environment: (cfg: TConfig) => ProviderEnvironment;
  readonly origin: (cfg: TConfig) => string;
  readonly resource: (cfg: TConfig) => string;
  readonly authorizationEndpoint: (origin: string) => string;
  readonly tokenEndpoint: (origin: string) => string;
  readonly requestedScopes: (cfg: TConfig) => readonly string[];
  readonly requireAllScopes: (cfg: TConfig) => boolean;
  readonly strictGrantCheck: (cfg: TConfig) => boolean;
  readonly mcpPolicy: (cfg: TConfig, grantedScopes: string) => McpPolicy;
  readonly probeTool: string;
  readonly probeScope: string;
  readonly paymentToolNames: readonly string[];
  readonly cimdPath?: string;
  readonly callbackPath?: string;
};

export type ProviderConnection = {
  connection<T>(
    id: string,
    job: (
      mcp: {
        call(name: string, args: Record<string, unknown>): Promise<unknown>;
      },
      scopes: string,
      generation: string,
    ) => Promise<T>,
  ): Promise<T>;
};

export type ProviderOAuthRoute = {
  readonly cimdPath: string;
  readonly callbackPath: string;
  readonly cimd: Record<string, unknown>;
  readonly redirectUri: string;
  callback(
    query: URLSearchParams,
    deliver: (id: string, ref?: string) => Promise<string>,
  ): Promise<void>;
};

export type ProviderProbeResult = {
  readonly provider?: ProviderId;
  readonly environment?: ProviderEnvironment;
  readonly protocol: string;
  readonly count: number;
  readonly paymentSchemas: string[];
};

export type ProviderAuthSession = {
  readonly provider?: ProviderId;
  readonly displayName?: string;
  readonly environment?: ProviderEnvironment;
  readonly supportsOAuth?: boolean;
  login(id: string): Promise<string>;
  logout(id: string, erase?: boolean): Promise<void>;
  probe(id: string): Promise<ProviderProbeResult>;
  isLinked?(id: string): Promise<boolean>;
  callback?(
    query: URLSearchParams,
    deliver: (id: string, ref?: string) => Promise<string>,
  ): Promise<void>;
  confirm?(
    id: string,
    attemptId: string,
    messageId: string,
    yes: boolean,
  ): Promise<void>;
};

export type ProviderBootstrapContext<TConfig = unknown, TStorage = unknown> = {
  readonly db: TStorage;
  readonly providerConfig: TConfig;
  readonly request: typeof fetch;
};

export type ProviderRuntimeBundle = {
  readonly provider: DeliveryProvider;
  readonly environment: ProviderEnvironment;
  readonly auth: ProviderAuthSession;
  readonly oauthRoutes: readonly ProviderOAuthRoute[];
};

export type ProviderPlugin<
  TConfig = unknown,
  TStorage = unknown,
> = ProviderMeta & {
  readonly authKind: "oauth_discovery" | "custom";
  readonly oauth?: TConfig extends ProviderOAuthConfig
    ? ProviderOAuthSpec<TConfig>
    : never;
  loadConfig(env: NodeJS.ProcessEnv): TConfig;
  resolveEnvironment(cfg: TConfig): ProviderEnvironment;
  bootstrap(
    ctx: ProviderBootstrapContext<TConfig, TStorage>,
  ): Promise<ProviderRuntimeBundle>;
  create?(auth: ProviderConnection, cfg?: TConfig): DeliveryProvider;
};

export type AnyProviderPlugin<TStorage = unknown> = {
  readonly id: ProviderId;
  readonly displayName: string;
  readonly capabilities: ProviderCapabilities;
  readonly supportedCurrencies: ReadonlySet<string>;
  readonly livePolicy?: ProviderLivePolicy;
  readonly staticSessionGeneration?: string;
  readonly authKind: "oauth_discovery" | "custom";
  readonly oauth?: ProviderOAuthSpec<never>;
  loadConfig(env: NodeJS.ProcessEnv): unknown;
  resolveEnvironment(cfg: unknown): ProviderEnvironment;
  bootstrap(
    ctx: ProviderBootstrapContext<unknown, TStorage>,
  ): Promise<ProviderRuntimeBundle>;
};
