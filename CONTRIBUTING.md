# Contributing to delvry

Start with a small reproduction and identify the affected command, database and environment. Avoid real customer data and external provider calls in tests. Keep the existing user interface separate from backend changes.

## Development and checks

Run `npm ci` and `npm run check` from the repository root. The check script runs TypeScript, ESLint, Prettier and Vitest. No .env is required. For the SQL suite, use disposable empty databases named delvry_test with optional numeric suffixes. Set TEST_DATABASE_URLS to a comma-separated list of PostgreSQL, MySQL and MariaDB connection URLs. Fixtures persist after a run. Recreate the databases before repeating it. See the [CI services](.github/workflows/ci.yml) for the isolated configuration.

Describe the trigger, changed behavior, commands run, results and untested conditions in the pull request. Label simulated results separately from live sandbox evidence. Include a migration and recovery test for a schema change. Never edit a released migration in place.

## Extend the code

- **Food provider.** Implement a `ProviderPlugin` in `src/providers/<provider>.ts` following [the shared provider contracts](src/providers/types.ts) and [the Chowdeck adapter](src/providers/chowdeck.ts):
  1. Document official client access, permitted use, region, and auth/transport model before writing code.
  2. Implement `loadConfig(env)` and `resolveEnvironment(cfg)` so the plugin owns its own environment variables and `"sandbox" | "production"` mode without depending on `CHOWDECK_*` settings.
  3. Choose `authKind`:
     - `"oauth_discovery"`: define `ProviderOAuthSpec<TConfig>` (`origin(cfg)`, `resource(cfg)`, scopes, `mcpPolicy`, probe tool, and provider-scoped `cimdPath` / `callbackPath`), wire `discover` + `oauth` in `bootstrap()`, and return `oauthRoutes`.
     - `"custom"` (non-OAuth, e.g., API key or public discovery): implement `bootstrap()` returning `auth` with `supportsOAuth: false`, optional `staticSessionGeneration`, and `oauthRoutes: []` (no `PUBLIC_BASE_URL` or OAuth HTTP routes required).
  4. Declare exact `ProviderCapabilities`, `supportedCurrencies` (add any missing ISO-4217 currency definitions to [src/core/currency.ts](src/core/currency.ts)), and a fail-safe `ProviderLivePolicy` for production (defaulting to `FAIL_SAFE_LIVE_POLICY` so all remote writes and checkout are blocked unless explicitly enabled). Keep discovery-only integrations read-only (`cart: false`, `checkout: false`, `tracking: false`, `vouchers: false`, `addressWrite: false`).
  5. Map canonical tools (`CanonicalTool`) and normalize provider-specific payloads (cart, menu, payment, order status) inside the provider adapter without leaking raw vendor quirks into [src/core/ordering.ts](src/core/ordering.ts) or Telegram handlers.
  6. Register the plugin in [src/providers/registry.ts](src/providers/registry.ts) so `DELIVERY_PROVIDER=<provider>` selects it in [src/runtime.ts](src/runtime.ts) and [src/maintenance.ts](src/maintenance.ts).
  7. Add tests mirroring [tests/providers.test.ts](tests/providers.test.ts) covering config validation, startup/fail-closed cases, auth/MCP policy enforcement, capability gating, production policy enforcement, currency formatting, string/numeric IDs, missing prices, unknown fees, and storage backup/restore/rotation isolation.

  **Simultaneous multi-provider boundary (not yet enabled in one bot process):**
  - *Already ready*: [src/storage/factory.ts](src/storage/factory.ts) (`StorageScopeOptions` with per-provider environments and `delvry-backup-v1`/`v2`), [src/auth/server.ts](src/auth/server.ts) (multiple `ProviderOAuthRoute` entries), and [src/core/tracker.ts](src/core/tracker.ts) (`ReadonlyMap<ProviderId, Orders>`).
  - *Required before enabling simultaneous providers in one process*: (a) a versioned 4-engine schema migration persisting per-user active provider selection, (b) provider-scoped Telegram UX (`/providers` switcher, provider-scoped `link:<provider>:y/n:<ref>` callbacks, and cross-provider unresolved-guard surfacing), (c) multi-provider `DELIVERY_PROVIDERS` startup/maintenance wiring in [src/runtime.ts](src/runtime.ts) and [src/maintenance.ts](src/maintenance.ts), and (d) explicit comparable basket/quote ranking per `IMPLEMENTATION_PLAN.md` §9.
  - *Remaining Chowdeck-specific config & tracking notes*: [src/config/env.ts](src/config/env.ts) still exposes `CHOWDECK_*` fields in the shared config object (validation rules for `CHOWDECK_LIVE_*` / `data/live-readonly.sqlite` apply only when `DELIVERY_PROVIDER === "chowdeck"`), [src/maintenance.ts](src/maintenance.ts) remains sandbox-only until production maintenance procedures are verified, and `db.tracking()` in [src/storage/factory.ts](src/storage/factory.ts) currently joins `oauth_tokens` (so non-OAuth plugins enabling background tracking would need a non-OAuth tracking query).
- **Chat channel.** Trace [the Telegram adapter](src/channels/telegram/adapter.ts) and [command dispatcher](src/channels/telegram/commands.ts). Extract the channel-specific identity mapping first. Bind private sender, chat, message, environment, login generation and action. Test forwarded messages, replay, expired cards and concurrent edits. Keep native approvals independent of AI.
- **Model adapter.** Follow [the model clients](src/core/ai/providers.ts). Preserve the destination disclosure, opaque references and budgets. Never expose credentials, payment data, addresses, PINs or customer voucher answers to a model.

For any change affecting checkout, exercise the crash tests before dispatch, after acceptance and before commit. Preserve guard records and never replay ambiguous writes. Report sensitive issues through the [security procedure](SECURITY.md).
