import { expect, it } from "vitest";
import { loadConfig, publicConfig } from "../../src/config/env.js";
import { createLogger } from "../../src/security/logger.js";
it("defaults to sandbox SQLite without credentials", () => {
  expect(publicConfig(loadConfig({}))).toEqual({
    CHOWDECK_ENV: "sandbox",
    DATABASE_TYPE: "sqlite",
  });
});
it.each([
  { CHOWDECK_ENV: "live" },
  { DATABASE_TYPE: "postgres" },
  { DATABASE_TYPE: "mysql", DATABASE_URL: "postgres://db/test" },
  { TELEGRAM_ALLOWED_USER_IDS: "" },
  { PUBLIC_BASE_URL: "https://user:secret@example.org" },
  { LLM_PROVIDER: "gemini" },
  { ENCRYPTION_KEYS_JSON: "secret" },
  { ENCRYPTION_ACTIVE_KEY_ID: "a", ENCRYPTION_KEYS_JSON: '{"a":"bad"}' },
])("rejects invalid configuration %#", (env) => {
  expect(() => loadConfig(env)).toThrow(/^Invalid settings: [A-Z_, ]+$/);
});
it("keeps connection strings and keys out of diagnostic settings", () => {
  const cfg = loadConfig({
    DATABASE_TYPE: "postgres",
    DATABASE_URL: "postgres://user:secret@db/test",
    ENCRYPTION_ACTIVE_KEY_ID: "a",
    ENCRYPTION_KEYS_JSON: JSON.stringify({
      a: Buffer.alloc(32, 7).toString("base64"),
    }),
  });
  expect(publicConfig(cfg)).toEqual({
    DATABASE_TYPE: "postgres",
    CHOWDECK_ENV: "sandbox",
  });
});
it("logs only approved fields even when passed a raw error response", () => {
  let line = "";
  const log = createLogger({
    write(chunk) {
      line += chunk;
    },
  });
  const response = {
    status: 403,
    Authorization: "secret",
    err: new Error("secret"),
    body: {
      delivery_pin: "123456",
      security_answer: "secret",
      access_token: "secret",
    },
  };
  log("provider_error", response);
  expect(JSON.parse(line)).toEqual({
    level: 50,
    time: expect.any(Number),
    event: "provider_error",
    status: 403,
  });
});
