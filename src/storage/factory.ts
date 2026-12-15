import { connect } from "./adapters.js";
import { keyring } from "../security/crypto.js";
import { migrate, columns, tables, primary, type Table } from "./migrations.js";
import type { Config, Query, Owner, Row } from "./types.js";
export async function openStorage(
  config: Config,
  onLoss = () => {
    process.exitCode = 1;
  },
) {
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
    return { insert, list, update, remove, rotate };
  }
  function transaction<T>(
    owner: Owner,
    job: (repo: ReturnType<typeof repository>) => Promise<T>,
  ) {
    const scope = {
      user_id: owner.user_id,
      provider: owner.provider,
      environment: owner.environment,
    };
    if (scope.environment !== config.CHOWDECK_ENV)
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
  const archiveContext = ["delvry-backup-v1", config.CHOWDECK_ENV];
  function scopedRepo(user_id: string) {
    return repository(
      { user_id, provider: "chowdeck", environment: config.CHOWDECK_ENV },
      () => true,
    );
  }
  function inspect(mode: "verify" | "rotate" | "backup") {
    return queue(() =>
      atomic(async () => {
        const users = (await q("SELECT id FROM channel_users")).rows;
        const records: Record<string, Row[]>[] = [];
        for (const user of users) {
          const repo = scopedRepo(String(user.id));
          if (mode === "rotate") await repo.rotate();
          const data: Record<string, Row[]> = {};
          for (const table of tables) {
            const rows = await repo.list(table);
            if (
              mode === "backup" &&
              [
                "channel_users",
                "orders",
                "checkout_attempts",
                "checkout_guards",
              ].includes(table)
            )
              data[table] = rows;
          }
          if (mode === "backup") records.push(data);
        }
        return mode === "backup"
          ? ring.seal(JSON.stringify(records), archiveContext)
          : users.length;
      }),
    );
  }
  async function restore(archive: string) {
    const records = JSON.parse(ring.open(archive, archiveContext)) as Record<
      Table,
      Row[]
    >[];
    return queue(() =>
      atomic(async () => {
        if ((await q("SELECT id FROM channel_users LIMIT 1")).rows.length)
          throw Error("Restore requires empty database");
        for (const data of records) {
          const user = data.channel_users[0];
          if (!user || typeof user.id !== "string")
            throw Error("Invalid archive");
          const repo = scopedRepo(user.id);
          await repo.insert("channel_users", { ...user, ai_enabled: 0 });
          // Restored credentials, stale buttons and conversational state must never execute.
          for (const table of [
            "checkout_attempts",
            "orders",
            "checkout_guards",
          ] as const) {
            for (const row of data[table]) {
              if (
                row.user_id !== user.id ||
                row.environment !== config.CHOWDECK_ENV ||
                row.provider !== "chowdeck"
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
              await repo.insert(table, fields);
            }
          }
        }
        return records.length;
      }),
    );
  }
  return {
    transaction,
    verifyRecords: () => inspect("verify"),
    rotateKeys: () => inspect("rotate"),
    backup: () => inspect("backup") as Promise<string>,
    restore,
    maintainOrders: (startup = false, now = Date.now()) =>
      queue(() =>
        atomic(async () => {
          const scope = ["chowdeck", config.CHOWDECK_ENV];
          const where = " WHERE provider=? AND environment=?";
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
    tracking: () =>
      queue(
        async () =>
          (
            await q(
              "SELECT o.user_id,o.id,o.created_at,o.payment_status,o.tracker_chat_id,o.tracker_message_id,t.generation FROM orders o JOIN oauth_tokens t ON t.user_id=o.user_id AND t.provider=o.provider AND t.environment=o.environment WHERE o.provider=? AND o.environment=? AND o.is_terminal=0",
              ["chowdeck", config.CHOWDECK_ENV],
            )
          ).rows,
      ),
    stateOwner: (state: string) =>
      queue(async () => {
        const row = (
          await q(
            "SELECT user_id FROM oauth_states WHERE state=? AND provider=? AND environment=?",
            [state, "chowdeck", config.CHOWDECK_ENV],
          )
        ).rows[0];
        return row ? String(row.user_id) : undefined;
      }),
    sweepAuth: (startup = false) =>
      queue(() =>
        atomic(async () => {
          const scope = ["chowdeck", config.CHOWDECK_ENV];
          for (const table of ["oauth_states", "pending_oauth_links"]) {
            await q(
              "DELETE FROM " +
                table +
                " WHERE provider=? AND environment=? AND expires_at<=?",
              [...scope, Date.now()],
            );
          }
          if (startup) {
            await q(
              "DELETE FROM pending_oauth_links WHERE provider=? AND environment=? AND status='draft'",
              scope,
            );
            await q(
              "DELETE FROM oauth_tokens WHERE provider=? AND environment=? AND refresh_in_progress=1",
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
