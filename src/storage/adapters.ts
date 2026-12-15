import Sqlite from "better-sqlite3";
import pg from "pg";
import mysql from "mysql2/promise";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Config, Driver, Row } from "./types.js";

// A dedicated session holds the lifetime lock and executes serialized transactions.
// Never reconnect a failed session or send work to a different pooled connection.
export async function connect(c: Config, lost: () => void): Promise<Driver> {
  if (c.DATABASE_TYPE === "sqlite") {
    const path = resolve(c.SQLITE_PATH);
    if (path.startsWith("\\\\")) throw Error("Local disk required");
    mkdirSync(dirname(path), { recursive: true });
    const db = new Sqlite(path);
    const lock = new Sqlite(realpathSync(path) + ".lock", { timeout: 0 });
    try {
      lock.exec("BEGIN EXCLUSIVE");
      db.pragma("foreign_keys = ON");
    } catch {
      db.close();
      lock.close();
      throw Error("Storage locked");
    }
    return {
      async query(sql, args = []) {
        const stmt = db.prepare(sql);
        return stmt.reader
          ? { rows: stmt.all(...args) as Row[], changes: 0 }
          : { rows: [], changes: stmt.run(...args).changes };
      },
      async check() {
        return lock.open && lock.inTransaction;
      },
      disconnect() {
        lock.close();
      },
      async close() {
        db.close();
        lock.close();
      },
    };
  }
  if (c.DATABASE_TYPE === "postgres") {
    const db = new pg.Client({
      connectionString: c.DATABASE_URL,
      connectionTimeoutMillis: 5000,
    });
    db.on("error", lost);
    db.on("end", lost);
    await db.connect();
    try {
      if (
        !(await db.query("SELECT pg_try_advisory_lock(7331,4412) AS ok"))
          .rows[0].ok
      )
        throw Error("Storage locked");
    } catch (e) {
      await db.end();
      throw e;
    }
    return {
      async query(sql, args = []) {
        let i = 0;
        const r = await db.query(
          sql.replace(/\?/g, () => "$" + ++i),
          args,
        );
        return { rows: r.rows, changes: r.rowCount ?? 0 };
      },
      async check() {
        return (
          (
            await db.query(
              "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid() AND classid=7331 AND objid=4412 AND objsubid=2 AND granted",
            )
          ).rowCount === 1
        );
      },
      disconnect() {
        void db.end();
      },
      async close() {
        await db.end();
      },
    };
  }
  const db = await mysql.createConnection({
    uri: c.DATABASE_URL!,
    serverPublicKey: c.MYSQL_PUBLIC_KEY_FILE
      ? readFileSync(c.MYSQL_PUBLIC_KEY_FILE, "utf8")
      : undefined,
    supportBigNumbers: true,
    bigNumberStrings: true,
  });
  db.on("error", lost);
  db.on("end", lost);
  const name = "SHA2(CONCAT('delvry:',DATABASE()),256)";
  let disconnected = false;
  try {
    const [rows] = await db.query<mysql.RowDataPacket[]>(
      "SELECT GET_LOCK(" + name + ",0) AS ok",
    );
    if (Number(rows[0]?.ok) !== 1) throw Error("Storage locked");
  } catch (e) {
    db.destroy();
    throw e;
  }
  return {
    async query(sql, args = []) {
      const [r] = args.length
        ? await db.execute(sql, args)
        : await db.query(sql);
      return Array.isArray(r)
        ? { rows: r as Row[], changes: 0 }
        : { rows: [], changes: r.affectedRows };
    },
    async check() {
      const [r] = await db.query<mysql.RowDataPacket[]>(
        "SELECT IS_USED_LOCK(" + name + ")=CONNECTION_ID() AS ok",
      );
      return Number(r[0]?.ok) === 1;
    },
    disconnect() {
      disconnected = true;
      db.destroy();
    },
    async close() {
      if (disconnected) return;
      disconnected = true;
      try {
        await db.query("SELECT RELEASE_LOCK(" + name + ")");
      } finally {
        db.destroy();
      }
    },
  };
}
