import { createHash } from "node:crypto";
import type { Config, Query } from "./types.js";
const owner = "user_id,provider,environment";
// First column is the record key unless the primary key is explicitly composite.
export const schema = {
  channel_users: "id channel external_user_id ai_enabled created_at",
  oauth_states:
    "state private_chat_id code_verifier_enc redirect_uri expires_at",
  pending_oauth_links:
    "attempt_id private_chat_id message_id? credentials_enc expires_at status",
  oauth_tokens:
    "generation access_token_enc refresh_token_enc? scopes access_expires_at refresh_in_progress refresh_issued_at? updated_at",
  pending_approvals:
    "id generation private_chat_id message_id? kind cart_id? revision payload_enc status expires_at",
  checkout_attempts:
    "id approval_id recovery_enc generation started_at status provider_order_id? resolved_at? resolution?",
  orders:
    "id provider_order_id vendor_id vendor_name cart_snapshot_enc currency total_minor payment_status fulfillment_status tracker_chat_id? tracker_message_id? is_terminal created_at",
  conversation_sessions:
    "revision active_address_id? active_vendor_id? active_cart_id? menu_state_enc? ai_history_enc? updated_at",
  checkout_guards: "attempt_id",
};
export type Table = keyof typeof schema;
export const tables = Object.keys(schema) as Table[];
export function columns(t: Table) {
  return schema[t].replaceAll("?", "").split(" ");
}
export function primary(t: Table) {
  return ["conversation_sessions", "checkout_guards"].includes(t)
    ? owner
    : columns(t)[0]!;
}
function ddl(t: Table, mysql: boolean) {
  const fields = schema[t].split(" ");
  if (t !== "channel_users") fields.push(...owner.split(","));
  const defs = fields.map((field) => {
    const name = field.replace("?", "");
    const type = /_enc$|^(redirect_uri|scopes)$/.test(name)
      ? mysql
        ? "LONGTEXT"
        : "TEXT"
      : /_at$|^(revision|total_minor|is_terminal|ai_enabled|refresh_in_progress)$/.test(
            name,
          )
        ? "BIGINT"
        : "VARCHAR(128)";
    return name + " " + type + (field.endsWith("?") ? "" : " NOT NULL");
  });
  defs.push("PRIMARY KEY (" + primary(t) + ")");
  if (t === "channel_users") defs.push("UNIQUE(channel,external_user_id)");
  else
    defs.push(
      "FOREIGN KEY(user_id) REFERENCES channel_users(id) ON DELETE RESTRICT",
    );
  if (t === "oauth_tokens") defs.push("UNIQUE(" + owner + ")");
  if (t === "orders")
    defs.push("UNIQUE(provider,environment,provider_order_id)");
  if (t === "checkout_attempts")
    defs.push("UNIQUE(approval_id)", "UNIQUE(id," + owner + ")");
  if (t === "checkout_guards")
    defs.push(
      "FOREIGN KEY(attempt_id," +
        owner +
        ") REFERENCES checkout_attempts(id," +
        owner +
        ") ON DELETE RESTRICT",
    );
  return (
    "CREATE TABLE " +
    t +
    " (" +
    defs.join(",") +
    ")" +
    (mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin" : "")
  );
}
export async function migrate(q: Query, db: Config["DATABASE_TYPE"]) {
  const mysql = db === "mysql";
  await q(
    "CREATE TABLE IF NOT EXISTS migration_log (version INTEGER PRIMARY KEY, digest VARCHAR(64) NOT NULL)",
  );
  const journal = (
    await q("SELECT version,digest FROM migration_log ORDER BY version")
  ).rows;
  if (journal.length > tables.length) throw Error("Unsupported schema");
  for (const [i, t] of tables.entries()) {
    const sql = ddl(t, mysql);
    const hash = createHash("sha256").update(sql).digest("hex");
    if (journal[i]) {
      if (Number(journal[i].version) !== i + 1 || journal[i].digest !== hash)
        throw Error("Migration conflict");
      continue;
    }
    if (mysql) {
      // Compare server-normalized definitions, including constraints, after an implicit commit.
      const exists = await q(
        "SELECT 1 FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?",
        [t],
      );
      if (!exists.rows.length) await q(sql);
      else {
        const probe = "delvry_probe_" + t;
        await q(sql.replace("CREATE TABLE " + t, "CREATE TABLE " + probe));
        try {
          const definition = async (name: string) =>
            String(
              (await q("SHOW CREATE TABLE " + name)).rows[0]?.["Create Table"],
            ).replaceAll(probe, t);
          if ((await definition(t)) !== (await definition(probe)))
            throw Error("Migration conflict");
        } finally {
          await q("DROP TABLE " + probe);
        }
      }
    } else await q(sql);
    await q("INSERT INTO migration_log(version,digest) VALUES (?,?)", [
      i + 1,
      hash,
    ]);
  }
}
