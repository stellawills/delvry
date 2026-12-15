import { it, expect, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config/env.js";
import { keyring } from "../src/security/crypto.js";
import * as adapters from "../src/storage/adapters.js";
import { migrate } from "../src/storage/migrations.js";
import { openStorage } from "../src/storage/factory.js";
import { orderChecks, crashes } from "./orders.js";
const a = Buffer.alloc(32, 1).toString("base64"),
  b = Buffer.alloc(32, 2).toString("base64");
const base = loadConfig({
  ENCRYPTION_ACTIVE_KEY_ID: "a",
  ENCRYPTION_KEYS_JSON: JSON.stringify({ a }),
});
it("authenticates context, ciphertext and key", () => {
  const ring = keyring(base),
    v = ring.seal("secret", ["owner"]);
  expect(ring.seal("secret", ["owner"])).not.toBe(v);
  expect(() => ring.open(v, ["other"])).toThrow();
  expect(() => ring.open(v + "A", ["owner"])).toThrow();
  expect(() => ring.open("b" + v.slice(1), ["owner"])).toThrow();
});
const urls = ["", ...(process.env.TEST_DATABASE_URLS?.split(",") ?? [])];
it.each(urls.map((url, i) => ({ url, i })))(
  "storage backend $i",
  async ({ url }) => {
    if (url && !/^\/delvry_test\d*$/.test(new URL(url).pathname))
      throw Error("Dedicated empty test database required");
    const dir = mkdtempSync(join(tmpdir(), "delvry-"));
    const cfg = {
      ...base,
      ...loadConfig(
        url
          ? {
              DATABASE_TYPE: url.startsWith("postgres") ? "postgres" : "mysql",
              DATABASE_URL: url,
            }
          : { SQLITE_PATH: join(dir, "test.sqlite") },
      ),
      ENCRYPTION_ACTIVE_KEY_ID: "a",
      ENCRYPTION_KEYS_JSON: { a },
    };
    const owner = {
      user_id: "u",
      environment: "sandbox",
      provider: "chowdeck",
    } as const;
    const driver = await adapters.connect(cfg, () => {});
    let cleanup = driver.close;
    try {
      // Stop after the second DDL, before its journal entry. Keep the first version and its data.
      if (cfg.DATABASE_TYPE !== "mysql") await driver.query("BEGIN");
      await expect(
        migrate(async (sql, args) => {
          if (sql.startsWith("INSERT INTO migration_log") && args?.[0] === 2)
            throw Error("interrupt");
          const result = await driver.query(sql, args);
          if (sql.startsWith("INSERT INTO migration_log") && args?.[0] === 1) {
            await driver.query(
              "INSERT INTO channel_users VALUES ('u','telegram','42',0,1)",
            );
            if (cfg.DATABASE_TYPE !== "mysql") {
              await driver.query("COMMIT");
              await driver.query("BEGIN");
            }
          }
          return result;
        }, cfg.DATABASE_TYPE),
      ).rejects.toThrow("interrupt");
      if (cfg.DATABASE_TYPE !== "mysql") await driver.query("ROLLBACK");
      await driver.close();
      const orders = await openStorage(cfg);
      try {
        await orderChecks(orders);
      } finally {
        await orders.close();
      }
      await crashes(cfg);
      const db = await openStorage(cfg);
      cleanup = db.close;
      const child = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "-e",
          `import {openStorage} from './src/storage/factory.ts';try{const db=await openStorage(JSON.parse(process.env.TEST_CFG));await db.close()}catch(e){if(e.message!=='Storage locked')throw e;console.log('locked')}`,
        ],
        {
          env: { ...process.env, TEST_CFG: JSON.stringify(cfg) },
          encoding: "utf8",
          timeout: 8000,
        },
      );
      expect(child.stdout.trim(), child.stderr).toBe("locked");
      await db.transaction(owner, async (r) => {
        expect(await r.list("channel_users")).toHaveLength(1);
        for (const id of ["x", "y"])
          await r.insert("pending_approvals", {
            id,
            generation: "g",
            private_chat_id: "42",
            kind: "checkout",
            revision: 1,
            payload_enc: "secret",
            status: "pending",
            expires_at: 123,
          });
      });
      const claim = (id: string) =>
        db.transaction(owner, async (r) => {
          if (
            !(await r.update(
              "pending_approvals",
              { id, status: "pending" },
              { status: "executing" },
            ))
          )
            return false;
          await r.insert("checkout_attempts", {
            id,
            approval_id: id,
            recovery_enc: "secret",
            generation: "g",
            started_at: 1,
            status: "executing",
          });
          await r.insert("checkout_guards", { attempt_id: id });
          return true;
        });
      expect(await Promise.all([claim("x"), claim("x")])).toEqual([
        true,
        false,
      ]);
      await expect(claim("y")).rejects.toThrow();
      await db.transaction(owner, async (r) => {
        expect(
          (await r.list("pending_approvals", { id: "y" }))[0]?.status,
        ).toBe("pending");
        expect(await r.list("checkout_attempts")).toHaveLength(1);
        await r.remove("pending_approvals");
      });
      await expect(
        db.transaction(owner, (r) => r.remove("channel_users")),
      ).rejects.toThrow();
      await db.close();
      const raw = await adapters.connect(cfg, () => {});
      try {
        expect(
          (
            await raw.query(
              "SELECT recovery_enc FROM checkout_attempts WHERE user_id='u'",
            )
          ).rows[0]?.recovery_enc,
        ).toMatch(/^a:/);
      } finally {
        await raw.close();
      }
      cfg.ENCRYPTION_ACTIVE_KEY_ID = "b";
      Object.assign(cfg.ENCRYPTION_KEYS_JSON, { b });
      const next = await openStorage(cfg);
      cleanup = next.close;
      await next.transaction(owner, (r) => r.rotate());
      await next.close();
      const spy = vi.spyOn(adapters, "connect");
      const lost = vi.fn();
      const final = await openStorage(
        { ...cfg, ENCRYPTION_KEYS_JSON: { b } },
        lost,
      );
      cleanup = final.close;
      const session = await spy.mock.results[0]!.value;
      spy.mockRestore();
      await final.transaction(owner, async (r) => {
        expect((await r.list("checkout_attempts"))[0]?.recovery_enc).toBe(
          "secret",
        );
        expect(await r.list("checkout_guards")).toHaveLength(1);
      });
      session.disconnect();
      await expect(final.verify()).rejects.toThrow();
      expect(final.ready()).toBe(false);
      expect(lost).toHaveBeenCalledOnce();
    } finally {
      await cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  90000,
);
