import { z } from "zod";
import { resolve } from "node:path";
const nonempty = z.string().trim().min(1);
const keys = z.record(
  z.string().regex(/^[\w-]+$/),
  z
    .base64()
    .length(44)
    .refine((k) => Buffer.from(k, "base64").length === 32),
);
const schema = z
  .object({
    CHOWDECK_ENV: z.enum(["sandbox", "production"]).default("sandbox"),
    CHOWDECK_LIVE_READ_ONLY: z.enum(["true", "false"]).default("false"),
    CHOWDECK_LIVE_CART: z.enum(["true", "false"]).default("false"),
    HTTP_HOST: z.enum(["127.0.0.1", "0.0.0.0"]).default("127.0.0.1"),
    DATABASE_TYPE: z.enum(["sqlite", "postgres", "mysql"]).default("sqlite"),
    SQLITE_PATH: nonempty.default("./data/delvry.sqlite"),
    DATABASE_URL: z.url().optional(),
    MYSQL_PUBLIC_KEY_FILE: nonempty.optional(),
    PUBLIC_BASE_URL: z
      .url()
      .refine((v) => new URL(v).origin === v && v.startsWith("https://"))
      .optional(),
    TELEGRAM_BOT_TOKEN: nonempty.optional(),
    TELEGRAM_ALLOWED_USER_IDS: z
      .string()
      .regex(/^[1-9]\d*(,[1-9]\d*)*$/)
      .transform((v) => v.split(","))
      .optional(),
    ENCRYPTION_ACTIVE_KEY_ID: nonempty.optional(),
    ENCRYPTION_KEYS_JSON: z
      .string()
      .transform((v, ctx) => {
        try {
          return JSON.parse(v) as unknown;
        } catch {
          ctx.addIssue({ code: "custom", message: "Invalid JSON" });
          return z.NEVER;
        }
      })
      .pipe(keys)
      .optional(),
    LLM_PROVIDER: z
      .enum(["openai", "anthropic", "gemini", "openai_compat"])
      .optional(),
    LLM_API_KEY: nonempty.optional(),
    LLM_MODEL: z
      .string()
      .regex(/^[\w./:-]{1,128}$/)
      .optional(),
    LLM_BASE_URL: z
      .url()
      .refine((value) => {
        const u = new URL(value);
        return (
          !u.username &&
          !u.password &&
          !u.search &&
          !u.hash &&
          (u.protocol === "https:" ||
            (u.protocol === "http:" &&
              ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)))
        );
      })
      .optional(),
    LLM_REQUESTS_PER_MINUTE: z.coerce
      .number()
      .int()
      .min(1)
      .max(120)
      .default(10),
    LLM_MAX_STEPS: z.coerce.number().int().min(1).max(8).default(3),
    LLM_TOKENS_PER_MINUTE: z.coerce
      .number()
      .int()
      .min(1)
      .max(1000000)
      .default(16000),
  })
  .superRefine((cfg, ctx) => {
    const invalid = (key: string) =>
      ctx.addIssue({
        code: "custom",
        path: [key],
        message: "Invalid configuration",
      });
    const db = cfg.DATABASE_TYPE;
    const live = cfg.CHOWDECK_ENV === "production";
    const cart = cfg.CHOWDECK_LIVE_CART === "true";
    if (
      (cart && !live) ||
      (cfg.CHOWDECK_LIVE_READ_ONLY === "true") !== (live && !cart)
    )
      invalid("CHOWDECK_LIVE_READ_ONLY");
    if (live) {
      if (cfg.TELEGRAM_ALLOWED_USER_IDS?.length !== 1)
        invalid("TELEGRAM_ALLOWED_USER_IDS");
      if (cfg.LLM_PROVIDER) invalid("LLM_PROVIDER");
      if (db !== "sqlite") invalid("DATABASE_TYPE");
      if (!cfg.ENCRYPTION_ACTIVE_KEY_ID) invalid("ENCRYPTION_ACTIVE_KEY_ID");
    }
    if (
      db === "sqlite" &&
      live !==
        (resolve(cfg.SQLITE_PATH).toLowerCase() ===
          resolve("data/live-readonly.sqlite").toLowerCase())
    )
      invalid("SQLITE_PATH");
    if (
      db === "sqlite"
        ? cfg.DATABASE_URL !== undefined
        : !cfg.DATABASE_URL ||
          !(db === "mysql" ? /^mysql:\/\// : /^postgres(ql)?:\/\//).test(
            cfg.DATABASE_URL,
          )
    )
      invalid("DATABASE_URL");
    const id = cfg.ENCRYPTION_ACTIVE_KEY_ID,
      ring = cfg.ENCRYPTION_KEYS_JSON;
    if ((id || ring) && !(id && ring && Object.hasOwn(ring, id)))
      invalid("ENCRYPTION_ACTIVE_KEY_ID");
    if (Boolean(cfg.LLM_PROVIDER) !== Boolean(cfg.LLM_API_KEY))
      invalid("LLM_PROVIDER");
    if (Boolean(cfg.LLM_PROVIDER) !== Boolean(cfg.LLM_MODEL))
      invalid("LLM_MODEL");
    if ((cfg.LLM_PROVIDER === "openai_compat") !== Boolean(cfg.LLM_BASE_URL))
      invalid("LLM_BASE_URL");
  });
export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const result = schema.safeParse(env);
  if (!result.success)
    throw new Error(
      "Invalid settings: " +
        result.error.issues.map((i) => i.path[0]).join(", "),
    );
  return result.data;
}
export function publicConfig({
  CHOWDECK_ENV,
  DATABASE_TYPE,
}: ReturnType<typeof loadConfig>) {
  return { CHOWDECK_ENV, DATABASE_TYPE };
}
