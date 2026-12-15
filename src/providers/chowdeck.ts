import type { oauth } from "../auth/oauth.js";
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
        return mcp.call(name, args);
      }),
    );
}
