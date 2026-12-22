import type { Storage, ordering } from "./ordering.js";
import { HttpFailure } from "../mcp/client.js";
import { LoginRequired } from "../auth/oauth.js";
import { OrderAccountMismatch } from "./ordering.js";
import type { ProviderEnvironment, ProviderId } from "../providers/types.js";

type Orders = ReturnType<typeof ordering>;

export function tracker(
  db: Storage,
  orders: Orders | ReadonlyMap<ProviderId, Orders>,
  now = Date.now,
  publish?: (
    user: string,
    key: string,
    message: number,
    state: Awaited<ReturnType<ReturnType<Orders>["track"]>>,
    provider?: ProviderId,
    environment?: ProviderEnvironment,
  ) => Promise<void>,
  notify?: (
    user: string,
    reason: "revoked" | "mismatch",
    provider?: ProviderId,
  ) => Promise<void>,
) {
  const notified = new Set<string>();
  const paused = new Set<string>();
  const schedule = new Map<string, { due: number; failures: number }>();
  let busy = false;
  const resolveOrders = (provider: ProviderId): Orders | undefined => {
    if ("provider" in orders) {
      return orders.provider.id === provider ? orders : undefined;
    }
    return orders.get(provider);
  };
  return async function tick() {
    if (busy) return;
    busy = true;
    try {
      const rows = await db.tracking();
      const active = new Set<string>();
      const sessions = new Set<string>();
      for (const row of rows) {
        const provider = String(row.provider ?? "chowdeck");
        const service = resolveOrders(provider);
        if (!service || !service.provider.capabilities.tracking) continue;
        const rowEnv =
          row.environment === "production" || row.environment === "sandbox"
            ? row.environment
            : service.environment;
        if (service.environment !== rowEnv) continue;
        const key = String(row.id),
          user = String(row.user_id).slice(3);
        if (now() - Number(row.created_at) >= 86400000) continue;
        const session =
          provider + ":" + rowEnv + ":" + user + ":" + row.generation;
        const entry = session + ":" + key;
        sessions.add(session);
        active.add(entry);
        if (paused.has(session)) continue;
        const current = schedule.get(entry);
        if (current && current.due > now()) continue;
        try {
          const state = await service({
            sender: user,
            chat: user,
            private: true,
          }).track(key, !!publish && !!row.tracker_message_id);
          if (
            publish &&
            row.tracker_message_id &&
            row.tracker_chat_id === user
          ) {
            await publish(
              user,
              key,
              Number(row.tracker_message_id),
              state,
              provider,
              rowEnv,
            );
          }
          schedule.set(entry, {
            due: now() + (state.payment_status === "pending" ? 15000 : 60000),
            failures: 0,
          });
        } catch (error) {
          const mismatch = error instanceof OrderAccountMismatch;
          if (
            mismatch ||
            error instanceof LoginRequired ||
            (error instanceof HttpFailure && error.status === 401)
          ) {
            if (mismatch) schedule.set(entry, { due: Infinity, failures: 0 });
            else paused.add(session);
            if (!notified.has(session)) {
              notified.add(session);
              await notify?.(
                user,
                mismatch ? "mismatch" : "revoked",
                provider,
              ).catch(() => {});
            }
            continue;
          }
          const failures = Math.min(6, (current?.failures ?? 0) + 1);
          const delay = Math.max(
            error instanceof HttpFailure ? error.retryAfter : 0,
            Math.min(300000, 5000 * 2 ** failures) + Math.random() * 2000,
          );
          schedule.set(entry, { due: now() + delay, failures });
        }
      }
      for (const key of schedule.keys())
        if (!active.has(key)) schedule.delete(key);
      for (const key of notified)
        if (!sessions.has(key)) {
          notified.delete(key);
          paused.delete(key);
        }
    } finally {
      busy = false;
    }
  };
}
