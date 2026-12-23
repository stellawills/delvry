import { randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { openStorage } from "../storage/factory.js";
import type { Owner } from "../storage/types.js";
import {
  FAIL_SAFE_LIVE_POLICY,
  FULL_CAPABILITIES,
  entityIdSchema,
  type Args,
  type Call,
  type DeliveryProvider,
  type EntityId,
  type OrderIdFormat,
  type ProviderCapabilities,
  type ProviderLivePolicy,
  type ProviderMeta,
  type ProviderRunner,
} from "../providers/types.js";
import { DEFAULT_CURRENCIES, money } from "./currency.js";

export type Storage = Awaited<ReturnType<typeof openStorage>>;
type Repo = Parameters<Parameters<Storage["transaction"]>[1]>[0];
const id = entityIdSchema;
function recoveryId(
  value: string | number,
  format: OrderIdFormat = "auto",
): EntityId {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value <= 0)
      throw Error("Invalid order ID");
    return format === "string" ? String(value) : value;
  }
  const raw = z.string().trim().min(1).max(128).parse(value);
  if (/[\r\n\0]/.test(raw)) throw Error("Invalid order ID");
  if (format === "string") {
    if (/^0+$/.test(raw)) throw Error("Invalid order ID");
    return raw;
  }
  if (/^0+$/.test(raw) || /^[+-]\d+$/.test(raw))
    throw Error("Invalid order ID");
  const isSafeNumeric =
    /^[1-9]\d*$/.test(raw) &&
    Number.isSafeInteger(Number(raw)) &&
    String(Number(raw)) === raw;
  if (format === "number") {
    if (!isSafeNumeric) throw Error("Invalid order ID");
    return Number(raw);
  }
  return isSafeNumeric ? Number(raw) : raw;
}
function cartTerms(value: unknown) {
  const parsed = cartSchema.safeParse(value);
  if (!parsed.success) return null;
  const terms = { ...parsed.data };
  delete terms.updated_at;
  delete terms.eta;
  return JSON.parse(JSON.stringify(terms)) as Record<string, unknown>;
}
export class OrderAccountMismatch extends Error {}
const amount = z.number().int().nonnegative();
const textField = z.string().trim().min(1).max(255);
const addressFields = z.object({
  street: textField,
  pretty_name: textField,
  city: textField,
  state: textField,
  country: textField,
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  house_number: textField.optional(),
  floor: textField.optional(),
  direction: textField.optional(),
  tag: textField.max(100).optional(),
});
function safeSnapshot(value: unknown) {
  return JSON.stringify(value, (key, item) => {
    if (
      /^(delivery_pin|security_answer|access_token|refresh_token|authorization)$/i.test(
        key,
      )
    )
      throw Error("Sensitive snapshot field");
    return item;
  });
}
const cartSchema = z
  .object({
    cart_id: id,
    vendor_id: id,
    vendor_name: z.string().optional(),
    address_id: id,
    items: z
      .array(z.object({ quantity: z.number().int().positive() }).passthrough())
      .min(1),
  })
  .passthrough();
const quoteSchema = z.object({
  checkout_id: id,
  expires_at: z.iso.datetime({ offset: true }),
  quote: z.object({
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/i),
    currency: z.string(),
    amounts: z.object({ total: amount }).catchall(z.number().int()),
  }),
  payment: z.object({ label: z.string().min(1) }),
});
const checkout = z.object({
  cart: cartSchema,
  prepared: quoteSchema,
  vendorName: z.string().optional(),
});
type Snapshot = z.infer<typeof checkout>;
type Card = {
  kind: "checkout" | "address";
  ref: string;
  expires: number;
  details: Args;
};
type Deliver = (card: Card) => Promise<string>;
type Context = {
  sender: string;
  chat: string;
  private: boolean;
  forwarded?: boolean;
};
const ensure = (ok: unknown) => {
  if (!ok) throw Error("Action unavailable");
};
const ref = () => randomBytes(16).toString("base64url");
const readTools = [
  "get_saved_addresses",
  "search_addresses",
  "resolve_address",
  "search_restaurants",
  "get_restaurant_menu",
  "discover_vouchers",
  "get_cart",
  "get_voucher_balances",
  "get_payment_options",
] as const;

type ReadTool = (typeof readTools)[number];

const readToolCapabilities: Record<ReadTool, keyof ProviderCapabilities> = {
  get_saved_addresses: "addresses",
  search_addresses: "addressWrite",
  resolve_address: "addressWrite",
  search_restaurants: "search",
  get_restaurant_menu: "menu",
  discover_vouchers: "vouchers",
  get_cart: "cart",
  get_voucher_balances: "vouchers",
  get_payment_options: "checkout",
};

type LiveGate = Exclude<
  keyof ProviderLivePolicy,
  "cartWriteScope" | "checkoutScope" | "allowBackgroundTracking"
>;

const readToolLiveGate: Partial<Record<ReadTool, LiveGate>> = {
  search_addresses: "allowAddressWrites",
  resolve_address: "allowAddressWrites",
  discover_vouchers: "allowVoucherDiscovery",
  get_cart: "allowCartWrites",
  get_voucher_balances: "allowVoucherRedemption",
  get_payment_options: "allowCheckoutPreview",
};

function normalizeProvider(
  provider: DeliveryProvider | ProviderRunner,
): DeliveryProvider {
  if (typeof provider !== "function") {
    return {
      ...provider,
      livePolicy: provider.livePolicy ?? FAIL_SAFE_LIVE_POLICY,
      orderIdFormat:
        provider.orderIdFormat ??
        (provider.id === "chowdeck" ? "auto" : "string"),
    };
  }
  return {
    id: "chowdeck",
    displayName: "Chowdeck",
    capabilities: FULL_CAPABILITIES,
    supportedCurrencies: DEFAULT_CURRENCIES,
    orderIdFormat: "auto",
    run: provider,
  };
}

export function ordering(
  db: Storage,
  provider: DeliveryProvider | ProviderRunner,
  environment: Owner["environment"],
  now = Date.now,
) {
  const resolved = normalizeProvider(provider);
  const orderIdFormat = resolved.orderIdFormat ?? "string";
  const meta: ProviderMeta = {
    id: resolved.id,
    displayName: resolved.displayName,
    capabilities: resolved.capabilities,
    supportedCurrencies: resolved.supportedCurrencies,
    livePolicy: resolved.livePolicy,
    staticSessionGeneration: resolved.staticSessionGeneration,
    orderIdFormat,
  };
  const requireCapability = (cap: keyof ProviderCapabilities) => {
    if (!resolved.capabilities[cap])
      throw Error(`${resolved.displayName} does not support ${cap}`);
  };
  const requireLiveAllowed = (gate: LiveGate) => {
    if (environment !== "production") return;
    if (resolved.livePolicy) {
      const allowed =
        gate === "allowCheckoutPreview"
          ? Boolean(
              resolved.livePolicy.allowCheckout ||
              resolved.livePolicy.allowCheckoutPreview,
            )
          : Boolean(resolved.livePolicy[gate]);
      if (!allowed)
        throw Error(`${resolved.displayName} live policy disables ${gate}`);
      return;
    }
    // Legacy bare Chowdeck test runners never permit live checkout, address saves, or voucher claims.
    if (
      gate === "allowCheckout" ||
      gate === "allowCheckoutPreview" ||
      gate === "allowAddressWrites" ||
      gate === "allowVoucherRedemption"
    )
      throw Error(`${resolved.displayName} live policy disables ${gate}`);
  };
  function forUser(ctx: Context) {
    const user = ctx.sender;
    ensure(
      ctx.private &&
        !ctx.forwarded &&
        ctx.chat === user &&
        /^[1-9]\d*$/.test(user),
    );
    const owner = {
      user_id: "tg-" + user,
      provider: resolved.id,
      environment,
    } as const;
    const tx = <T>(fn: (r: Repo) => Promise<T>) => db.transaction(owner, fn);
    const run = <T>(job: (generation: string, call: Call) => Promise<T>) =>
      resolved.run(user, job);
    async function invalidate(r: Repo) {
      if (!(await r.list("channel_users")).length) {
        await r.insert("channel_users", {
          channel: "telegram",
          external_user_id: user,
          ai_enabled: 0,
          created_at: now(),
        });
      }
      const [session] = await r.list("conversation_sessions");
      const fields = {
        revision: Number(session?.revision ?? 0) + 1,
        updated_at: now(),
      };
      if (session) await r.update("conversation_sessions", {}, fields);
      else await r.insert("conversation_sessions", fields);
      for (const status of ["draft", "pending"])
        await r.remove("pending_approvals", { status });
      return fields.revision;
    }
    async function change(r: Repo) {
      ensure(!(await r.list("checkout_guards")).length);
      return invalidate(r);
    }
    async function stage(
      generation: string,
      kind: Card["kind"],
      revision: number,
      snapshot: Args,
      details: Args,
      expires: number,
      deliver: Deliver,
      cart_id?: string,
    ) {
      const key = ref();
      ensure(expires > now());
      await tx((r) =>
        r.insert("pending_approvals", {
          id: key,
          generation,
          kind,
          revision,
          private_chat_id: user,
          status: "draft",
          expires_at: expires,
          payload_enc: safeSnapshot(snapshot),
          cart_id: cart_id ?? null,
        }),
      );
      try {
        const message_id = await deliver({ ref: key, kind, details, expires });
        ensure(
          message_id &&
            expires > now() &&
            (await tx((r) =>
              r.update(
                "pending_approvals",
                { id: key, status: "draft" },
                { message_id, status: "pending" },
              ),
            )),
        );
      } catch (e) {
        await tx((r) =>
          r.remove("pending_approvals", { id: key, status: "draft" }),
        );
        throw e;
      }
    }
    async function prepare(
      vendor: EntityId,
      args: Args,
      deliver: Deliver,
      vendorName?: string,
    ) {
      requireCapability("checkout");
      requireLiveAllowed("allowCheckoutPreview");
      return run(async (generation, call) => {
        const revision = await tx(change);
        const cart = cartSchema.parse(
          await call("get_cart", { vendor_id: vendor }),
        );
        ensure(cart.vendor_id === vendor);
        const prepared = quoteSchema.parse(
          await call("prepare_checkout", {
            ...args,
            cart_id: cart.cart_id,
            address_id: cart.address_id,
          }),
        );
        const { currency, amounts } = prepared.quote;
        const total = money(
          amounts.total,
          currency,
          resolved.supportedCurrencies,
        );
        const resolvedVendorName = vendorName?.trim() || undefined;
        await stage(
          generation,
          "checkout",
          revision,
          {
            cart,
            prepared,
            ...(resolvedVendorName ? { vendorName: resolvedVendorName } : {}),
          },
          { cart, amounts, currency, total, payment: prepared.payment.label },
          Math.min(now() + 300000, Date.parse(prepared.expires_at)),
          deliver,
          String(cart.cart_id),
        );
      });
    }
    async function address(resolvedAddress: Args, deliver: Deliver) {
      requireCapability("addressWrite");
      requireLiveAllowed("allowAddressWrites");
      const fields = addressFields.parse(resolvedAddress);
      return run(async (generation, call) => {
        const revision = await tx(change);
        await call("get_saved_addresses", {});
        await stage(
          generation,
          "address",
          revision,
          fields,
          fields,
          now() + 300000,
          deliver,
        );
      });
    }
    async function finish(
      attempt: string,
      s: Snapshot,
      order: string | number,
      generation: string,
    ) {
      const {
        cart,
        prepared: { quote },
      } = s;
      await tx(async (r) => {
        ensure(await r.remove("checkout_guards", { attempt_id: attempt }));
        if (
          await r.remove("checkout_attempts", {
            id: attempt,
            resolution: "delete_requested",
          })
        )
          return;
        await r.insert("orders", {
          id: attempt,
          provider_order_id: String(order),
          vendor_id: String(cart.vendor_id),
          vendor_name:
            cart.vendor_name ??
            s.vendorName ??
            `Vendor #${String(cart.vendor_id)}`,
          cart_snapshot_enc: JSON.stringify({ cart, generation, order }),
          currency: quote.currency,
          total_minor: quote.amounts.total,
          payment_status: "pending",
          fulfillment_status: "unknown",
          is_terminal: 0,
          created_at: now(),
        });
        await r.update(
          "checkout_attempts",
          { id: attempt },
          {
            status: "resolved",
            resolution: "tracked",
            provider_order_id: String(order),
            resolved_at: now(),
            recovery_enc: "{}",
          },
        );
      });
    }
    async function act(
      card: Pick<Card, "kind" | "ref">,
      message_id: string,
      approve: boolean,
    ) {
      requireCapability(card.kind === "checkout" ? "checkout" : "addressWrite");
      if (approve) {
        requireLiveAllowed(
          card.kind === "checkout" ? "allowCheckout" : "allowAddressWrites",
        );
      }
      return run(async (generation, call) => {
        const match = {
          id: card.ref,
          kind: card.kind,
          generation,
          message_id,
          private_chat_id: user,
          status: "pending",
        };
        const [row] = await tx((r) => r.list("pending_approvals", match));
        if (!row || Number(row.expires_at) <= now())
          throw Error("Expired or invalid approval");
        if (!approve) {
          ensure(await tx((r) => r.remove("pending_approvals", match)));
          return;
        }
        const payload = JSON.parse(String(row.payload_enc));
        const s =
          card.kind === "checkout" ? checkout.parse(payload) : undefined;
        if (
          s &&
          !isDeepStrictEqual(
            cartTerms(s.cart),
            cartTerms(await call("get_cart", { vendor_id: s.cart.vendor_id })),
          )
        ) {
          await tx(invalidate);
          throw Error("Review updated cart");
        }
        const attempt = randomUUID();
        await tx(async (r) => {
          ensure(
            Number((await r.list("conversation_sessions"))[0]?.revision) ===
              Number(row.revision),
          );
          ensure(
            Number(row.expires_at) > now() &&
              (await r.update("pending_approvals", match, {
                status: "executing",
              })),
          );
          if (s) {
            await r.insert("checkout_attempts", {
              id: attempt,
              approval_id: card.ref,
              generation,
              started_at: now(),
              status: "executing",
              recovery_enc: String(row.payload_enc),
            });
            await r.insert("checkout_guards", { attempt_id: attempt });
          }
        });
        if (!s) {
          try {
            return await call("save_address", {
              ...addressFields.parse(payload),
              confirmed: true,
            });
          } finally {
            await tx((r) => r.remove("pending_approvals", { id: card.ref }));
          }
        }
        let order: string | number | undefined;
        try {
          await db.verify();
          ensure(Number(row.expires_at) > now());
          const result = await call("confirm_checkout", {
            checkout_id: s.prepared.checkout_id,
            fingerprint: s.prepared.quote.fingerprint,
            confirmed: true,
          });
          order = z.object({ order_id: id }).parse(result).order_id;
          await finish(attempt, s, order, generation);
          return order;
        } catch {
          await tx((r) =>
            r.update(
              "checkout_attempts",
              { id: attempt, status: "executing" },
              {
                status: "uncertain",
                provider_order_id: order === undefined ? null : String(order),
              },
            ),
          );
          throw Error(
            `Outcome unknown. Check ${resolved.displayName} before ordering again.`,
          );
        }
      });
    }
    async function unresolved() {
      return tx(async (r) => {
        const [guard] = await r.list("checkout_guards");
        if (!guard) return;
        const [a] = await r.list("checkout_attempts", {
          id: String(guard.attempt_id),
        });
        if (!a) throw Error("Missing attempt");
        return {
          attempt: String(a.id),
          order: a.provider_order_id,
          status: a.status,
          warning:
            "Check order history or support. A second order could charge you twice.",
        };
      });
    }
    async function resolve(
      attempt: string,
      decision:
        | { order: string | number }
        | { checkedNoOrder: true; acceptDuplicateRisk: true },
    ) {
      if (!("order" in decision)) {
        // Local resolution must remain available after logout or account deletion.
        return tx(async (r) => {
          const [a] = await r.list("checkout_attempts", {
            id: attempt,
            status: "uncertain",
          });
          ensure(
            a &&
              a.provider_order_id === null &&
              decision.checkedNoOrder === true &&
              decision.acceptDuplicateRisk === true,
          );
          ensure(await r.remove("checkout_guards", { attempt_id: attempt }));
          if (a?.resolution === "delete_requested") {
            await r.remove("checkout_attempts", { id: attempt });
            if (
              !(await r.list("oauth_tokens")).length &&
              !(await r.list("oauth_states")).length &&
              !(await r.list("pending_oauth_links")).length &&
              !(await r.hasOtherProviderRows())
            )
              await r.remove("channel_users");
            return;
          }
          await r.update(
            "checkout_attempts",
            { id: attempt },
            {
              status: "resolved",
              resolution: "owner_reported_no_order",
              resolved_at: now(),
              recovery_enc: "{}",
            },
          );
        });
      }
      const order = recoveryId(decision.order, orderIdFormat);
      return run(async (generation, call) => {
        const [a] = await tx((r) =>
          r.list("checkout_attempts", { id: attempt, status: "uncertain" }),
        );
        if (!a) throw Error("Missing attempt");
        const s = checkout.parse(JSON.parse(String(a.recovery_enc)));
        const remote = z
          .object({
            order_id: id,
            vendor_id: id,
            total: amount,
            currency: z.string(),
            checkout_id: id.optional(),
          })
          .parse(await call("get_order_status", { order_id: order }));
        const idMatches =
          orderIdFormat === "auto"
            ? String(remote.order_id) === String(order)
            : remote.order_id === order;
        ensure(
          idMatches &&
            remote.vendor_id === s.cart.vendor_id &&
            remote.total === s.prepared.quote.amounts.total &&
            remote.currency === s.prepared.quote.currency,
        );
        ensure(
          a.provider_order_id
            ? String(a.provider_order_id) === String(order)
            : remote.checkout_id === s.prepared.checkout_id,
        );
        await finish(attempt, s, remote.order_id, generation);
      });
    }
    async function edit(tool: "create_cart" | "update_cart", args: Args) {
      requireCapability("cart");
      requireLiveAllowed("allowCartWrites");
      ensure(tool === "create_cart" || tool === "update_cart");
      return run(async (_, call) => {
        await tx(change);
        await call(tool, args);
        return call("get_cart", { vendor_id: args.vendor_id });
      });
    }
    async function voucher(code: string, currency: string, answer?: string) {
      requireCapability("vouchers");
      requireLiveAllowed("allowVoucherRedemption");
      money(0, currency, resolved.supportedCurrencies);
      return run(async (_, call) => {
        await tx(change);
        const balances = await call("get_voucher_balances", { currency });
        ensure(
          Array.isArray(balances) && !balances.some((v) => v.code === code),
        );
        return call("claim_voucher", {
          code,
          currency,
          ...(answer ? { security_answer: answer } : {}),
        });
      });
    }
    async function read(tool: ReadTool, args: Args) {
      ensure(readTools.includes(tool));
      requireCapability(readToolCapabilities[tool]);
      const gate = readToolLiveGate[tool];
      if (gate) requireLiveAllowed(gate);
      return run((_, call) => call(tool, args));
    }
    async function track(key: string, includeTimeline = false) {
      requireCapability("tracking");
      return run(async (generation, call) => {
        const [row] = await tx((r) => r.list("orders", { id: key }));
        if (!row) throw Error("Unknown order");
        const snapshot = JSON.parse(String(row.cart_snapshot_enc));
        if (snapshot.generation !== generation)
          throw new OrderAccountMismatch();
        const args = { order_id: snapshot.order };
        const payment = z
          .object({
            payment_status: z.string(),
            time_payment_confirmed: z.string().nullish(),
          })
          .parse(await call("get_checkout_status", args));
        const order = z
          .object({ status: z.string(), delivery_pin: id.nullish() })
          .parse(await call("get_order_status", args));
        const paid =
          ["paid", "success", "confirmed"].includes(payment.payment_status) &&
          !!payment.time_payment_confirmed;
        const terminal =
          ["cancelled", "canceled"].includes(order.status) ||
          (paid && order.status === "delivered");
        const fields = {
          payment_status: paid
            ? "paid"
            : payment.payment_status === "failed"
              ? "failed"
              : "pending",
          fulfillment_status: order.status,
          is_terminal: Number(terminal),
        };
        await tx((r) =>
          r.update(
            "orders",
            { id: key },
            {
              ...fields,
              ...(terminal
                ? { tracker_chat_id: null, tracker_message_id: null }
                : {}),
            },
          ),
        );
        const timeline = includeTimeline
          ? z
              .array(z.object({ time: z.string().nullable() }).passthrough())
              .parse(await call("get_order_timeline", args))
              .filter((event) => event.time !== null)
          : undefined;
        return { ...fields, pin: order.delivery_pin, timeline };
      });
    }
    return {
      provider: meta,
      prepare,
      address,
      act,
      read,
      edit,
      voucher,
      unresolved,
      resolve,
      track,
      invalidate: () => run(() => tx(invalidate)),
    };
  }
  return Object.assign(forUser, { provider: meta, environment });
}
