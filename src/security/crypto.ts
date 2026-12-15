import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import type { loadConfig } from "../config/env.js";
export function keyring(config: ReturnType<typeof loadConfig>) {
  const active = config.ENCRYPTION_ACTIVE_KEY_ID;
  const keys = new Map(
    Object.entries(config.ENCRYPTION_KEYS_JSON ?? {}).map(([id, k]) => [
      id,
      Buffer.from(k, "base64"),
    ]),
  );
  if (!active || !keys.has(active))
    throw Error("Storage requires encryption keys");
  function key(id: string) {
    const k = keys.get(id);
    if (!k) throw Error("Unknown key");
    return k;
  }
  const aad = (id: string, context: string[]) =>
    Buffer.from(JSON.stringify([id, ...context]));
  return {
    seal(value: string, context: string[]) {
      const iv = randomBytes(12),
        c = createCipheriv("aes-256-gcm", key(active), iv);
      c.setAAD(aad(active, context));
      const data = Buffer.concat([c.update(value, "utf8"), c.final()]);
      return [
        active,
        ...[iv, c.getAuthTag(), data].map((v) => v.toString("base64url")),
      ].join(":");
    },
    open(value: string, context: string[]) {
      const [id, iv, tag, data, ...extra] = value.split(":");
      if (
        !id ||
        iv?.length !== 16 ||
        tag?.length !== 22 ||
        data === undefined ||
        extra.length
      )
        throw Error("Invalid envelope");
      const decode = (s: string) => {
        const b = Buffer.from(s, "base64url");
        if (b.toString("base64url") !== s) throw Error("Invalid encoding");
        return b;
      };
      const d = createDecipheriv("aes-256-gcm", key(id), decode(iv), {
        authTagLength: 16,
      });
      d.setAAD(aad(id, context));
      d.setAuthTag(decode(tag));
      return Buffer.concat([d.update(decode(data)), d.final()]).toString();
    },
  };
}
