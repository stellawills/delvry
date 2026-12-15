# delvry

A self-hosted Telegram bot for exploring Chowdeck menus, assembling a cart and reviewing an order in a private chat. Commands work without an AI key. Optional AI can help select a restaurant and one menu item.

**Sandbox only.** Version 0.1.0 targets Chowdeck and Telegram. The application rejects production startup. Authenticated phone login, real provider payloads and the full sandbox order lifecycle still need verification.

## Start locally

Use Node.js 22.14 or later with npm, a Telegram bot token, a Chowdeck sandbox customer and a public HTTPS origin pointing to this machine. If the native SQLite module cannot install, use the [Docker setup](#docker). You can run the automated tests without any credentials.

1. From the project root run `npm ci` and `npm run check`.
2. Copy [.env.example](.env.example) to `.env`. Keep `CHOWDECK_ENV=sandbox` and the default SQLite settings. Set `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_USER_IDS` (comma-separated numeric IDs) and `PUBLIC_BASE_URL` (HTTPS origin without a trailing slash). An omitted allowlist accepts any private Telegram user.
3. Generate a key locally with the command below. Store the output securely. Set `ENCRYPTION_ACTIVE_KEY_ID=k1` and replace the placeholder in `ENCRYPTION_KEYS_JSON='{"k1":"BASE64_KEY"}'`. Keep a separate copy of the key. Reuse it across restarts.
4. Proxy `/oauth/client-metadata.json` and `/oauth/callback` to `127.0.0.1:3000`. Disable query logging. Serve metadata directly without redirects. Start one instance with `npm start`. Check local `/healthz` and verify the public metadata URL from a different network.
5. Open a private chat with the bot. Send `/login`, complete Chowdeck consent and confirm the link in the same chat. Use `/status` to check authenticated read access. Follow the [Chowdeck sandbox guide](https://chowdeck-api.readme.io/docs/mcp-getting-started) for simulation. The dashboard test key is for the simulation console only.

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```

## Try an order

| Action | Command |
| --- | --- |
| Link or inspect a connection | `/start`, `/login`, `/status` |
| Select a delivery address | `/address` |
| Find restaurants and browse menus | `/search jollof rice` |
| Change quantities, notes or vouchers | `/cart`, `/vouchers` |
| Review the quote and payment option | `/checkout` |
| Check payment, fulfillment or an uncertain checkout | `/track` |
| Rebuild a previous cart for review | `/reorder` |
| Review AI settings or change consent | `/ai`, `/ai on`, `/ai off` |
| Disconnect or request local data removal | `/logout`, `/delete_data` |

Review the address and final total before confirming. A quote expires within five minutes. An order can exist while payment is pending. If confirmation times out, check Chowdeck history or support before ordering again. The bot preserves the unresolved attempt across restarts, logout and deletion. Missing evidence can prevent automatic reconciliation.

## Docker

Use Docker Compose v2 from the project root. Configure the same `.env` as above. The image includes Node.js and SQLite, so you can skip the local npm install. Run one bot per token. The service publishes port 3000 on host loopback only.

```powershell
$stack = @('--env-file', '.env', '-f', 'docker/docker-compose.yml')
docker compose @stack up -d --build --wait
docker compose @stack ps
```

SQLite uses a named volume on local disk. For a managed SQL service, set `DB_PASSWORD` to a long random hex value, leave `DATABASE_URL` unset and append one override to `$stack` **before** starting. For example, use `$stack += @('-f', 'docker/docker-compose.postgres.yml')`. MySQL and MariaDB use `docker/docker-compose.mysql.yml` and `docker/docker-compose.mariadb.yml`. Changing profiles does not migrate data.

## Backup and recovery

Keep the same Compose arguments for maintenance. Stop the bot to release its storage lock. Leave the database running and choose a new archive filename each time.

```powershell
docker compose @stack stop bot
docker compose @stack run --rm bot node dist/maintenance.js verify
docker compose @stack run --rm bot node dist/maintenance.js backup /backups/before.delvry-backup
docker compose @stack cp bot:/backups/before.delvry-backup ./before.delvry-backup
docker compose @stack up -d --wait
```

Store the encrypted archive off-host, separately from its keys. It contains user mappings, orders and checkout recovery records. Login credentials, pending approvals and chat sessions are excluded. The database itself contains identifiers and order metadata.

To restore, configure a **fresh empty database** with the original archive key and the target active key. Stop the target bot. Run the following from the directory containing the archive.

```powershell
docker compose @stack run --rm -v "${PWD}/before.delvry-backup:/input.archive:ro" bot node dist/maintenance.js restore /input.archive
docker compose @stack run --rm bot node dist/maintenance.js verify
docker compose @stack up -d --wait
```

Sign in again after restoring. Earlier orders cannot automatically resume tracking under a new login. Check Chowdeck for any activity after the backup cutoff before ordering again.

To rotate keys, back up first and stop the bot. Add a new key to the keyring, change the active ID and run `docker compose @stack run --rm bot node dist/maintenance.js rotate`. Verify with only the new key configured before restarting. Retain the old key separately for older archives.

## Optional AI

Leave the LLM settings unset for command-only ordering. Otherwise set `LLM_PROVIDER` to `openai`, `anthropic`, `gemini` or `openai_compat`, plus `LLM_MODEL` and `LLM_API_KEY`. Only compatible endpoints use `LLM_BASE_URL`, including the API version path. Use HTTPS for remote services.

Select an address, run `/ai` to review the destination and use `/ai on` within five minutes. Try “find rice” or “order 2 jollof rice”. Chowdeck receives the food query. The model receives filtered catalog labels, temporary references, available prices and matching keywords. Use cart controls for modifiers and `/checkout` to review payment. Only the private approval button can confirm an order.

The defaults allow ten model calls per user per minute, three steps per message and a local budget of 16,000 units per minute. The budget estimates request bytes plus a response allowance. It does not measure provider billing. Use `/ai off` to withdraw consent.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) for the test matrix and integration guidelines. See [SECURITY.md](SECURITY.md) for private reporting and [LICENSE](LICENSE) for the MIT terms.
