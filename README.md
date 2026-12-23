<div align="center">

<img src="docs/images/banner.jpg" alt="delvry — Chowdeck Food Ordering in Telegram" width="100%" />

# 🍽️ delvry

**Order from Chowdeck directly in private Telegram chats — zero-AI button cockpit, in-place menu navigation, single-use checkout approvals, live order tracking, and optional BYO-key AI.**

[![CI Pipeline](https://github.com/stellawills/delvry/actions/workflows/ci.yml/badge.svg)](https://github.com/stellawills/delvry/actions/workflows/ci.yml)
[![Node 22+](https://img.shields.io/badge/node-22.14%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![grammY](https://img.shields.io/badge/grammY-1.x-2CA5E0?logo=telegram&logoColor=white)](https://grammy.dev/)
[![Docker Ready](https://img.shields.io/badge/docker-compose-2496ED?logo=docker&logoColor=white)](docker/Dockerfile)
[![License: MIT](https://img.shields.io/badge/license-MIT-22C55E.svg)](LICENSE)

[Preview](#-interface-preview) •
[Features](#-features) •
[Databases](#-supported-databases) •
[Architecture](#-architecture) •
[Quick Start](#-quick-start) •
[Configuration](#-configuration) •
[Commands](#-bot-commands) •
[Security](#-security--privacy-model) •
[Backup & Recovery](#-offline-backup-restore--key-rotation) •
[Contributing](#-contributing)

</div>

> [!IMPORTANT]
> **Fail-closed production modes.** `CHOWDECK_ENV=production` requires encryption and **exactly one** explicit live mode: single-user controlled testing (`CHOWDECK_LIVE_READ_ONLY`, `CHOWDECK_LIVE_CART`, or `CHOWDECK_LIVE_CHECKOUT_PREVIEW`), or multi-user / public production (`CHOWDECK_LIVE_FULL=true`). See [Configuration](#-configuration) and [`.env.example`](.env.example).

---

## 📱 Interface Preview

<div align="center">
  <img src="docs/images/preview-core.png" alt="Zero-Slash Home Dashboard, Restaurant Menu with Modifiers, and In-Place Live Cart" width="100%" />
  <br />
  <sub><em>Zero-slash Home Dashboard • Restaurant Menu with categories &amp; modifier choices • In-place editable Live Cart (➖ / ➕ / 🗑️)</em></sub>
  <br /><br />
  <img src="docs/images/preview-ops.png" alt="Checkout Approval Gate, Auto-Updating Live Tracker with Private PIN, and 1-Tap AI Privacy Consent" width="100%" />
  <br />
  <sub><em>Single-use Checkout Approval Gate • Auto-updating Live Tracker with Private PIN • 1-Tap AI Privacy Consent (demo data)</em></sub>
</div>

---

## ✨ Features

| Category | Capabilities |
| :--- | :--- |
| **🏠 Zero-Slash Button Cockpit** | Opens a visual Home dashboard right after login. Browse addresses, restaurants, menus, cart, vouchers, checkout, tracking, reorder, and AI settings via inline buttons — no memorizing slash commands. |
| **🔄 Smooth In-Place Editing** | Navigation and cart edits (`➖` / `➕` / `🗑️`) update the **same Telegram message** cleanly instead of spamming chat, while approval cards, reply prompts, and live tracking remain on dedicated protected messages. |
| **🔐 Chowdeck OAuth & MCP** | Standards-based OAuth 2.1 with PKCE `S256`, Client ID Metadata Document (`/oauth/client-metadata.json`), private chat link confirmation, serialized token rotation, and single-dispatch Streamable HTTP MCP transport. |
| **🧾 Hard Checkout Approval Gate** | `prepare_checkout` generates a single-use, 5-minute TTL review card bound to `checkout_id`, quote fingerprint, cart revision, chat, sender, and message ID. Only the owner's tap on `✅ Confirm & Pay` executes `confirm_checkout` — **never retried automatically**. |
| **🛡️ Duplicate-Charge Recovery Guard** | Interrupted or timed-out checkouts persist an active guard across restarts, `/logout`, and `/delete_data`, blocking new checkouts until reconciled via verified order ID or explicit owner attestation. |
| **🛵 Auto-Updating Live Tracker** | Background poller edits one passive tracking message in place (`●━━●━━●━━○`) as `get_checkout_status`, `get_order_status`, and `get_order_timeline` advance, keeping the delivery PIN private and never persisted. |
| **💱 Multi-Currency Minor Units** | Strict currency-aware formatting for `NGN` (÷100), `GHS` (÷100), and `XAF` / `XOF` (÷1), rejecting missing or unsupported currencies before payment. |
| **✨ Optional BYO-Key AI Mode** | Works 100% without an LLM key. When configured (`OpenAI`, `Anthropic`, `Gemini`, or `OpenAI-compatible` / Ollama), requires explicit 1-tap privacy consent, filters catalog labels with opaque refs, enforces per-user rate/step/token budgets, and **never** lets the model approve checkout or address writes. |
| **🗄️ 4 SQL Engines & Offline Ops** | First-class parity across **SQLite**, **PostgreSQL 16**, **MariaDB 11**, and **MySQL 8.4** with exclusive single-instance locking, AES-256-GCM versioned key rotation, and encrypted offline backup/restore archives. |

---

## 🗄️ Supported Databases

All four database engines pass the shared migration, DML rollback, concurrency, crash-recovery, and backup/restore suite:

| Capability | 🪶 SQLite *(Default)* | 🐘 PostgreSQL 16 | 🦭 MariaDB 11 | 🐬 MySQL 8.4 |
| :--- | :---: | :---: | :---: | :---: |
| Zero-config local & Docker stack | ✅ | ✅ Compose override | ✅ Compose override | ✅ Compose override |
| Exclusive instance lock & watchdog | ✅ Local OS lock | ✅ Advisory lock | ✅ Named `GET_LOCK` | ✅ Named `GET_LOCK` |
| Versioned migrations & parity tests | ✅ | ✅ | ✅ | ✅ |
| AES-256-GCM encrypted fields & key rotation | ✅ | ✅ | ✅ | ✅ |
| Encrypted offline backup & cross-engine restore | ✅ | ✅ | ✅ | ✅ |

---

## 🏗 Architecture

```mermaid
flowchart LR
    TG["Telegram Private Chat"] -->|Long Polling| MW["Adapter Middleware\nPrivate-only · Allowlist\nRate Limit · Update Dedup"]
    MW --> UI["Commands & Renderer\nIn-Place Editing · Home Menu"]
    MW --> AI["Optional AI Planner\nFiltered Catalog · Budgets\n(No Write Tools)"]
    AI --> CORE["Ordering Service\nRevision Check · Single-Use Gate"]
    UI --> CORE
    CORE --> GUARD["Approval & Guard Store\nAtomic Claim · Zero Write Retry"]
    TRACK["Background Tracker\nRead-Only Poller · Live Edits"] --> CORE
    CORE --> CD["Chowdeck Adapter\nScope & Tool Allowlist"]
    CD --> MCP["Versioned MCP Client\nStreamable HTTP · JSON/SSE"]
    MCP --> OAUTH["OAuth Manager\nPKCE S256 · CIMD · Serialized Refresh"]
    OAUTH --> DB[("SQL Storage\nSQLite · Postgres · MariaDB · MySQL\nAES-256-GCM Keyring")]
    GUARD --> DB
    TRACK --> DB
```

---

## 🚀 Quick Start

### Prerequisites

- A Telegram bot token from [@BotFather](https://t.me/BotFather)
- A Chowdeck sandbox customer account (see the [Chowdeck MCP guide](https://chowdeck-api.readme.io/docs/mcp-getting-started))
- A public HTTPS origin proxying `/oauth/client-metadata.json` (served directly without redirects) and `/oauth/callback` to `127.0.0.1:3000` with query logging disabled

Generate a 32-byte base64 encryption key locally and keep a separate backup copy:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```

### Option 1: Docker Compose (Recommended)

SQLite is the default. Port `3000` binds to host loopback (`127.0.0.1:3000`) only.

```bash
git clone https://github.com/stellawills/delvry.git
cd delvry
cp .env.example .env
# Edit .env: set TELEGRAM_BOT_TOKEN, TELEGRAM_ALLOWED_USER_IDS, PUBLIC_BASE_URL,
# ENCRYPTION_ACTIVE_KEY_ID=k1, and ENCRYPTION_KEYS_JSON='{"k1":"<BASE64_KEY>"}'
```

```powershell
# Default SQLite stack
$stack = @('--env-file', '.env', '-f', 'docker/docker-compose.yml')

# Optional: append ONE SQL engine override BEFORE first boot (set DB_PASSWORD in .env, leave DATABASE_URL unset)
# $stack += @('-f', 'docker/docker-compose.postgres.yml')
# $stack += @('-f', 'docker/docker-compose.mariadb.yml')
# $stack += @('-f', 'docker/docker-compose.mysql.yml')

docker compose @stack up -d --build --wait
docker compose @stack ps
```

Verify the local health endpoint and public CIMD metadata:

```bash
curl http://127.0.0.1:3000/healthz
curl https://your-bot-domain.example/oauth/client-metadata.json
```

### Option 2: Local Node.js (22.14+)

```bash
git clone https://github.com/stellawills/delvry.git
cd delvry
npm ci
npm run check
cp .env.example .env
# Edit .env with your sandbox settings and encryption key
npm start
```

Open a private chat with your bot in Telegram, send `/login`, complete Chowdeck consent, tap **✅ Confirm Link**, and the visual **🍽️ Home Menu** opens automatically.

---

## ⚙️ Configuration

All settings are validated at startup via [`src/config/env.ts`](src/config/env.ts) (see [`.env.example`](.env.example)):

| Variable | Required | Default | Description |
| :--- | :---: | :--- | :--- |
| `DELIVERY_PROVIDER` | No | `chowdeck` | Active delivery provider plugin ID from the provider registry |
| `CHOWDECK_ENV` | No | `sandbox` | Chowdeck environment: `sandbox` or `production` (production requires encryption + exactly one `CHOWDECK_LIVE_*` mode) |
| `CHOWDECK_LIVE_READ_ONLY` | Live | `false` | Single-user live read-only testing (`data/live-readonly.sqlite`, 1 Telegram ID, no LLM) |
| `CHOWDECK_LIVE_CART` | Live | `false` | Single-user live browsing + cart testing (checkout/payments/address writes blocked) |
| `CHOWDECK_LIVE_CHECKOUT_PREVIEW` | Live | `false` | Single-user live payment options & quote preview (`confirm_checkout` hard-blocked at MCP, core, and UI) |
| `CHOWDECK_LIVE_FULL` | Live | `false` | Multi-user / public production mode (optional allowlist, Postgres/MySQL or dedicated SQLite, optional LLM, full checkout & tracking) |
| `DATABASE_TYPE` | No | `sqlite` | Storage engine: `sqlite`, `postgres`, or `mysql` (MariaDB / MySQL) |
| `SQLITE_PATH` | SQLite | `./data/delvry.sqlite` | Local filesystem path for SQLite database and OS lock |
| `DATABASE_URL` | SQL | — | Connection URL (`postgres://...` or `mysql://...`; leave unset for managed Compose overrides) |
| `DB_PASSWORD` | Compose SQL | — | Long random hex password for managed Postgres/MariaDB/MySQL Compose services |
| `PUBLIC_BASE_URL` | **Yes** | — | Public HTTPS origin without trailing slash (used strictly for CIMD `client_id` & `redirect_uri`) |
| `TELEGRAM_BOT_TOKEN` | **Yes** | — | Telegram Bot API token from `@BotFather` |
| `TELEGRAM_ALLOWED_USER_IDS` | No | *(all private users)* | Comma-separated numeric Telegram user IDs permitted to interact with the bot |
| `ENCRYPTION_ACTIVE_KEY_ID` | **Yes** | — | Active key ID from `ENCRYPTION_KEYS_JSON` used for new AES-256-GCM writes |
| `ENCRYPTION_KEYS_JSON` | **Yes** | — | JSON object mapping key IDs to 32-byte base64 keys (supports multiple keys for rotation) |
| `LLM_PROVIDER` | No | *(disabled)* | Optional AI provider: `openai`, `anthropic`, `gemini`, or `openai_compat` |
| `LLM_MODEL` | With AI | — | Tool-capable model ID (e.g. `gemini-2.5-flash`, `gpt-4o-mini`, `claude-3-5-haiku-latest`) |
| `LLM_API_KEY` | With AI | — | Dedicated API key for the configured LLM provider |
| `LLM_BASE_URL` | `openai_compat` | — | Base URL including API version path (e.g. `http://127.0.0.1:11434/v1`; HTTPS required remotely) |
| `LLM_REQUESTS_PER_MINUTE` | No | `10` | Per-user AI request rate cap |
| `LLM_MAX_STEPS` | No | `3` | Maximum AI selection steps per message |
| `LLM_TOKENS_PER_MINUTE` | No | `16000` | Conservative local per-user token budget per minute |

---

## 🤖 Bot Commands

After signing in, every action is available from the **🍽️ Home Menu** inline buttons — slash commands remain available as direct shortcuts:

| Command | Description |
| :--- | :--- |
| `/start`, `/login` | Start private Chowdeck OAuth login and confirm account link |
| `/home`, `/menu` | Open the main button dashboard (no slash typing needed afterward) |
| `/address` | Pick a saved delivery address or search, resolve, and confirm saving a new one |
| `/search <query>` | Search restaurants with paginated results, category tabs, and modifier choices |
| `/cart` | Adjust item quantities (`➖` / `➕` / `🗑️`), add kitchen/rider notes, and jump to checkout |
| `/vouchers` | Discover, claim (with private security-question prompt), and apply voucher codes |
| `/checkout` | Choose wallet, saved card, or split payment, set rider tip, and review the exact quote |
| `/track` | View active orders, open auto-updating live tracking, or resolve an uncertain checkout |
| `/reorder` | 1-tap rebuild a past order with fresh menu validation and fresh payment selection |
| `/ai`, `/ai on`, `/ai off` | Review AI destination privacy disclosure and enable/disable natural-language ordering |
| `/status` | Verify live MCP protocol revision, discovered tools, and read access |
| `/logout` | Disconnect account, clear tokens/sessions, and invalidate pending buttons (preserves active guards) |
| `/delete_data` | Erase local credentials, sessions, and order history (retains minimal active guard until resolved) |

---

## 🔒 Security & Privacy Model

- **Authenticated Encryption at Rest**: Every token, PKCE verifier, staged OAuth link, approval snapshot, session state, and recovery record is encrypted before touching the SQL driver using **AES-256-GCM** (`key_id:iv:tag:ciphertext`) with unique 12-byte IVs, 16-byte tags, and Associated Data binding key ID, owner, provider, environment, table, record, and field.
- **Strict Private-Chat & Callback Verification**: Group messages, forwarded messages, and non-owner callbacks are dropped in middleware. Buttons carry only 128-bit opaque random references bound to sender, chat, message ID, login generation, cart revision, and expiry.
- **Zero Automatic Write Retries**: `confirm_checkout` and `save_address` are dispatched at most once on a single-dispatch HTTP transport. Any timeout or crash transitions the attempt to `uncertain` with a durable `checkout_guards` lock so duplicate charges cannot occur.
- **Private PINs & Redacted Logging**: Delivery PINs and voucher security answers are never persisted or logged. Structured logging uses a strict event allowlist (`startup`, `shutdown`, `config_invalid`, `provider_error`) and all bot messages use `protect_content: true`.
- **Safe AI Boundary**: `confirm_checkout`, `save_address`, and `claim_voucher` are excluded from AI. The model receives only filtered catalog labels and opaque references; final writes always require the owner's Telegram button tap.

See [SECURITY.md](SECURITY.md) for responsible disclosure.

---

## 💾 Offline Backup, Restore & Key Rotation

Stop the bot container first to release its exclusive storage lock while leaving the database running:

```powershell
# Verify & create an encrypted offline backup archive (append --allow-production in production)
docker compose @stack stop bot
docker compose @stack run --rm bot node dist/maintenance.js verify
docker compose @stack run --rm bot node dist/maintenance.js backup /backups/before.delvry-backup
docker compose @stack cp bot:/backups/before.delvry-backup ./before.delvry-backup
docker compose @stack up -d --wait
```

```powershell
# Restore into a fresh empty database (configure archive key + target active key together)
docker compose @stack run --rm -v "${PWD}/before.delvry-backup:/input.archive:ro" bot node dist/maintenance.js restore /input.archive
docker compose @stack run --rm bot node dist/maintenance.js verify
docker compose @stack up -d --wait
```

To **rotate encryption keys**, back up first, stop the bot, add the new key ID to `ENCRYPTION_KEYS_JSON`, switch `ENCRYPTION_ACTIVE_KEY_ID`, run `docker compose @stack run --rm bot node dist/maintenance.js rotate`, and verify with only the new key before restarting. Keep previous keys stored separately from archives.

---

## 📁 Project Structure

```text
delvry/
├── src/
│   ├── auth/                # OAuth discovery, CIMD, PKCE S256, serialized token rotation & Fastify server
│   ├── channels/telegram/   # grammY adapter, in-place command dispatcher, UI renderer & live tracker edits
│   ├── config/              # Zod-validated environment configuration
│   ├── core/                # Ordering orchestration, approval gate, recovery, currency, poller & optional AI
│   ├── mcp/                 # Versioned Streamable HTTP MCP client (JSON + SSE, zero write retries)
│   ├── providers/           # Chowdeck MCP tool & scope adapter
│   ├── security/            # AES-256-GCM versioned keyring & allowlisted Pino logger
│   ├── storage/             # SQLite, PostgreSQL, MariaDB & MySQL adapters, migrations & owner-scoped repos
│   ├── index.ts             # Single-process entrypoint (lock, HTTP, Telegram polling, tracker, sweepers)
│   └── maintenance.ts       # Offline verify, encrypted backup, cross-engine restore & key rotation CLI
├── docker/                  # Multi-stage Node 22 Dockerfile + SQLite/Postgres/MariaDB/MySQL Compose profiles
├── docs/images/             # GitHub hero banner and rendered UI preview triptychs
├── tests/                   # TypeScript Vitest unit, integration, crash-recovery & grammY UI suites
├── .github/workflows/ci.yml # CI matrix: typecheck, lint, formatting & 4-engine database parity
├── CONTRIBUTING.md
├── SECURITY.md
└── LICENSE                  # MIT
```

---

## 🛠 Development & Testing

```bash
# Run typecheck, ESLint (0 warnings), Prettier check, and Vitest suite (SQLite)
npm run check
```

To run the full **4-engine parity suite** (SQLite + PostgreSQL 16 + MariaDB 11 + MySQL 8.4), set `TEST_DATABASE_URLS` to comma-separated disposable `delvry_test` URLs (see [.github/workflows/ci.yml](.github/workflows/ci.yml) and [CONTRIBUTING.md](CONTRIBUTING.md)).

---

## 🤝 Contributing

Contributions are welcome — whether adding a new `ChannelAdapter` / food provider adapter, refining the Telegram UI, or expanding test coverage:

1. Read [CONTRIBUTING.md](CONTRIBUTING.md) for the test matrix and adapter guidelines
2. Create a feature branch (`git checkout -b feat/my-feature`)
3. Make sure `npm run check` passes cleanly with zero warnings
4. Open a Pull Request

---

## 📄 License

Distributed under the **MIT License**. See [LICENSE](LICENSE) for details.
