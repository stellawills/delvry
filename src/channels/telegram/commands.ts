import { randomBytes } from "node:crypto";
import { z } from "zod";
import { GrammyError, type Bot, type InlineKeyboard } from "grammy";
import type { Storage, ordering } from "../../core/ordering.js";
import type { Config } from "../../storage/types.js";
import {
  FAIL_SAFE_LIVE_POLICY,
  entityIdSchema,
  type Args,
  type EntityId,
  type ProviderCapabilities,
  type ProviderEnvironment,
  type ProviderLivePolicy,
} from "../../providers/types.js";
import { chowdeckLivePolicy } from "../../providers/chowdeck.js";
import { money } from "../../core/currency.js";
import { assistant } from "../../core/ai/agent.js";

type Orders = ReturnType<typeof ordering>;
type Api = ReturnType<Orders>;
async function selectedAddress(api: Api, id?: EntityId) {
  if (id === undefined) return;
  const list = await api.read("get_saved_addresses", {}).catch(() => null);
  return Array.isArray(list)
    ? list.find((entry) => entry?.id === id)
    : undefined;
}
type Card = Parameters<Parameters<Api["address"]>[1]>[0];
type Model = { kind: string; data: unknown };
type Output = { text: string; reply_markup?: InlineKeyboard };
const identifier = entityIdSchema;
const item = z.object({
  item_id: identifier,
  type: z.literal("menu").default("menu"),
  quantity: z.number().int().min(0).max(50),
  pack_reference: z.string().min(1).max(100).optional(),
  modifiers: z
    .array(
      z.object({
        id: identifier,
        menu_group_id: identifier,
        quantity: z.number().int().min(1).max(50),
      }),
    )
    .max(30)
    .optional(),
});
const cart = z.object({
  vendor_id: identifier,
  address_id: identifier,
  items: z.array(item).max(100),
  currency: z.string(),
  total: z.number().int().nonnegative(),
  customer_vendor_note: z.string().max(500).optional(),
  customer_delivery_note: z.string().max(500).optional(),
});
type Item = z.input<typeof item>;
export type Action =
  | { type: "selectAddress" | "vendor" | "category"; id: EntityId }
  | { type: "page"; page: number }
  | { type: "menuPage"; page: number; category?: EntityId }
  | { type: "resolve"; place_id: string }
  | { type: "address"; fields: Args }
  | { type: "add"; item: Item }
  | { type: "quantity"; index: number; quantity: number }
  | {
      type: "prompt";
      field:
        "address" | "vendorNote" | "deliveryNote" | "order" | "tip" | "search";
    }
  | { type: "claim"; code: string; question?: string }
  | { type: "apply"; codes: string[] }
  | {
      type: "payment";
      method: "wallet" | "card";
      card?: EntityId;
      split?: boolean;
    }
  | { type: "approve" | "cancel" | "erase" | "checkedNoOrder" }
  | { type: "reorder" | "track"; key: string }
  | { type: "back" }
  | { type: "command"; name: Command; input?: string };
function amountFromText(input: string) {
  valid(/^\d+$/.test(input));
  return z.number().int().nonnegative().parse(Number(input));
}
const commands = [
  "home",
  "menu",
  "address",
  "search",
  "cart",
  "vouchers",
  "checkout",
  "track",
  "reorder",
  "delete_data",
  "ai",
] as const;
type Command = (typeof commands)[number];
export type RenderContext = {
  readonly providerName?: string;
  readonly capabilities?: ProviderCapabilities;
  readonly supportedCurrencies?: ReadonlySet<string>;
  readonly environment?: ProviderEnvironment;
  readonly livePolicy?: ProviderLivePolicy;
};
export type Renderer = (
  model: Model,
  bind: (action: Action) => string,
  context?: RenderContext,
) => Output;
type Binding = {
  resumeSearch?: string;
  generation: string;
  message: number;
  expires: number;
  actions: Map<string, Action>;
  card?: Card;
  attempt?: string;
  cart?: unknown;
};
type State = {
  address?: EntityId;
  vendor?: EntityId;
  vendorName?: string;
  query?: string;
  codes?: string[];
  tip?: number;
  session?: string;
};
const token = () => randomBytes(16).toString("base64url");
const valid = (ok: unknown) => {
  if (!ok) throw Error("Invalid selection");
};
export function registerOrdering(
  bot: Bot,
  cfg: Config,
  db: Storage,
  orders: Orders,
  logout: (id: string, erase: boolean) => Promise<void>,
  render: Renderer,
  request = fetch,
) {
  const provider = orders.provider;
  const environment = orders.environment;
  const livePolicy: ProviderLivePolicy =
    provider.livePolicy ??
    (provider.id === "chowdeck"
      ? chowdeckLivePolicy(cfg)
      : FAIL_SAFE_LIVE_POLICY);
  const renderContext: RenderContext = {
    providerName: provider.displayName,
    capabilities: provider.capabilities,
    supportedCurrencies: provider.supportedCurrencies,
    environment,
    livePolicy,
  };
  const ai = assistant(cfg, request, Date.now, {
    allowedCurrencies: provider.supportedCurrencies,
  });
  const destination = JSON.stringify(ai.destination);
  const disclosures = new Map<
    string,
    { generation: string; expires: number }
  >();
  type NavEntry = { kind: string; action: Action };
  const nav = new Map<
    string,
    { generation: string; current?: NavEntry; stack: NavEntry[] }
  >();
  const vendorNames = new Map<string, Map<EntityId, string>>();
  const menuCache = new Map<
    string,
    {
      generation: string;
      vendor: EntityId;
      category?: EntityId;
      data: unknown;
      expires: number;
    }
  >();
  const active = new Map<string, Binding>();
  const prompts = new Map<
    string,
    { binding: Binding; field: string; code?: string; replyId?: number }
  >();
  async function removeSearchMessage(user: string, message: number) {
    await bot.api.deleteMessage(user, message).catch(() => {});
  }
  function reset(user: string, clearHistory = false) {
    const replyId = prompts.get(user)?.replyId;
    if (replyId !== undefined) void removeSearchMessage(user, replyId);
    active.delete(user);
    prompts.delete(user);
    if (clearHistory) {
      nav.delete(user);
      menuCache.delete(user);
      vendorNames.delete(user);
    }
  }
  const sweep = () => {
    ai.sweep();
    const now = Date.now();
    for (const [id, entry] of disclosures)
      if (entry.expires <= now) disclosures.delete(id);
    for (const [id, entry] of menuCache)
      if (entry.expires <= now) menuCache.delete(id);
    for (const [user, b] of active) if (b.expires <= now) reset(user);
    if (nav.size > 1000) {
      for (const id of nav.keys()) if (!active.has(id)) nav.delete(id);
    }
    if (vendorNames.size > 1000) {
      for (const id of vendorNames.keys())
        if (!active.has(id)) vendorNames.delete(id);
    }
  };
  function flow(user: string) {
    const api = orders({ sender: user, chat: user, private: true });
    const owner = {
      user_id: "tg-" + user,
      provider: provider.id,
      environment,
    } as const;
    type Repo = Parameters<Parameters<Storage["transaction"]>[1]>[0];
    const tx = <T>(fn: (r: Repo) => Promise<T>) => db.transaction(owner, fn);
    async function state() {
      return tx(async (r) => {
        const [auth] = await r.list("oauth_tokens");
        const [session] = await r.list("conversation_sessions");
        const resolvedGeneration = String(
          auth?.generation ?? provider.staticSessionGeneration ?? "",
        );
        const enabled =
          !!resolvedGeneration &&
          !!destination &&
          session?.ai_history_enc === destination &&
          Number((await r.list("channel_users"))[0]?.ai_enabled) === 1;
        return {
          enabled,
          generation: resolvedGeneration,
          s: JSON.parse(String(session?.menu_state_enc ?? "{}")) as State,
        };
      });
    }
    async function dispatch(
      action: Action | { type: "natural"; text: string },
      source?: Binding,
      input?: string,
      navigatingBack = false,
    ): Promise<unknown> {
      const { generation, s, enabled } = await state();
      if (source)
        valid(source.generation === generation && source.expires > Date.now());
      function viewEntry(kind: string, data: unknown): NavEntry | undefined {
        switch (kind) {
          case "home":
            return { kind, action: { type: "command", name: "home" } };
          case "addresses":
            return { kind, action: { type: "command", name: "address" } };
          case "results": {
            const page =
              data && typeof data === "object" && "page" in data
                ? Number((data as { page?: number }).page ?? 0)
                : 0;
            return s.query
              ? { kind, action: { type: "page", page } }
              : undefined;
          }
          case "menu": {
            const m =
              data && typeof data === "object"
                ? (data as { page?: number; category?: EntityId })
                : undefined;
            const page =
              typeof m?.page === "number" && Number.isSafeInteger(m.page)
                ? m.page
                : 0;
            return s.vendor !== undefined
              ? {
                  kind,
                  action: {
                    type: "menuPage",
                    page,
                    ...(m?.category !== undefined
                      ? { category: m.category }
                      : {}),
                  },
                }
              : undefined;
          }
          case "cart":
            return { kind, action: { type: "command", name: "cart" } };
          case "vouchers":
            return { kind, action: { type: "command", name: "vouchers" } };
          case "payments":
            return { kind, action: { type: "command", name: "checkout" } };
          case "orders":
            return { kind, action: { type: "command", name: "track" } };
          case "history":
            return { kind, action: { type: "command", name: "reorder" } };
          case "ai":
            return { kind, action: { type: "command", name: "ai" } };
          default:
            return undefined;
        }
      }
      function recordNav(kind: string, data: unknown) {
        let entry = nav.get(user);
        if (!entry || entry.generation !== generation) {
          entry = { generation, stack: [] };
          nav.set(user, entry);
        }
        const next = viewEntry(kind, data);
        if (kind === "home") {
          entry.stack = [];
          entry.current = next;
          return;
        }
        if (navigatingBack) {
          entry.current = next;
          return;
        }
        if (!next) {
          if (
            entry.current &&
            entry.stack[entry.stack.length - 1]?.kind !== entry.current.kind
          ) {
            entry.stack.push(entry.current);
            if (entry.stack.length > 20) entry.stack.shift();
          }
          entry.current = undefined;
          return;
        }
        if (entry.current && entry.current.kind !== next.kind) {
          if (
            entry.stack[entry.stack.length - 1]?.kind !== entry.current.kind
          ) {
            entry.stack.push(entry.current);
            if (entry.stack.length > 20) entry.stack.shift();
          }
        }
        entry.current = next;
      }
      async function show(
        kind: string,
        data: unknown,
        card?: Card,
        attempt?: string,
        editMessageId?: number,
      ) {
        const actions = new Map<string, Action>();
        const output = render(
          { kind, data },
          (a) => {
            if (
              (a.type === "erase" && kind !== "delete") ||
              ((a.type === "approve" || a.type === "cancel") && !card) ||
              (a.type === "checkedNoOrder" && kind !== "recovery")
            )
              throw Error("Unexpected action");
            const key = "ord:" + token();
            actions.set(key, structuredClone(a));
            return key;
          },
          renderContext,
        );
        const targetEdit =
          editMessageId ?? (!card && source ? source.message : undefined);
        let messageId: number;
        if (targetEdit !== undefined) {
          try {
            await bot.api.editMessageText(user, targetEdit, output.text, {
              reply_markup: output.reply_markup,
            });
            messageId = targetEdit;
          } catch (error) {
            if (
              error instanceof GrammyError &&
              error.error_code === 400 &&
              error.description.includes("message is not modified")
            ) {
              messageId = targetEdit;
            } else {
              const sent = await bot.api.sendMessage(user, output.text, {
                reply_markup: output.reply_markup,
                protect_content: true,
              });
              messageId = sent.message_id;
            }
          }
        } else {
          const sent = await bot.api.sendMessage(user, output.text, {
            reply_markup: output.reply_markup,
            protect_content: true,
          });
          messageId = sent.message_id;
        }
        const binding = {
          generation,
          message: messageId,
          actions,
          expires: card?.expires ?? Date.now() + 300000,
          card,
          attempt,
          cart: kind === "cart" && data !== null ? cart.parse(data) : undefined,
        };
        active.set(user, binding);
        recordNav(kind, data);
        return binding;
      }
      async function deliver(card: Card) {
        const details =
          card.kind === "checkout" && "cart" in card.details
            ? {
                ...card.details,
                cart: withCartVendorName(card.details.cart),
              }
            : card.details;
        return String(
          (await show(card.kind, { ...details, expires: card.expires }, card))
            .message,
        );
      }
      async function save() {
        await api.invalidate();
        await tx(async (r) => {
          valid(
            await r.update(
              "conversation_sessions",
              {},
              { menu_state_enc: JSON.stringify(s), updated_at: Date.now() },
            ),
          );
        });
      }
      const vendor = () => identifier.parse(s.vendor);
      const address = () => identifier.parse(s.address);
      function withCartVendorName(raw: unknown) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
        const record = raw as Record<string, unknown>;
        const existing =
          typeof record.vendor_name === "string"
            ? record.vendor_name.trim()
            : "";
        if (existing) return raw;
        const parsedId = entityIdSchema.safeParse(record.vendor_id);
        const id = parsedId.success ? parsedId.data : undefined;
        if (id === undefined) return raw;
        const name =
          vendorNames.get(user)?.get(id) ??
          (s.vendor === id ? s.vendorName : undefined);
        return name ? { ...record, vendor_name: name } : raw;
      }
      const displayCart = async () => {
        if (s.vendor === undefined) return null;
        const raw = await api.read("get_cart", { vendor_id: vendor() });
        if (raw === null) return null;
        const c = cart.parse(raw);
        valid(c.vendor_id === vendor() && c.address_id === address());
        money(c.total, c.currency, provider.supportedCurrencies);
        return raw;
      };
      const getCart = async () => {
        const c = cart.nullable().parse(await displayCart());
        if (!c?.items.length) throw Error("Cart is empty");
        return c;
      };
      async function startSearch(query: string) {
        if (s.address === undefined) {
          const addresses = await api.read("get_saved_addresses", {});
          if (!Array.isArray(addresses)) throw Error("Invalid addresses");
          if (addresses.length !== 1) {
            const picker: Binding = await show("addresses", addresses);
            picker.resumeSearch = query;
            return picker;
          }
          s.address = identifier.parse(addresses[0]?.id);
          await save();
        }
        return query ? search(query) : ask("search");
      }
      async function search(query: string, page = 0) {
        const hits = await api.read("search_restaurants", {
          query: z.string().trim().min(1).max(200).parse(query),
          address_id: address(),
        });
        if (!Array.isArray(hits)) throw Error("Invalid search");
        valid(
          Number.isSafeInteger(page) &&
            page >= 0 &&
            (page === 0 || page * 5 < hits.length),
        );
        const names = vendorNames.get(user) ?? new Map<EntityId, string>();
        for (const raw of hits) {
          if (!raw || typeof raw !== "object") continue;
          const r = raw as Record<string, unknown>;
          const parsedId = entityIdSchema.safeParse(r.id ?? r.vendor_id);
          const id = parsedId.success ? parsedId.data : undefined;
          const name =
            typeof r.name === "string"
              ? r.name.trim()
              : typeof r.vendor_name === "string"
                ? r.vendor_name.trim()
                : "";
          if (id !== undefined && name) names.set(id, name);
        }
        vendorNames.set(user, names);
        s.query = query;
        await save();
        await show("results", {
          page,
          total: hits.length,
          results: hits.slice(page * 5, page * 5 + 5),
        });
      }
      async function showMenu(
        page = 0,
        category?: EntityId,
        forceFresh = false,
      ) {
        valid(Number.isSafeInteger(page) && page >= 0);
        const vId = vendor();
        const catId =
          category !== undefined ? identifier.parse(category) : undefined;
        const cached = menuCache.get(user);
        let rawMenu: unknown;
        if (
          !forceFresh &&
          cached &&
          cached.generation === generation &&
          cached.vendor === vId &&
          cached.category === catId &&
          cached.expires > Date.now()
        ) {
          rawMenu = cached.data;
        } else {
          rawMenu = await api.read("get_restaurant_menu", {
            vendor_id: vId,
            ...(catId !== undefined ? { menu_category_id: catId } : {}),
          });
          menuCache.set(user, {
            generation,
            vendor: vId,
            category: catId,
            data: rawMenu,
            expires: Date.now() + 300000,
          });
        }
        const rawMenuRecord =
          rawMenu && typeof rawMenu === "object" && !Array.isArray(rawMenu)
            ? (rawMenu as Record<string, unknown>)
            : undefined;
        const menuVendorName =
          typeof rawMenuRecord?.vendor_name === "string"
            ? rawMenuRecord.vendor_name.trim()
            : typeof rawMenuRecord?.name === "string"
              ? rawMenuRecord.name.trim()
              : "";
        if (menuVendorName) {
          const names = vendorNames.get(user) ?? new Map<EntityId, string>();
          names.set(vId, menuVendorName);
          vendorNames.set(user, names);
          if (s.vendor === vId && s.vendorName !== menuVendorName) {
            s.vendorName = menuVendorName;
            await save();
          }
        }
        return show("menu", {
          menu: rawMenu,
          page,
          category: catId,
          vendorName:
            vendorNames.get(user)?.get(vId) ??
            (s.vendor === vId ? s.vendorName : undefined),
        });
      }
      async function options() {
        const unresolved = await api.unresolved();
        if (unresolved)
          return show("recovery", unresolved, undefined, unresolved.attempt);
        const c = await getCart();
        const amount = c.total + (s.tip ?? 0);
        money(amount, c.currency, provider.supportedCurrencies);
        return show("payments", {
          cart: c,
          tip: s.tip,
          codes: s.codes,
          options: await api.read("get_payment_options", {
            currency: c.currency,
            amount,
          }),
        });
      }
      async function history() {
        return tx(async (r) =>
          (await r.list("orders")).filter(
            (row) =>
              generation &&
              JSON.parse(String(row.cart_snapshot_enc)).generation ===
                generation,
          ),
        );
      }
      async function track() {
        const unknown = await api.unresolved();
        if (unknown)
          return show("recovery", unknown, undefined, unknown.attempt);
        const rows = await history();
        return show(
          "orders",
          rows.map((r) => ({
            key: r.id,
            vendor: r.vendor_name,
            status: r.fulfillment_status,
            payment: r.payment_status,
          })),
        );
      }
      async function edit(items: Item[], notes: Args = {}, create = false) {
        const checked = z.array(item).min(1).max(100).parse(items);
        if (create) valid(checked.every((i) => i.quantity > 0));
        const data = await api.edit(create ? "create_cart" : "update_cart", {
          vendor_id: vendor(),
          address_id: address(),
          items: checked,
          ...notes,
        });
        await show("cart", withCartVendorName(data));
      }
      if (action.type === "back") {
        const entry = nav.get(user);
        const stack =
          entry && entry.generation === generation ? entry.stack : [];
        let target: NavEntry | undefined;
        while (stack.length > 0) {
          const popped = stack.pop();
          if (popped && popped.kind !== entry?.current?.kind) {
            target = popped;
            break;
          }
        }
        if (!target) {
          return dispatch({ type: "command", name: "home" }, source, "", true);
        }
        try {
          return await dispatch(target.action, source, undefined, true);
        } catch {
          return dispatch({ type: "command", name: "home" }, source, "", true);
        }
      }
      if (action.type === "natural") {
        if (!enabled) return;
        if (await api.unresolved()) return track();
        const plan = await ai
          .plan(user, action.text, s.address, api.read)
          .catch(() => null);
        const current = await state();
        if (
          !current.enabled ||
          generation !== current.generation ||
          current.s.address !== s.address
        )
          return;
        if (!plan)
          return show("aiFallback", {
            commands: ["/address", "/search", "/cart", "/checkout"],
          });
        if (s.vendor !== plan.vendor) {
          s.vendor = plan.vendor;
          s.codes = [];
          s.tip = 0;
          await save();
        }
        if (!plan.item) return show("menu", plan.menu);
        const addAction: Action = { type: "add", item: plan.item };
        const blocked = await liveNotice(user, addAction);
        if (blocked) {
          await bot.api.sendMessage(user, blocked, { protect_content: true });
          return show("menu", plan.menu);
        }
        return dispatch(addAction);
      }
      if (action.type === "command") {
        const arg = input ?? action.input ?? "";
        switch (action.name) {
          case "home":
          case "menu":
            return show("home", {
              linked: !!generation,
              address: s.address,
              selectedAddress: generation
                ? await selectedAddress(api, s.address)
                : undefined,
              vendor: s.vendor,
              aiAvailable: !!destination,
              aiEnabled: enabled,
              hasUnresolved: !!(await api.unresolved()),
            });
          case "address":
            if (arg) {
              s.session = token();
              await save();
              return show(
                "suggestions",
                await api.read("search_addresses", {
                  query: z.string().trim().min(1).max(200).parse(arg),
                  session_token: s.session,
                }),
              );
            }
            return show("addresses", await api.read("get_saved_addresses", {}));
          case "search":
            return startSearch(arg);
          case "cart":
            return show("cart", withCartVendorName(await displayCart()));
          case "checkout":
            return options();
          case "vouchers": {
            const { currency } = await getCart();
            return show("vouchers", {
              currency,
              offers: await api.read("discover_vouchers", {
                currency,
                vendor_id: vendor(),
              }),
              balances:
                environment === "production" &&
                !livePolicy.allowVoucherRedemption
                  ? []
                  : await api.read("get_voucher_balances", { currency }),
            });
          }
          case "track":
            return track();
          case "reorder":
            return show(
              "history",
              (await history()).map((r) => ({
                key: r.id,
                vendor: r.vendor_name,
                total: r.total_minor,
                currency: r.currency,
              })),
            );
          case "delete_data":
            return show("delete", { deferred: !!(await api.unresolved()) });
          case "ai": {
            const disclosure = disclosures.get(user);
            const optIn =
              arg === "on" &&
              !!generation &&
              !!destination &&
              disclosure?.generation === generation &&
              disclosure.expires > Date.now();
            if (arg === "off" || optIn) {
              disclosures.delete(user);
              await tx(async (r) => {
                if (!(await r.list("channel_users")).length) {
                  await r.insert("channel_users", {
                    channel: "telegram",
                    external_user_id: user,
                    ai_enabled: 0,
                    created_at: Date.now(),
                  });
                }
                await r.update(
                  "channel_users",
                  {},
                  { ai_enabled: Number(optIn) },
                );
                const fields = {
                  ai_history_enc: optIn ? destination : null,
                  updated_at: Date.now(),
                };
                if ((await r.list("conversation_sessions")).length)
                  await r.update("conversation_sessions", {}, fields);
                else if (optIn)
                  await r.insert("conversation_sessions", {
                    ...fields,
                    revision: 0,
                  });
              });
            }
            if (
              generation &&
              ai.destination &&
              !optIn &&
              !enabled &&
              arg !== "off"
            ) {
              const { model, endpoint } = ai.destination;
              await bot.api.sendMessage(
                user,
                `🔐 AI Disclosure: filtered catalog labels, prices, and food keywords will be sent to ${model} at ${endpoint}. Confirm within 5 minutes using the button below.`,
                {
                  protect_content: true,
                  link_preview_options: { is_disabled: true },
                },
              );
            }
            const sent = await show("ai", {
              available: !!destination,
              linked: !!generation,
              ...ai.destination,
              enabled: arg === "off" ? false : optIn || enabled,
              requiresConsent:
                !!destination && !optIn && !enabled && arg !== "off",
            });
            if (generation && destination && !optIn && arg !== "off")
              disclosures.set(user, { generation, expires: sent.expires });
            return sent;
          }
        }
      }
      async function ask(field: string, code?: string, question?: string) {
        const binding = await show(
          "prompt",
          { field, question },
          undefined,
          source?.attempt,
        );
        // ForceReply cannot share the inline Back keyboard or be added by editing.
        const reply =
          field === "search"
            ? await bot.api
                .sendMessage(user, "🔍 What would you like to eat?", {
                  protect_content: true,
                  reply_markup: {
                    force_reply: true,
                    input_field_placeholder: "Food or restaurant name",
                  },
                })
                .catch(() => undefined)
            : undefined;
        prompts.set(user, { binding, field, code, replyId: reply?.message_id });
      }
      switch (action.type) {
        case "selectAddress": {
          const addresses = await api.read("get_saved_addresses", {});
          const selected =
            Array.isArray(addresses) &&
            addresses.find((a) => a?.id === action.id);
          valid(selected);
          Object.assign(s, {
            address: identifier.parse(action.id),
            vendor: undefined,
            vendorName: undefined,
            codes: [],
            tip: 0,
          });
          await save();
          if (source?.resumeSearch !== undefined)
            return startSearch(source.resumeSearch);
          return show("selected", {
            address: s.address,
            selectedAddress: selected,
          });
        }
        case "resolve":
          return show(
            "resolved",
            await api.read("resolve_address", {
              place_id: action.place_id,
              session_token: s.session,
            }),
          );
        case "address":
          return api.address(action.fields, deliver);
        case "page":
          return search(s.query ?? "", action.page);
        case "menuPage":
          return showMenu(action.page, action.category, false);
        case "vendor":
        case "category": {
          if (action.type === "vendor" && s.vendor !== action.id) {
            s.vendor = identifier.parse(action.id);
            s.vendorName = vendorNames.get(user)?.get(s.vendor);
            s.tip = 0;
            s.codes = [];
            menuCache.delete(user);
            await save();
          }
          return showMenu(
            0,
            action.type === "category"
              ? identifier.parse(action.id)
              : undefined,
            true,
          );
        }
        case "add": {
          const raw = await api.read("get_cart", { vendor_id: vendor() });
          if (raw == null) return edit([action.item], {}, true);
          const c = cart.parse(raw);
          valid(c.address_id === address() && c.vendor_id === vendor());
          const items = [...c.items];
          const same = items.find(
            (entry) =>
              entry.item_id === action.item.item_id &&
              (!action.item.pack_reference ||
                entry.pack_reference === action.item.pack_reference) &&
              JSON.stringify(entry.modifiers ?? []) ===
                JSON.stringify(action.item.modifiers ?? []),
          );
          if (same) same.quantity += action.item.quantity;
          else items.push(item.parse(action.item));
          return edit(items, {
            customer_vendor_note: c.customer_vendor_note,
            customer_delivery_note: c.customer_delivery_note,
          });
        }
        case "quantity": {
          const c = await getCart();
          valid(JSON.stringify(c) === JSON.stringify(source?.cart));
          const entry = c.items[action.index];
          if (!entry) throw Error("Missing item");
          entry.quantity = action.quantity;
          return edit(c.items, {
            customer_vendor_note: c.customer_vendor_note,
            customer_delivery_note: c.customer_delivery_note,
          });
        }
        case "prompt": {
          if (action.field === "search") return startSearch(input ?? "");
          if (!input) return ask(action.field);
          if (action.field === "address")
            return dispatch(
              { type: "command", name: action.field },
              source,
              input,
            );
          if (action.field === "tip") {
            s.tip = amountFromText(input);
            await save();
            return options();
          }
          if (action.field === "order") {
            if (!source?.attempt) throw Error("Missing attempt");
            try {
              await api.resolve(source.attempt, { order: input.trim() });
            } catch (error) {
              const unresolved = await api.unresolved();
              if (!unresolved) throw error;
              return show(
                "recovery",
                {
                  ...unresolved,
                  warning: "Order could not be verified. " + unresolved.warning,
                },
                undefined,
                unresolved.attempt,
              );
            }
            return track();
          }
          const c = await getCart();
          return edit(c.items, {
            customer_vendor_note: c.customer_vendor_note,
            customer_delivery_note: c.customer_delivery_note,
            [action.field === "vendorNote"
              ? "customer_vendor_note"
              : "customer_delivery_note"]: z.string().max(500).parse(input),
          });
        }
        case "claim": {
          if (action.question && !input)
            return ask("answer", action.code, action.question);
          const c = await getCart();
          await api.voucher(action.code, c.currency, input);
          return dispatch({ type: "command", name: "vouchers" }, source);
        }
        case "apply":
          s.codes = z
            .array(z.string().min(1).max(100))
            .max(10)
            .parse(action.codes);
          await save();
          return options();
        case "payment": {
          await getCart();
          const vId = vendor();
          const vName =
            vendorNames.get(user)?.get(vId) ??
            (s.vendor === vId ? s.vendorName : undefined);
          return api.prepare(
            vId,
            {
              payment_method: action.method,
              ...(action.method === "card"
                ? {
                    payment_method_id: identifier.parse(action.card),
                    split_payment_with_wallet: !!action.split,
                  }
                : {}),
              tip: s.tip ?? 0,
              promo_codes: s.codes ?? [],
            },
            deliver,
            vName,
          );
        }
        case "approve":
        case "cancel": {
          if (!source?.card) throw Error("Missing approval");
          try {
            await api.act(
              source.card,
              String(source.message),
              action.type === "approve",
            );
          } catch (e) {
            if (await api.unresolved()) return track();
            throw e;
          }
          if (action.type === "cancel")
            return show("cancelled", {}, undefined, undefined, source.message);
          return source.card.kind === "checkout"
            ? track()
            : dispatch({ type: "command", name: "address" }, source);
        }
        case "track": {
          const details = await api.track(action.key, true);
          const sent = await show("tracking", details);
          if (!details.is_terminal)
            await tx((r) =>
              r.update(
                "orders",
                { id: action.key },
                {
                  tracker_chat_id: user,
                  tracker_message_id: String(sent.message),
                },
              ),
            );
          return;
        }
        case "checkedNoOrder":
          if (!source?.attempt) throw Error("Missing attempt");
          await api.resolve(source.attempt, {
            checkedNoOrder: true,
            acceptDuplicateRisk: true,
          });
          return track();
        case "reorder": {
          const row = (await history()).find((r) => r.id === action.key);
          if (!row) throw Error("Missing order");
          const c = cart.parse(JSON.parse(String(row.cart_snapshot_enc)).cart);
          const menu = await api.read("get_restaurant_menu", {
            vendor_id: c.vendor_id,
          });
          const ids = new Set<EntityId>();
          function collect(value: unknown) {
            if (!value || typeof value !== "object") return;
            if (
              "item_id" in value &&
              (typeof value.item_id === "number" ||
                typeof value.item_id === "string")
            )
              ids.add(value.item_id);
            for (const child of Object.values(value)) collect(child);
          }
          collect(menu);
          valid(c.items.every((i) => ids.has(i.item_id)));
          s.vendor = c.vendor_id;
          s.address ??= c.address_id;
          s.tip = 0;
          s.codes = [];
          await save();
          await api.edit("create_cart", {
            vendor_id: vendor(),
            address_id: address(),
            items: c.items,
          });
          return options();
        }
        case "erase":
          await logout(user, true);
          await db.clearOwnerData(owner, true);
          reset(user, true);
          return show("deleted", {});
      }
    }
    return dispatch;
  }
  function capabilityNotice(
    action: Action,
    cardKind?: Card["kind"],
  ): string | undefined {
    const caps = provider.capabilities;
    if (action.type === "approve") {
      if (cardKind === "address" && !caps.addressWrite)
        return `${provider.displayName} does not support saving addresses in chat yet.`;
      if (cardKind === "checkout" && !caps.checkout)
        return `${provider.displayName} does not support in-chat checkout yet.`;
      if (!cardKind && !caps.checkout && !caps.addressWrite)
        return `${provider.displayName} does not support write approvals in chat yet.`;
    }
    if (
      !caps.cart &&
      (action.type === "add" ||
        action.type === "quantity" ||
        (action.type === "prompt" &&
          ["deliveryNote", "vendorNote"].includes(action.field)) ||
        (action.type === "command" && action.name === "cart"))
    )
      return `${provider.displayName} does not support in-chat carts yet.`;
    if (
      !caps.vouchers &&
      (action.type === "claim" ||
        action.type === "apply" ||
        (action.type === "command" && action.name === "vouchers"))
    )
      return `${provider.displayName} does not support vouchers in chat yet.`;
    if (
      !caps.checkout &&
      (action.type === "payment" ||
        (action.type === "prompt" && action.field === "tip") ||
        (action.type === "command" && action.name === "checkout"))
    )
      return `${provider.displayName} does not support in-chat checkout yet.`;
    if (
      !caps.tracking &&
      (action.type === "track" ||
        (action.type === "command" && action.name === "track"))
    )
      return `${provider.displayName} does not support order tracking in chat yet.`;
    if (
      !caps.reorder &&
      (action.type === "reorder" ||
        (action.type === "command" && action.name === "reorder"))
    )
      return `${provider.displayName} does not support 1-tap reorder yet.`;
    if (
      !caps.addressWrite &&
      (action.type === "resolve" ||
        action.type === "address" ||
        (action.type === "prompt" && action.field === "address") ||
        (action.type === "command" &&
          action.name === "address" &&
          Boolean(action.input?.trim())))
    )
      return `${provider.displayName} does not support saving addresses in chat yet.`;
    return undefined;
  }
  async function hasRequiredScope(user: string, scope: string) {
    return db.transaction(
      {
        user_id: "tg-" + user,
        provider: provider.id,
        environment,
      },
      async (r) => {
        const [token] = await r.list("oauth_tokens");
        return String(token?.scopes ?? "")
          .split(" ")
          .includes(scope);
      },
    );
  }
  async function liveNotice(
    user: string,
    action: Action,
    cardKind?: Card["kind"],
  ) {
    const unsupported = capabilityNotice(action, cardKind);
    if (unsupported) return unsupported;
    if (environment !== "production") return;
    if (
      action.type === "approve" &&
      (cardKind === "address"
        ? !livePolicy.allowAddressWrites
        : cardKind === "checkout"
          ? !livePolicy.allowCheckout
          : !livePolicy.allowCheckout || !livePolicy.allowAddressWrites)
    )
      return "Checkout, payments and voucher redemption are disabled in live testing.";
    const isCheckoutPreviewAction =
      action.type === "payment" ||
      (action.type === "command" && action.name === "checkout") ||
      (action.type === "prompt" && action.field === "tip");
    if (isCheckoutPreviewAction) {
      if (!livePolicy.allowCheckout && !livePolicy.allowCheckoutPreview)
        return "Checkout, payments and voucher redemption are disabled in live testing.";
      if (
        livePolicy.checkoutScope &&
        !(await hasRequiredScope(user, livePolicy.checkoutScope))
      )
        return "Send /login and approve checkout preview access before viewing payment options.";
    }
    if (
      !livePolicy.allowVoucherRedemption &&
      (action.type === "claim" || action.type === "apply")
    )
      return "Checkout, payments and voucher redemption are disabled in live testing.";
    if (
      !livePolicy.allowAddressWrites &&
      (action.type === "resolve" ||
        action.type === "address" ||
        (action.type === "prompt" && action.field === "address") ||
        (action.type === "command" &&
          action.name === "address" &&
          Boolean(action.input?.trim())))
    )
      return "Live testing is read-only. Saving addresses is disabled.";
    const isVoucherBrowse =
      action.type === "command" && action.name === "vouchers";
    const isCartAction =
      action.type === "add" ||
      action.type === "quantity" ||
      action.type === "reorder" ||
      (action.type === "prompt" &&
        ["deliveryNote", "vendorNote"].includes(action.field)) ||
      (action.type === "command" && ["cart", "reorder"].includes(action.name));
    if (isCartAction || isVoucherBrowse) {
      const allowed = isVoucherBrowse
        ? livePolicy.allowVoucherDiscovery
        : livePolicy.allowCartWrites;
      if (!allowed)
        return "Live testing is read-only. Cart changes are disabled.";
      if (
        livePolicy.cartWriteScope &&
        !(await hasRequiredScope(user, livePolicy.cartWriteScope))
      )
        return "Send /login and approve cart access before using the cart.";
    }
  }
  for (const name of commands)
    bot.command(name, async (ctx) => {
      const user = String(ctx.chat.id);
      sweep();
      const input = ctx.match.trim();
      const cartNotice = await liveNotice(user, {
        type: "command",
        name,
        ...(input ? { input } : {}),
      });
      if (cartNotice) {
        await ctx.reply(cartNotice);
        return;
      }
      reset(user);
      await flow(user)({ type: "command", name }, undefined, input);
      if (name === "search" && input && ctx.message)
        await removeSearchMessage(user, ctx.message.message_id);
    });
  bot.callbackQuery(/^ord:[\w-]{22}$/, async (ctx) => {
    const user = String(ctx.from.id);
    const binding = active.get(user);
    const action = binding?.actions.get(ctx.callbackQuery.data);
    if (
      !binding ||
      !action ||
      binding.message !== ctx.callbackQuery.message?.message_id ||
      binding.expires <= Date.now()
    ) {
      await ctx.answerCallbackQuery({
        text: "This menu is no longer active. Use the latest message or tap /menu.",
        show_alert: true,
      });
      return;
    }
    const cartNotice = await liveNotice(user, action, binding.card?.kind);
    if (cartNotice) {
      await ctx.answerCallbackQuery({ text: cartNotice, show_alert: true });
      return;
    }
    const singleUse =
      Boolean(binding.card) ||
      action.type === "approve" ||
      action.type === "cancel" ||
      action.type === "erase" ||
      action.type === "checkedNoOrder";
    reset(user);
    await ctx.answerCallbackQuery();
    try {
      await flow(user)(action, binding);
    } catch (error) {
      if (!singleUse && !active.has(user) && binding.expires > Date.now()) {
        active.set(user, binding);
      }
      throw error;
    }
  });
  bot.on("message:text", async (ctx) => {
    const user = String(ctx.chat.id);
    sweep();
    const prompt = prompts.get(user);
    if (
      !prompt &&
      !ctx.message.reply_to_message &&
      !ctx.message.text.startsWith("/") &&
      !active.get(user)?.card
    ) {
      await flow(user)({ type: "natural", text: ctx.message.text.trim() });
      return;
    }
    if (!prompt || ctx.message.text.startsWith("/")) return;
    const target = ctx.message.reply_to_message?.message_id;
    const search = prompt.field === "search";
    if (
      target !== prompt.binding.message &&
      !(search && (target === undefined || target === prompt.replyId))
    )
      return;
    if (search && !ctx.message.text.trim()) return;
    if (search) {
      await flow(user)(
        { type: "prompt", field: "search" },
        prompt.binding,
        ctx.message.text.trim(),
      );
      prompts.delete(user);
      if (prompt.replyId !== undefined)
        await removeSearchMessage(user, prompt.replyId);
      await removeSearchMessage(user, ctx.message.message_id);
      return;
    }
    const action: Action =
      prompt.field === "answer"
        ? { type: "claim", code: prompt.code!, question: "required" }
        : {
            type: "prompt",
            field: prompt.field as Extract<Action, { type: "prompt" }>["field"],
          };
    const promptNotice = await liveNotice(user, action);
    if (promptNotice) {
      reset(user);
      await ctx.reply(promptNotice);
      return;
    }
    reset(user);
    await flow(user)(action, prompt.binding, ctx.message.text.trim());
  });
  async function home(user: string, editMessageId?: number) {
    sweep();
    reset(user);
    const api = orders({ sender: user, chat: user, private: true });
    const owner = {
      user_id: "tg-" + user,
      provider: provider.id,
      environment,
    } as const;
    const { generation, s, enabled } = await db.transaction(
      owner,
      async (r) => {
        const [auth] = await r.list("oauth_tokens");
        const [session] = await r.list("conversation_sessions");
        const resolvedGeneration = String(
          auth?.generation ?? provider.staticSessionGeneration ?? "",
        );
        const isEnabled =
          !!resolvedGeneration &&
          !!destination &&
          session?.ai_history_enc === destination &&
          Number((await r.list("channel_users"))[0]?.ai_enabled) === 1;
        return {
          enabled: isEnabled,
          generation: resolvedGeneration,
          s: JSON.parse(String(session?.menu_state_enc ?? "{}")) as State,
        };
      },
    );
    const actions = new Map<string, Action>();
    const output = render(
      {
        kind: "home",
        data: {
          linked: !!generation,
          address: s.address,
          selectedAddress: generation
            ? await selectedAddress(api, s.address)
            : undefined,
          vendor: s.vendor,
          aiAvailable: !!destination,
          aiEnabled: enabled,
          hasUnresolved: !!(await api.unresolved()),
        },
      },
      (a) => {
        if (
          a.type === "erase" ||
          a.type === "approve" ||
          a.type === "cancel" ||
          a.type === "checkedNoOrder"
        )
          throw Error("Unexpected action");
        const key = "ord:" + token();
        actions.set(key, structuredClone(a));
        return key;
      },
      renderContext,
    );
    let messageId: number;
    if (editMessageId !== undefined) {
      try {
        await bot.api.editMessageText(user, editMessageId, output.text, {
          reply_markup: output.reply_markup,
        });
        messageId = editMessageId;
      } catch {
        const sent = await bot.api.sendMessage(user, output.text, {
          reply_markup: output.reply_markup,
          protect_content: true,
        });
        messageId = sent.message_id;
      }
    } else {
      const sent = await bot.api.sendMessage(user, output.text, {
        reply_markup: output.reply_markup,
        protect_content: true,
      });
      messageId = sent.message_id;
    }
    active.set(user, {
      generation,
      message: messageId,
      actions,
      expires: Date.now() + 300000,
    });
    nav.set(user, {
      generation,
      current: { kind: "home", action: { type: "command", name: "home" } },
      stack: [],
    });
  }
  return { reset, sweep, home };
}
