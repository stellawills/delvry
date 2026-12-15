import { expect } from "vitest";
import { HttpFailure } from "../src/mcp/client.js";
import { ordering, type Storage } from "../src/core/ordering.js";
import { tracker } from "../src/core/tracker.js";
import type { Provider, Call } from "../src/providers/chowdeck.js";
import type { Config } from "../src/storage/types.js";
import { openStorage } from "../src/storage/factory.js";
import { spawnSync } from "node:child_process";

const owner = {
  user_id: "tg-321",
  provider: "chowdeck",
  environment: "sandbox",
} as const;
const ctx = { sender: "321", chat: "321", private: true };
export async function orderChecks(db: Storage) {
  let clock = Date.now(),
    generation = "g",
    calls = 0,
    paid = false,
    timeout = false,
    reads = 0;
  const cart = {
    cart_id: 5,
    address_id: 6,
    vendor_id: 7,
    vendor_name: "Rice",
    items: [{ quantity: 1 }],
  };
  const call: Call = async (name, args) => {
    switch (name) {
      case "prepare_checkout":
        return {
          checkout_id: 90,
          expires_at: new Date(clock + 60000).toISOString(),
          quote: {
            currency: "NGN",
            fingerprint: "a".repeat(64),
            amounts: { total: 100000 },
          },
          payment: { label: "Wallet" },
        };
      case "get_cart":
        return { ...cart, updated_at: clock++, eta: clock };
      case "confirm_checkout":
        calls++;
        expect(args).toEqual({
          checkout_id: 90,
          fingerprint: "a".repeat(64),
          confirmed: true,
        });
        if (timeout) throw Error("connection lost");
        return { order_id: 41 };
      case "get_checkout_status":
        reads++;
        return paid
          ? { payment_status: "paid", time_payment_confirmed: "now" }
          : { payment_status: "pending" };
      case "get_order_status":
        return {
          status: "preparing",
          delivery_pin: "987654",
          order_id: args.order_id,
          checkout_id: args.order_id === "ORD-42" ? 90 : undefined,
          total: 100000,
          currency: "NGN",
          vendor_id: 7,
        };
      case "get_saved_addresses":
        return [];
      case "save_address":
        expect(args.confirmed).toBe(true);
        expect(args.street).toBe("abc");
        return "saved";
      case "get_order_timeline":
        return [{ time: null }, { time: "now" }];
      default:
        throw Error("Unexpected tool");
    }
  };
  let tail = Promise.resolve();
  const provider: Provider = (_, job) => {
    const result = tail.then(() => job(generation, call));
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  };
  const service = ordering(db, provider, "sandbox", () => clock);
  const api = service(ctx);
  await db.transaction(owner, async (r) => {
    await r.insert("channel_users", {
      channel: "telegram",
      external_user_id: "321",
      created_at: clock,
      ai_enabled: 0,
    });
    await r.insert("oauth_tokens", {
      generation,
      access_token_enc: "token",
      scopes: "test",
      access_expires_at: clock + 1,
      refresh_in_progress: 0,
      updated_at: clock,
    });
  });
  let card = { ref: "", kind: "checkout" as const };
  async function quote() {
    await api.prepare(7, {}, async (c) => {
      card = { ...card, ref: c.ref };
      return "22";
    });
    return card;
  }
  const confirm = (c = card) => api.act(c, "22", true);
  expect(() => service({ ...ctx, private: false })).toThrow();
  expect(() => service({ ...ctx, forwarded: true })).toThrow();
  const old = await quote();
  await expect(
    service({ sender: "322", chat: "322", private: true }).act(old, "22", true),
  ).rejects.toThrow();
  await expect(
    ordering(db, provider, "production")(ctx).act(old, "22", true),
  ).rejects.toThrow();
  await expect(api.act(old, "33", true)).rejects.toThrow();
  await quote();
  await expect(confirm(old)).rejects.toThrow();
  await api.act(card, "22", false);
  await expect(confirm()).rejects.toThrow();
  await quote();
  clock += 61000;
  await expect(confirm()).rejects.toThrow();
  await quote();
  cart.items[0]!.quantity++;
  await expect(confirm()).rejects.toThrow();
  await quote();
  const race = await Promise.allSettled([api.invalidate(), confirm()]);
  expect(race[1]?.status).toBe("rejected");
  await expect(
    api.prepare(7, {}, async () => {
      throw Error("send failed");
    }),
  ).rejects.toThrow();
  await api.address(
    {
      street: "abc",
      pretty_name: "Home",
      city: "Lagos",
      state: "Lagos",
      country: "Nigeria",
      latitude: 6,
      longitude: 3,
    },
    async (c) => {
      card.ref = c.ref;
      return "22";
    },
  );
  const save = () => api.act({ kind: "address", ref: card.ref }, "22", true);
  expect(await save()).toBe("saved");
  await expect(save()).rejects.toThrow();
  expect(calls).toBe(0);
  await quote();
  const taps = await Promise.allSettled([confirm(), confirm()]);
  expect(taps.filter((t) => t.status === "fulfilled")).toHaveLength(1);
  expect(calls).toBe(1);
  const tick = tracker(db, service, () => clock);
  const orders = () => db.transaction(owner, (r) => r.list("orders"));
  await tick();
  await tick();
  expect(reads).toBe(1);
  expect((await orders())[0]?.payment_status).toBe("pending");
  paid = true;
  clock += 15000;
  await tick();
  expect((await orders())[0]?.payment_status).toBe("paid");
  expect(JSON.stringify(await orders())).not.toContain("987654");
  for (const reason of ["mismatch", "revoked"]) {
    let probes = 0;
    const alerts: string[] = [];
    const isolated = ordering(
      db,
      async (_, job) => {
        probes++;
        if (reason === "revoked") throw new HttpFailure(401);
        return job("different", call);
      },
      "sandbox",
      () => clock,
    );
    const poll = tracker(
      db,
      isolated,
      () => clock,
      undefined,
      async (_, why) => {
        alerts.push(why);
      },
    );
    await poll();
    clock += 360000;
    await poll();
    expect(probes).toBe(1);
    expect(alerts).toEqual([reason]);
  }
  clock += 86400001;
  await tick();
  expect(reads).toBe(2);
  expect(
    (await api.track(String((await orders())[0]?.id), true)).timeline,
  ).toEqual([{ time: "now" }]);
  timeout = true;
  await quote();
  await expect(confirm()).rejects.toThrow();
  const unknown = await api.unresolved();
  expect(unknown?.status).toBe("uncertain");
  await db.transaction(owner, async (r) => {
    await r.remove("oauth_tokens");
    await r.remove("conversation_sessions");
    await r.remove("pending_approvals");
  });
  generation = "relinked";
  await expect(quote()).rejects.toThrow();
  await expect(api.resolve(unknown!.attempt, { order: 11 })).rejects.toThrow();
  await expect(api.resolve(unknown!.attempt, { order: "0" })).rejects.toThrow();
  expect((await api.unresolved())?.attempt).toBe(unknown!.attempt);
  await api.resolve(unknown!.attempt, { order: "ORD-42" });
  expect((await orders()).length).toBe(2);
  await quote();
  await expect(confirm()).rejects.toThrow();
  await db.maintainOrders(false, clock + 31 * 86400000);
  expect(await api.unresolved()).toBeDefined();
  expect(
    await db.transaction(owner, (r) => r.list("conversation_sessions")),
  ).toHaveLength(0);
  const offline = ordering(
    db,
    async () => {
      throw Error("Login required");
    },
    "sandbox",
  )(ctx);
  await offline.resolve((await api.unresolved())!.attempt, {
    checkedNoOrder: true,
    acceptDuplicateRisk: true,
  });
  expect(await api.unresolved()).toBeUndefined();
  expect(calls).toBe(3);
}
export async function crashes(cfg: Config) {
  for (const point of ["before", "accepted", "commit"]) {
    const child = spawnSync(
      process.execPath,
      ["--import", "tsx", "tests/crash.ts", point],
      {
        encoding: "utf8",
        env: { ...process.env, TEST_CFG: JSON.stringify(cfg) },
        timeout: 10000,
      },
    );
    expect(child.status, child.stderr).toBe(77);
    expect(child.stdout.trim()).toBe(point === "before" ? "" : "accepted");
    const db = await openStorage(cfg);
    try {
      await db.maintainOrders(true);
      const api = ordering(
        db,
        (_, job) =>
          job("new", async () => {
            throw Error("unexpected replay");
          }),
        "sandbox",
      )(ctx);
      expect((await api.unresolved())?.status).toBe("uncertain");
      await expect(api.prepare(7, {}, async () => "1")).rejects.toThrow(
        "Action unavailable",
      );
      await api.resolve((await api.unresolved())!.attempt, {
        checkedNoOrder: true,
        acceptDuplicateRisk: true,
      });
    } finally {
      await db.close();
    }
  }
}
