import type { oauth } from "../auth/oauth.js";
import { z } from "zod";

const cartLine = z.object({
  item_id: z.number().int().positive(),
  type: z.literal("menu"),
  quantity: z.number().int().positive(),
  menu_group_id: z.null().optional(),
  pack_reference: z.string().nullish(),
  name: z.string().optional(),
  price_per_quantity: z.number().int().nonnegative().optional(),
  modifiers: z.array(z.unknown()).optional(),
});

export function normalizeCart(value: unknown) {
  if (!value || typeof value !== "object" || !("cart_items" in value))
    return value;
  const lines = z.array(cartLine).parse(value.cart_items);
  if (!lines.length) {
    if ("items" in value) throw Error("Ambiguous cart");
    return null;
  }
  const raw = z
    .object({
      id: z.union([z.number().int().positive(), z.string().min(1)]),
      vendor_id: z.number().int().positive(),
      address_id: z.number().int().positive(),
      total_price: z.number().int().nonnegative(),
      currency: z.string(),
      customer_vendor_note: z.string().nullish(),
      customer_delivery_note: z.string().nullish(),
    })
    .parse(value);
  return {
    cart_id: raw.id,
    vendor_id: raw.vendor_id,
    address_id: raw.address_id,
    currency: raw.currency,
    total: raw.total_price,
    customer_vendor_note: raw.customer_vendor_note ?? undefined,
    customer_delivery_note: raw.customer_delivery_note ?? undefined,
    items: lines.map(({ price_per_quantity, pack_reference, ...line }) => ({
      ...line,
      name: line.name?.trim().replace(/\s+/g, " "),
      pack_reference: pack_reference ?? undefined,
      price: price_per_quantity,
    })),
  };
}
const permissions = {
  get_saved_addresses: "addresses:read",
  search_addresses: "addresses:write",
  resolve_address: "addresses:write",
  save_address: "addresses:write",
  search_restaurants: "catalog:read",
  get_restaurant_menu: "catalog:read",
  discover_vouchers: "catalog:read",
  get_cart: "cart:write",
  create_cart: "cart:write",
  update_cart: "cart:write",
  get_payment_options: "checkout:write",
  get_voucher_balances: "checkout:write",
  claim_voucher: "checkout:write",
  prepare_checkout: "checkout:write",
  confirm_checkout: "checkout:write",
  get_checkout_status: "checkout:write",
  get_order_status: "orders:read",
  get_order_timeline: "orders:read",
} as const;
export type Tool = keyof typeof permissions;
export type Args = Record<string, unknown>;
export type Call = (tool: Tool, args: Args) => Promise<unknown>;
export type Provider = <T>(
  id: string,
  job: (generation: string, call: Call) => Promise<T>,
) => Promise<T>;
export function chowdeck(auth: ReturnType<typeof oauth>): Provider {
  return (id, job) =>
    auth.connection(id, (mcp, scopes, generation) =>
      job(generation, async (name, args) => {
        if (!scopes.split(" ").includes(permissions[name]))
          throw Error("Scope unavailable");
        const result = await mcp.call(name, args);
        return name === "get_cart" ? normalizeCart(result) : result;
      }),
    );
}
