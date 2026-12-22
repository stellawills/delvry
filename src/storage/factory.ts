import { connect } from "./adapters.js";
import { keyring } from "../security/crypto.js";
import { migrate, columns, tables, primary, type Table } from "./migrations.js";
import type { Config, Query, Owner, Row } from "./types.js";
import {
  providerEnvironmentSchema,
  providerIdSchema,
  type ProviderEnvironment,
  type ProviderId,
} from "../providers/types.js";

const providerTables = tables.filter((t) => t !== "channel_users");
const backupTables = [
  "checkout_attempts",
  "orders",
  "checkout_guards",
] as const;

export type StorageScopeOptions =
  | ProviderEnvironment
  | {
      readonly defaultEnvironment?: ProviderEnvironment;
      readonly providerEnvironments?: Readonly<
        Record<ProviderId, ProviderEnvironment>
      >;
    };

function resolveStorageEnvironments(
  config: Config,
  scopeOptions?: StorageScopeOptions,
) {
  const defaultEnvironment = providerEnvironmentSchema.parse(
    typeof scopeOptions === "string"
      ? scopeOptions
      : (scopeOptions?.defaultEnvironment ?? config.CHOWDECK_ENV),
  );
  const overrides = new Map<ProviderId, ProviderEnvironment>();
  if (scopeOptions && typeof scopeOptions === "object") {
    for (const [rawProvider, rawEnv] of Object.entries(
      scopeOptions.providerEnvironments ?? {},
    )) {
      const provider = providerIdSchema.parse(rawProvider);
      const env = providerEnvironmentSchema.parse(rawEnv);
      if (env !== defaultEnvironment) overrides.set(provider, env);
    }
  }
  const hasMixedEnvironments = overrides.size > 0;
  const expectedEnvironment = (provider: ProviderId): ProviderEnvironment =>
    overrides.get(providerIdSchema.parse(provider)) ?? defaultEnvironment;

  const allowedEnvironments = new Set<ProviderEnvironment>([
    defaultEnvironment,
    ...overrides.values(),
  ]);
  const legacyArchiveContexts = [...allowedEnvironments]
    .sort()
    .map((env) => ["delvry-backup-v1", env] as const);
  const archiveContext = hasMixedEnvironments
    ? [
        "delvry-backup-v2",
        defaultEnvironment,
        ...[...overrides.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([p, e]) => `${p}=${e}`),
      ]
    : ["delvry-backup-v1", defaultEnvironment];

  function scopeFilter(provider?: ProviderId, alias = "") {
    const prefix = alias ? alias + "." : "";
    if (provider !== undefined) {
      const parsed = providerIdSchema.parse(provider);
      return {
        sql: `${prefix}provider=? AND ${prefix}environment=?`,
        args: [parsed, expectedEnvironment(parsed)] as Row[string][],
      };
    }
    if (!hasMixedEnvironments) {
      return {
        sql: `${prefix}environment=?`,
        args: [defaultEnvironment] as Row[string][],
      };
    }
    const entries = [...overrides.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    );
    const clauses = entries.map(
      () => `(${prefix}provider=? AND ${prefix}environment=?)`,
    );
    const args: Row[string][] = [];
    for (const [p, e] of entries) args.push(p, e);
    const placeholders = entries.map(() => "?").join(",");
    clauses.push(
      `(${prefix}provider NOT IN (${placeholders}) AND ${prefix}environment=?)`,
    );
    for (const [p] of entries) args.push(p);
    args.push(defaultEnvironment);
    return { sql: `(${clauses.join(" OR ")})`, args };
  }

  return {
    hasMixedEnvironments,
    expectedEnvironment,
    archiveContext,
    legacyArchiveContexts,
    scopeFilter,
  };
}

export async function openStorage(
  config: Config,
  onLoss = () => {
    process.exitCode = 1;
  },
  scopeOptions?: StorageScopeOptions,
) {
  const {
    hasMixedEnvironments,
    expectedEnvironment,
    archiveContext,
    legacyArchiveContexts,
    scopeFilter,
  } = resolveStorageEnvironments(config, scopeOptions);
  const ring = keyring(config);
  let stopped = false;
  let timer: NodeJS.Timeout | undefined = undefined;
  function lost() {
    if (!stopped) {
      stopped = true;
      clearInterval(timer);
      onLoss();
    }
  }
  const db = await connect(config, lost);
  async function verify() {
    if (stopped) throw Error("Storage unavailable");
    let timeout: NodeJS.Timeout | undefined;
    try {
      if (
        !(await Promise.race([
          db.check(),
          new Promise<boolean>((r) => {
            timeout = setTimeout(() => r(false), 2000);
          }),
        ]))
      )
        throw Error();
    } catch {
      lost();
      db.disconnect();
      throw Error("Storage lock lost");
    } finally {
      clearTimeout(timeout);
    }
  }
  timer = setInterval(() => {
    void verify().catch(() => {});
  }, 5000).unref();
  const q: Query = async (sql, args) => {
    await verify();
    return db.query(sql, args);
  };
  let tail = Promise.resolve();
  function queue<T>(job: () => Promise<T>) {
    const result = tail.then(job);
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  async function atomic<T>(job: () => Promise<T>) {
    await q("BEGIN");
    try {
      const result = await job();
      await q("COMMIT");
      return result;
    } catch (e) {
      // PostgreSQL rejects even lock probes until an aborted transaction rolls back.
      try {
        await db.query("ROLLBACK");
      } catch {
        lost();
        db.disconnect();
      }
      throw e;
    }
  }
  async function close() {
    stopped = true;
    clearInterval(timer);
    await db.close();
  }
  try {
    const install = () => migrate(q, config.DATABASE_TYPE);
    if (config.DATABASE_TYPE === "mysql") await install();
    else await atomic(install);
  } catch (e) {
    await close();
    throw e;
  }
  function repository(scope: Owner, active: () => boolean) {
    function check(t: Table, row: Row) {
      if (
        !active() ||
        !tables.includes(t) ||
        Object.keys(row).some((k) => !columns(t).includes(k))
      )
        throw Error("Invalid repository operation");
    }
    function scoped(t: Table, row: Row): Row {
      check(t, row);
      return t === "channel_users"
        ? { ...row, id: scope.user_id }
        : { ...row, ...scope };
    }
    function where(t: Table, row: Row) {
      const fields = scoped(t, row);
      return {
        sql: Object.keys(fields)
          .map((k) => k + "=?")
          .join(" AND "),
        args: Object.values(fields),
      };
    }
    function transform(t: Table, row: Row, seal: boolean) {
      const copy = { ...row };
      for (const field of columns(t).filter((k) => k.endsWith("_enc"))) {
        const value = row[field];
        if (value == null) continue;
        const id = primary(t).includes(",") ? scope.user_id : row[primary(t)];
        if (typeof id !== "string" || typeof value !== "string")
          throw Error("Invalid protected field");
        const context = [
          scope.user_id,
          scope.provider,
          scope.environment,
          t,
          id,
          field,
        ];
        copy[field] = seal
          ? ring.seal(value, context)
          : ring.open(value, context);
      }
      return copy;
    }
    async function list(t: Table, filter: Row = {}) {
      const w = where(t, filter);
      return (
        await q("SELECT * FROM " + t + " WHERE " + w.sql, w.args)
      ).rows.map((row) => transform(t, row, false));
    }
    async function insert(t: Table, row: Row) {
      const fields = transform(t, scoped(t, row), true);
      await q(
        "INSERT INTO " +
          t +
          " (" +
          Object.keys(fields).join(",") +
          ") VALUES (" +
          Object.keys(fields)
            .map(() => "?")
            .join(",") +
          ")",
        Object.values(fields),
      );
    }
    async function update(t: Table, filter: Row, patch: Row) {
      check(t, patch);
      if (
        primary(t)
          .split(",")
          .some((k) => k in patch) ||
        "approval_id" in patch
      )
        throw Error("Immutable key");
      const w = where(t, filter);
      const fields = transform(t, { ...filter, ...patch }, true);
      const keys = Object.keys(patch);
      return (
        await q(
          "UPDATE " +
            t +
            " SET " +
            keys.map((k) => k + "=?").join(",") +
            " WHERE " +
            w.sql,
          [...keys.map((k) => fields[k]!), ...w.args],
        )
      ).changes;
    }
    async function remove(t: Table, filter: Row = {}) {
      const w = where(t, filter);
      return (await q("DELETE FROM " + t + " WHERE " + w.sql, w.args)).changes;
    }
    async function rotate() {
      for (const t of tables.filter((t) =>
        columns(t).some((k) => k.endsWith("_enc")),
      )) {
        for (const row of await list(t)) {
          const patch = Object.fromEntries(
            Object.entries(row).filter(
              ([k, v]) => k.endsWith("_enc") && v !== null,
            ),
          );
          if (Object.keys(patch).length)
            await update(
              t,
              primary(t).includes(",")
                ? {}
                : { [primary(t)]: row[primary(t)]! },
              patch,
            );
        }
      }
    }
    async function hasOtherProviderRows() {
      for (const t of providerTables) {
        if (
          (
            await q(
              "SELECT 1 FROM " +
                t +
                " WHERE user_id=? AND (provider<>? OR environment<>?) LIMIT 1",
              [scope.user_id, scope.provider, scope.environment],
            )
          ).rows.length
        )
          return true;
      }
      return false;
    }
    return { insert, list, update, remove, rotate, hasOtherProviderRows };
  }
  async function transaction<T>(
    owner: Owner,
    job: (repo: ReturnType<typeof repository>) => Promise<T>,
  ) {
    const scope = {
      user_id: owner.user_id,
      provider: providerIdSchema.parse(owner.provider),
      environment: providerEnvironmentSchema.parse(owner.environment),
    };
    if (scope.environment !== expectedEnvironment(scope.provider))
      throw Error("Wrong environment");
    return queue(() =>
      atomic(async () => {
        let active = true;
        try {
          return await job(repository(scope, () => active));
        } finally {
          active = false;
        }
      }),
    );
  }
  // Offline operations share the application lock. No SQL dump or plaintext file.
  function scopedRepo(
    user_id: string,
    provider: ProviderId,
    environment: ProviderEnvironment = expectedEnvironment(provider),
  ) {
    const parsedProvider = providerIdSchema.parse(provider);
    const parsedEnv = providerEnvironmentSchema.parse(environment);
    if (parsedEnv !== expectedEnvironment(parsedProvider))
      throw Error("Wrong environment");
    return repository(
      {
        user_id,
        provider: parsedProvider,
        environment: parsedEnv,
      },
      () => true,
    );
  }
  async function userScopes(user_id: string) {
    const found = new Map<
      string,
      { provider: ProviderId; environment: ProviderEnvironment }
    >();
    for (const table of providerTables) {
      const rows = (
        await q(
          "SELECT DISTINCT provider,environment FROM " +
            table +
            " WHERE user_id=?",
          [user_id],
        )
      ).rows;
      for (const row of rows) {
        const provider = providerIdSchema.parse(row.provider);
        const env = providerEnvironmentSchema.parse(row.environment);
        if (env !== expectedEnvironment(provider))
          throw Error("Wrong environment");
        found.set(`${provider}:${env}`, { provider, environment: env });
      }
    }
    return [...found.values()].sort((a, b) =>
      a.provider === b.provider
        ? a.environment.localeCompare(b.environment)
        : a.provider.localeCompare(b.provider),
    );
  }
  function inspect(mode: "verify" | "rotate" | "backup") {
    return queue(() =>
      atomic(async () => {
        const users = (await q("SELECT id FROM channel_users")).rows;
        const records: Record<string, Row[]>[] = [];
        for (const user of users) {
          const userId = String(user.id);
          const channelRows = (
            await q("SELECT * FROM channel_users WHERE id=?", [userId])
          ).rows;
          const data: Record<string, Row[]> = {
            channel_users: channelRows,
            orders: [],
            checkout_attempts: [],
            checkout_guards: [],
          };
          const scopes = await userScopes(userId);
          for (const { provider, environment: env } of scopes) {
            const repo = scopedRepo(userId, provider, env);
            if (mode === "rotate") await repo.rotate();
            for (const table of providerTables) {
              const rows = await repo.list(table);
              if (
                mode === "backup" &&
                (backupTables as readonly string[]).includes(table)
              )
                data[table]!.push(...rows);
            }
          }
          if (mode === "backup") records.push(data);
        }
        return mode === "backup"
          ? ring.seal(JSON.stringify(records), archiveContext)
          : users.length;
      }),
    );
  }
  function openArchive(archive: string): {
    payload: string;
    legacyEnv?: ProviderEnvironment;
  } {
    try {
      return { payload: ring.open(archive, archiveContext) };
    } catch (error) {
      if (!hasMixedEnvironments) throw error;
      // Preserve restore compatibility for legacy single-environment v1 archives
      // whose environment is active for at least one configured provider.
      for (const ctx of legacyArchiveContexts) {
        try {
          return { payload: ring.open(archive, [...ctx]), legacyEnv: ctx[1] };
        } catch {
          // Try next configured legacy environment context.
        }
      }
      throw error;
    }
  }
  async function restore(archive: string) {
    const { payload, legacyEnv } = openArchive(archive);
    const records = JSON.parse(payload) as Record<Table, Row[]>[];
    return queue(() =>
      atomic(async () => {
        if ((await q("SELECT id FROM channel_users LIMIT 1")).rows.length)
          throw Error("Restore requires empty database");
        if (!Array.isArray(records)) throw Error("Invalid archive");
        for (const data of records) {
          if (
            !data ||
            !Array.isArray(data.channel_users) ||
            data.channel_users.length !== 1
          )
            throw Error("Invalid archive");
          const user = data.channel_users[0];
          if (!user || typeof user.id !== "string")
            throw Error("Invalid archive");
          const userCols = columns("channel_users");
          if (Object.keys(user).some((k) => !userCols.includes(k)))
            throw Error("Invalid archive");
          const userFields: Row = {};
          for (const key of userCols) {
            if (!(key in user)) throw Error("Invalid archive");
            userFields[key] = key === "ai_enabled" ? 0 : user[key]!;
          }
          await q(
            "INSERT INTO channel_users (" +
              Object.keys(userFields).join(",") +
              ") VALUES (" +
              Object.keys(userFields)
                .map(() => "?")
                .join(",") +
              ")",
            Object.values(userFields),
          );
          // Restored credentials, stale buttons and conversational state must never execute.
          for (const table of backupTables) {
            if (!Array.isArray(data[table])) throw Error("Invalid archive");
            for (const row of data[table]) {
              const provider = providerIdSchema.safeParse(row.provider);
              const rowEnv = providerEnvironmentSchema.safeParse(
                row.environment,
              );
              if (
                row.user_id !== user.id ||
                !provider.success ||
                !rowEnv.success ||
                rowEnv.data !== expectedEnvironment(provider.data) ||
                (legacyEnv !== undefined && rowEnv.data !== legacyEnv)
              )
                throw Error("Archive scope mismatch");
              const fields: Row = {};
              for (const key of columns(table)) fields[key] = row[key]!;
              if (
                table === "checkout_attempts" &&
                fields.status === "executing"
              )
                fields.status = "uncertain";
              if (table === "orders") {
                fields.tracker_chat_id = null;
                fields.tracker_message_id = null;
              }
              await scopedRepo(user.id, provider.data, rowEnv.data).insert(
                table,
                fields,
              );
            }
          }
        }
        return records.length;
      }),
    );
  }
  async function clearOwnerData(owner: Owner, erase = false) {
    await transaction(owner, async (r) => {
      await r.remove("oauth_states");
      await r.remove("pending_oauth_links");
      await r.remove("oauth_tokens");
      await r.remove("conversation_sessions");
      await r.remove("pending_approvals", { status: "pending" });
      if (erase) {
        await r.remove("pending_approvals");
        await r.remove("orders");
        const [guard] = await r.list("checkout_guards");
        for (const a of await r.list("checkout_attempts")) {
          if (a.id !== guard?.attempt_id)
            await r.remove("checkout_attempts", { id: String(a.id) });
        }
        if (guard) {
          await r.update("channel_users", {}, { ai_enabled: 0 });
          await r.update(
            "checkout_attempts",
            { id: String(guard.attempt_id) },
            { resolution: "delete_requested" },
          );
        } else {
          await r.update("channel_users", {}, { ai_enabled: 0 });
          if (!(await r.hasOtherProviderRows()))
            await r.remove("channel_users");
        }
      }
    });
  }
  return {
    transaction,
    clearOwnerData,
    verifyRecords: () => inspect("verify"),
    rotateKeys: () => inspect("rotate"),
    backup: () => inspect("backup") as Promise<string>,
    restore,
    maintainOrders: (
      startup = false,
      now = Date.now(),
      provider?: ProviderId,
    ) =>
      queue(() =>
        atomic(async () => {
          const { sql, args: scope } = scopeFilter(provider);
          const where = " WHERE " + sql;
          if (startup) {
            await q(
              "UPDATE checkout_attempts SET status='uncertain'" +
                where +
                " AND status='executing'",
              scope,
            );
            await q(
              "DELETE FROM pending_approvals" +
                where +
                " AND status IN ('draft','executing')",
              scope,
            );
          }
          await q(
            "DELETE FROM pending_approvals" + where + " AND expires_at<=?",
            [...scope, now],
          );
          await q(
            "DELETE FROM conversation_sessions" + where + " AND updated_at<=?",
            [...scope, now - 86400000],
          );
          await q(
            "DELETE FROM orders" +
              where +
              " AND is_terminal=1 AND created_at<=?",
            [...scope, now - 30 * 86400000],
          );
          await q(
            "DELETE FROM checkout_attempts" +
              where +
              " AND status='resolved' AND resolved_at<=?",
            [...scope, now - 30 * 86400000],
          );
        }),
      ),
    tracking: (provider?: ProviderId) =>
      queue(async () => {
        const filter = scopeFilter(provider, "o");
        return (
          await q(
            "SELECT o.provider,o.environment,o.user_id,o.id,o.created_at,o.payment_status,o.tracker_chat_id,o.tracker_message_id,t.generation FROM orders o JOIN oauth_tokens t ON t.user_id=o.user_id AND t.provider=o.provider AND t.environment=o.environment WHERE " +
              filter.sql +
              " AND o.is_terminal=0",
            filter.args,
          )
        ).rows;
      }),
    stateBinding: (state: string) =>
      queue(async () => {
        const filter = scopeFilter();
        const row = (
          await q(
            "SELECT user_id,provider,environment FROM oauth_states WHERE state=? AND " +
              filter.sql,
            [state, ...filter.args],
          )
        ).rows[0];
        return row
          ? {
              user_id: String(row.user_id),
              provider: String(row.provider),
              environment: providerEnvironmentSchema.parse(row.environment),
            }
          : undefined;
      }),
    stateOwner: (state: string, provider?: ProviderId) =>
      queue(async () => {
        const filter = scopeFilter(provider);
        const row = (
          await q(
            "SELECT user_id FROM oauth_states WHERE state=? AND " + filter.sql,
            [state, ...filter.args],
          )
        ).rows[0];
        return row ? String(row.user_id) : undefined;
      }),
    sweepAuth: (startup = false, provider?: ProviderId) =>
      queue(() =>
        atomic(async () => {
          const { sql, args: scope } = scopeFilter(provider);
          const where = " WHERE " + sql;
          for (const table of ["oauth_states", "pending_oauth_links"]) {
            await q("DELETE FROM " + table + where + " AND expires_at<=?", [
              ...scope,
              Date.now(),
            ]);
          }
          if (startup) {
            await q(
              "DELETE FROM pending_oauth_links" + where + " AND status='draft'",
              scope,
            );
            await q(
              "DELETE FROM oauth_tokens" + where + " AND refresh_in_progress=1",
              scope,
            );
          }
        }),
      ),
    verify,
    ready: () => !stopped,
    close: () => queue(close),
  };
}
