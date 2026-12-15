import { it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openStorage } from "../src/storage/factory.js";
import { loadConfig } from "../src/config/env.js";
it("restores only durable records, retains guards and rotates without reusing credentials", async () => {
  const dir = mkdtempSync(join(tmpdir(), "delvry-recovery-"));
  const old = Buffer.alloc(32, 1).toString("base64"),
    next = Buffer.alloc(32, 2).toString("base64");
  const cfg = loadConfig({
    SQLITE_PATH: join(dir, "source"),
    ENCRYPTION_ACTIVE_KEY_ID: "old",
    ENCRYPTION_KEYS_JSON: JSON.stringify({ old }),
  });
  const owner = {
    user_id: "tg-99",
    environment: "sandbox",
    provider: "chowdeck",
  } as const;
  let db = await openStorage(cfg);
  try {
    await db.transaction(owner, async (r) => {
      await r.insert("channel_users", {
        channel: "telegram",
        external_user_id: "99",
        ai_enabled: 1,
        created_at: 1,
      });
      await r.insert("oauth_tokens", {
        generation: "g",
        access_token_enc: "sensitive-token",
        access_expires_at: 1,
        refresh_in_progress: 0,
        updated_at: 1,
        scopes: "read",
      });
      await r.insert("checkout_attempts", {
        id: "attempt",
        approval_id: "card",
        recovery_enc: "sensitive-quote",
        status: "executing",
        generation: "g",
        started_at: 1,
      });
      await r.insert("checkout_guards", { attempt_id: "attempt" });
    });
    const archive = await db.backup();
    expect(archive).not.toContain("sensitive");
    await expect(db.restore(archive)).rejects.toThrow("empty");
    await db.close();
    const target = { ...cfg, SQLITE_PATH: join(dir, "target") };
    db = await openStorage(target);
    await expect(db.restore(archive + "x")).rejects.toThrow();
    await db.restore(archive);
    await db.close();
    db = await openStorage({
      ...target,
      ENCRYPTION_ACTIVE_KEY_ID: "next",
      ENCRYPTION_KEYS_JSON: { old, next },
    });
    await db.rotateKeys();
    await db.close();
    db = await openStorage(target);
    await expect(db.verifyRecords()).rejects.toThrow();
    await db.close();
    db = await openStorage({
      ...target,
      ENCRYPTION_ACTIVE_KEY_ID: "next",
      ENCRYPTION_KEYS_JSON: { next },
    });
    await db.verifyRecords();
    await db.transaction(owner, async (r) => {
      expect(await r.list("oauth_tokens")).toEqual([]);
      expect((await r.list("channel_users"))[0]?.ai_enabled).toBe(0);
      expect((await r.list("checkout_attempts"))[0]).toMatchObject({
        recovery_enc: "sensitive-quote",
        status: "uncertain",
      });
      expect(await r.list("checkout_guards")).toHaveLength(1);
    });
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
