# Contributing to delvry

Start with a small reproduction and identify the affected command, database and environment. Avoid real customer data and external provider calls in tests. Keep the existing user interface separate from backend changes.

## Development and checks

Run `npm ci` and `npm run check` from the repository root. The check script runs TypeScript, ESLint, Prettier and Vitest. No .env is required. For the SQL suite, use disposable empty databases named delvry_test with optional numeric suffixes. Set TEST_DATABASE_URLS to a comma-separated list of PostgreSQL, MySQL and MariaDB connection URLs. Fixtures persist after a run. Recreate the databases before repeating it. See the [CI services](.github/workflows/ci.yml) for the isolated configuration.

Describe the trigger, changed behavior, commands run, results and untested conditions in the pull request. Label simulated results separately from live sandbox evidence. Include a migration and recovery test for a schema change. Never edit a released migration in place.

## Extend the code

- **Food provider.** Start with [the Chowdeck adapter](src/providers/chowdeck.ts) and [ordering service](src/core/ordering.ts). Document official client access, permitted use and region. Map only supported tools and scopes. The current core has Chowdeck-specific types and storage keys. Generalize those before enabling another provider. Keep discovery-only integrations read-only and test missing prices, unknown fees and incomplete results.
- **Chat channel.** Trace [the Telegram adapter](src/channels/telegram/adapter.ts) and [command dispatcher](src/channels/telegram/commands.ts). Extract the channel-specific identity mapping first. Bind private sender, chat, message, environment, login generation and action. Test forwarded messages, replay, expired cards and concurrent edits. Keep native approvals independent of AI.
- **Model adapter.** Follow [the model clients](src/core/ai/providers.ts). Preserve the destination disclosure, opaque references and budgets. Never expose credentials, payment data, addresses, PINs or customer voucher answers to a model.

For any change affecting checkout, exercise the crash tests before dispatch, after acceptance and before commit. Preserve guard records and never replay ambiguous writes. Report sensitive issues through the [security procedure](SECURITY.md).
