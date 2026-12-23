import { InlineKeyboard } from "grammy";
import { DEFAULT_CURRENCIES, money } from "../../core/currency.js";
import {
  FULL_CAPABILITIES,
  type Args,
  type EntityId,
  type ProviderCapabilities,
} from "../../providers/types.js";
import type { Action, RenderContext, Renderer } from "./commands.js";

type RecordLike = Record<string, unknown>;
type UiFlags = {
  readonly addressWrite: boolean;
  readonly cart: boolean;
  readonly vouchers: boolean;
  readonly voucherRedeem: boolean;
  readonly checkout: boolean;
  readonly checkoutConfirm: boolean;
  readonly reorder: boolean;
};

type ResolvedContext = {
  readonly providerName: string;
  readonly capabilities: ProviderCapabilities;
  readonly supportedCurrencies: ReadonlySet<string>;
  readonly ui: UiFlags;
  readonly liveBanner?: string;
};

function resolveContext(context?: RenderContext): ResolvedContext {
  const capabilities = context?.capabilities ?? FULL_CAPABILITIES;
  const live = context?.environment === "production" && context.livePolicy;
  const ui: UiFlags = live
    ? {
        addressWrite: capabilities.addressWrite && live.allowAddressWrites,
        cart: capabilities.cart && live.allowCartWrites,
        vouchers:
          capabilities.vouchers &&
          (live.allowVoucherDiscovery || live.allowVoucherRedemption),
        voucherRedeem: capabilities.vouchers && live.allowVoucherRedemption,
        checkout:
          capabilities.checkout &&
          Boolean(live.allowCheckout || live.allowCheckoutPreview),
        checkoutConfirm: capabilities.checkout && live.allowCheckout,
        reorder:
          capabilities.reorder && live.allowCartWrites && live.allowCheckout,
      }
    : {
        addressWrite: capabilities.addressWrite,
        cart: capabilities.cart,
        vouchers: capabilities.vouchers,
        voucherRedeem: capabilities.vouchers,
        checkout: capabilities.checkout,
        checkoutConfirm: capabilities.checkout,
        reorder: capabilities.reorder,
      };
  const liveBanner =
    live && !live.allowCheckout
      ? live.allowCheckoutPreview
        ? "🧪 Live testing: cart & checkout preview enabled (Confirm & Pay disabled)."
        : live.allowCartWrites
          ? "🧪 Live testing: browsing & cart enabled (checkout disabled)."
          : "🧪 Live testing: read-only mode (cart & checkout disabled)."
      : undefined;
  return {
    providerName: context?.providerName ?? "Chowdeck",
    capabilities,
    supportedCurrencies: context?.supportedCurrencies ?? DEFAULT_CURRENCIES,
    ui,
    liveBanner,
  };
}

const DIVIDER = "━━━━━━━━━━━━━━";
const MAX_TEXT_LENGTH = 4000;
const MAX_LABEL_LENGTH = 44;
const MAX_LIST_BUTTONS = 20;
const MAX_CATEGORY_BUTTONS = 12;
const PAGE_SIZE = 5;

function isRecord(value: unknown): value is RecordLike {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function asEntityId(value: unknown): EntityId | undefined {
  const numeric = asPositiveInt(value);
  if (numeric !== undefined) return numeric;
  const text = asString(value);
  return text && text.length <= 128 ? text : undefined;
}

function asNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function clamp(text: string, max = MAX_TEXT_LENGTH): string {
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + "…";
}

function label(text: string, max = MAX_LABEL_LENGTH): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= max) return compact;
  return compact.slice(0, max - 1) + "…";
}

function truncateWords(text: string, max: number): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= max) return compact;
  const slice = compact.slice(0, max - 1);
  const lastSpace = slice.lastIndexOf(" ");
  const cut =
    lastSpace >= Math.floor(max * 0.55) ? slice.slice(0, lastSpace) : slice;
  return cut.replace(/[,;:\-–—]+$/, "").trimEnd() + "…";
}

function cleanDisplayName(text: string): string {
  return text
    .replace(/\s*\+\s*/g, " + ")
    .replace(/\s+/g, " ")
    .trim();
}

function shortPrice(formatted: string | undefined): string | undefined {
  return formatted ? formatted.replace(/\.00$/, "") : undefined;
}

function formatMoneySafe(
  amount: unknown,
  currency: unknown,
  allowedCurrencies: ReadonlySet<string> = DEFAULT_CURRENCIES,
): string | undefined {
  if (
    typeof amount !== "number" ||
    !Number.isSafeInteger(amount) ||
    typeof currency !== "string"
  )
    return undefined;
  try {
    return money(amount, currency, allowedCurrencies);
  } catch {
    return undefined;
  }
}

function extractArray(value: unknown, keys: string[]): unknown[] {
  if (Array.isArray(value)) return value;
  if (!isRecord(value)) return [];
  for (const key of keys) {
    if (Array.isArray(value[key])) return value[key];
  }
  return [];
}

function formatExpiry(expires: unknown): string | undefined {
  if (typeof expires !== "number" || !Number.isFinite(expires))
    return undefined;
  const iso = new Date(expires).toISOString().replace("T", " ").slice(0, 19);
  const remainingSec = Math.max(0, Math.floor((expires - Date.now()) / 1000));
  if (remainingSec <= 0) return `${iso} UTC (expired)`;
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  const rel = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
  return `~${rel} left (${iso} UTC)`;
}

function formatKeyLabel(key: string): string {
  return key.replace(/[_-]+/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function addressIcon(entry: RecordLike): string {
  const tag = (
    asString(entry.tag) ??
    asString(entry.pretty_name) ??
    ""
  ).toLowerCase();
  if (tag.includes("home") || tag.includes("house")) return "🏠";
  if (tag.includes("office") || tag.includes("work")) return "🏢";
  return "📍";
}

function describeAddress(entry: RecordLike): string {
  const parts = [
    asString(entry.tag),
    asString(entry.pretty_name) ??
      asString(entry.label) ??
      asString(entry.name) ??
      asString(entry.formatted_address),
    asString(entry.street),
    asString(entry.city),
    asString(entry.state),
  ].filter((part): part is string => Boolean(part));
  const unique = [...new Set(parts)];
  if (unique.length > 0) return unique.join(", ");
  const id = asEntityId(entry.id);
  return id !== undefined ? `Address #${id}` : "Saved address";
}

function extractResolvedAddressFields(data: unknown): Args | undefined {
  if (!isRecord(data)) return undefined;
  const street = asString(data.street)?.slice(0, 255);
  const prettyName = (
    asString(data.pretty_name) ??
    asString(data.formatted_address) ??
    street
  )?.slice(0, 255);
  const city = asString(data.city)?.slice(0, 255);
  const state = asString(data.state)?.slice(0, 255);
  const country = asString(data.country)?.slice(0, 255);
  const latitude = asFiniteNumber(data.latitude);
  const longitude = asFiniteNumber(data.longitude);
  if (
    !street ||
    !prettyName ||
    !city ||
    !state ||
    !country ||
    latitude === undefined ||
    longitude === undefined ||
    latitude < -90 ||
    latitude > 90 ||
    longitude < -180 ||
    longitude > 180
  ) {
    return undefined;
  }
  const fields: Args = {
    street,
    pretty_name: prettyName,
    city,
    state,
    country,
    latitude,
    longitude,
  };
  for (const key of ["house_number", "floor", "direction"] as const) {
    const val = asString(data[key])?.slice(0, 255);
    if (val) fields[key] = val;
  }
  const tag = asString(data.tag)?.slice(0, 100);
  if (tag) fields.tag = tag;
  return fields;
}

type BuiltModifier = {
  id: EntityId;
  menu_group_id: EntityId;
  quantity: number;
  label?: string;
};

type MenuItemVariant = {
  buttonLabel: string;
  action: Extract<Action, { type: "add" }>;
};

function buildMenuItemVariants(
  entry: RecordLike,
  itemId: EntityId,
  name: string,
): { variants: MenuItemVariant[]; modifierSummary?: string } {
  const packRef = asString(entry.pack_reference)?.slice(0, 100);
  const baseItem = {
    item_id: itemId,
    type: "menu" as const,
    quantity: 1,
    ...(packRef ? { pack_reference: packRef } : {}),
  };

  const groupsRaw = extractArray(entry, [
    "modifier_groups",
    "menu_groups",
    "groups",
    "modifiers",
  ]);
  const requiredGroups: Array<{
    groupId: EntityId;
    min: number;
    options: Array<{ id: EntityId; groupId: EntityId; name: string }>;
  }> = [];

  for (const rawGroup of groupsRaw) {
    if (!isRecord(rawGroup)) continue;
    const optionsRaw = extractArray(rawGroup, [
      "options",
      "items",
      "modifiers",
      "choices",
    ]);
    if (optionsRaw.length === 0) continue;
    const groupId =
      asEntityId(rawGroup.menu_group_id) ?? asEntityId(rawGroup.id);
    if (groupId === undefined) continue;
    const min =
      asNonNegativeInt(rawGroup.min_selection) ??
      asNonNegativeInt(rawGroup.min) ??
      (rawGroup.required === true || rawGroup.is_required === true ? 1 : 0);
    if (min <= 0) continue;

    const options: Array<{ id: EntityId; groupId: EntityId; name: string }> =
      [];
    for (const rawOpt of optionsRaw) {
      if (!isRecord(rawOpt)) continue;
      if (rawOpt.available === false || rawOpt.in_stock === false) continue;
      const optId =
        asEntityId(rawOpt.id) ??
        asEntityId(rawOpt.option_id) ??
        asEntityId(rawOpt.modifier_id);
      if (optId === undefined) continue;
      options.push({
        id: optId,
        groupId: asEntityId(rawOpt.menu_group_id) ?? groupId,
        name: asString(rawOpt.name) ?? asString(rawOpt.title) ?? `#${optId}`,
      });
    }
    if (options.length === 0) {
      return {
        variants: [],
        modifierSummary: "Required options currently unavailable",
      };
    }
    requiredGroups.push({ groupId, min, options });
  }

  if (requiredGroups.length === 0) {
    return {
      variants: [
        {
          buttonLabel: label(`➕ Add ${name}`),
          action: { type: "add", item: baseItem },
        },
      ],
    };
  }

  if (
    requiredGroups.length === 1 &&
    requiredGroups[0]!.min === 1 &&
    requiredGroups[0]!.options.length <= 4
  ) {
    const group = requiredGroups[0]!;
    return {
      variants: group.options.map((opt) => ({
        buttonLabel: label(`➕ ${name} · ${opt.name}`),
        action: {
          type: "add",
          item: {
            ...baseItem,
            modifiers: [
              { id: opt.id, menu_group_id: opt.groupId, quantity: 1 },
            ],
          },
        },
      })),
      modifierSummary: `Choices: ${group.options.map((o) => o.name).join(" · ")}`,
    };
  }

  const chosen: BuiltModifier[] = [];
  for (const group of requiredGroups) {
    const needed = Math.min(
      group.min,
      group.options.length,
      30 - chosen.length,
    );
    for (let i = 0; i < needed; i++) {
      const opt = group.options[i]!;
      chosen.push({
        id: opt.id,
        menu_group_id: opt.groupId,
        quantity: 1,
        label: opt.name,
      });
    }
  }
  if (chosen.length === 0 || chosen.length > 30) {
    return {
      variants: [],
      modifierSummary: "Required options unavailable",
    };
  }
  const chosenNames = chosen
    .map((m) => m.label)
    .filter((n): n is string => Boolean(n))
    .join(", ");
  return {
    variants: [
      {
        buttonLabel: label(
          chosenNames ? `➕ ${name} · ${chosenNames}` : `➕ Add ${name}`,
        ),
        action: {
          type: "add",
          item: {
            ...baseItem,
            modifiers: chosen.map(({ id, menu_group_id, quantity }) => ({
              id,
              menu_group_id,
              quantity,
            })),
          },
        },
      },
    ],
    modifierSummary: chosenNames ? `Includes: ${chosenNames}` : undefined,
  };
}

function formatItemModifiers(rawModifiers: unknown): string | undefined {
  if (!Array.isArray(rawModifiers) || rawModifiers.length === 0)
    return undefined;
  const parts: string[] = [];
  for (const mod of rawModifiers) {
    if (!isRecord(mod)) continue;
    const modName =
      asString(mod.name) ??
      asString(mod.title) ??
      (asPositiveInt(mod.id) ? `#${String(mod.id)}` : undefined);
    if (!modName) continue;
    const qty = asPositiveInt(mod.quantity);
    parts.push(qty && qty > 1 ? `${modName} ×${qty}` : modName);
  }
  return parts.length > 0 ? parts.join(", ") : undefined;
}

function deliveryArea(record: RecordLike) {
  const id = asEntityId(record.address);
  if (id === undefined) return "📍 Delivery area: Tap Addresses to pick one";
  const address = record.selectedAddress;
  if (isRecord(address) && address.id === id) {
    const place = (value: unknown) =>
      asString(isRecord(value) ? value.name : value);
    const area =
      place(address.area) ??
      place(address.neighbourhood) ??
      place(address.neighborhood) ??
      place(address.district) ??
      place(address.locality);
    const parts = [area, place(address.city), place(address.state)].filter(
      (v): v is string => !!v,
    );
    if (parts.length)
      return (
        "📍 Delivery area: " +
        [...new Set(parts)].join(", ").replace(/\s+/g, " ").slice(0, 120)
      );
  }
  return "📍 Delivery area unavailable. Tap Addresses to check.";
}

function renderHome(
  data: unknown,
  bind: Parameters<Renderer>[1],
  ctx: ResolvedContext,
) {
  const record = isRecord(data) ? data : {};
  const linked = record.linked !== false;
  const aiAvailable = Boolean(record.aiAvailable);
  const aiEnabled = Boolean(record.aiEnabled);
  const hasUnresolved = Boolean(record.hasUnresolved);
  const caps = ctx.capabilities;
  const discoveryOnly = !caps.cart && !caps.checkout;

  const lines = [
    `🍽️ delvry — ${ctx.providerName} Menu`,
    DIVIDER,
    linked ? "✅ Account: Connected" : "🔒 Account: Not connected",
    deliveryArea(record),
    aiAvailable
      ? `✨ AI Assistant: ${aiEnabled ? "Enabled" : "Off"}`
      : "✨ AI Assistant: Command mode",
  ];
  if (discoveryOnly) {
    lines.push(
      "ℹ️ Discovery mode: browse menus and prices (in-chat checkout unavailable).",
    );
  } else if (ctx.liveBanner) {
    lines.push(ctx.liveBanner);
  }
  if (hasUnresolved) {
    lines.push(
      "",
      "⚠️ You have an unresolved checkout — tap Track Orders to review.",
    );
  }
  lines.push("", "Tap a button below to browse and order:");

  const buttons: Array<[string, Action]> = [];
  if (caps.addresses)
    buttons.push(["📍 Addresses", { type: "command", name: "address" }]);
  if (caps.search)
    buttons.push(["🔍 Search Food", { type: "prompt", field: "search" }]);
  if (ctx.ui.cart)
    buttons.push(["🛒 My Cart", { type: "command", name: "cart" }]);
  if (ctx.ui.vouchers)
    buttons.push(["🎟️ Vouchers", { type: "command", name: "vouchers" }]);
  if (ctx.ui.checkout)
    buttons.push(["💳 Checkout", { type: "command", name: "checkout" }]);
  if (caps.tracking)
    buttons.push(["🛵 Track Orders", { type: "command", name: "track" }]);
  if (ctx.ui.reorder)
    buttons.push(["🔁 Reorder", { type: "command", name: "reorder" }]);
  buttons.push(["✨ AI Mode", { type: "command", name: "ai" }]);
  buttons.push(["🗑️ Delete Data", { type: "command", name: "delete_data" }]);

  const kb = new InlineKeyboard();
  buttons.forEach(([text, action], index) => {
    kb.text(text, bind(action));
    if (index % 2 === 1 && index < buttons.length - 1) kb.row();
  });

  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderAddresses(
  data: unknown,
  bind: Parameters<Renderer>[1],
  ctx: ResolvedContext,
) {
  const list = extractArray(data, [
    "addresses",
    "saved_addresses",
    "items",
    "data",
  ]);
  const kb = new InlineKeyboard();
  const lines = ["📍 Saved Delivery Addresses", DIVIDER];

  let count = 0;
  for (const raw of list) {
    if (!isRecord(raw)) continue;
    const id = asEntityId(raw.id);
    if (id === undefined) continue;
    count++;
    const icon = addressIcon(raw);
    const desc = describeAddress(raw);
    lines.push(`${icon} ${count}. ${desc}`);
    if (count <= MAX_LIST_BUTTONS) {
      kb.text(
        label(`${icon} ${desc}`),
        bind({ type: "selectAddress", id }),
      ).row();
    }
  }

  if (count === 0) {
    lines.push(
      ctx.ui.addressWrite
        ? "No saved addresses yet. Add one below to start ordering!"
        : `No saved addresses found in ${ctx.providerName}.`,
    );
  } else {
    lines.push("", "Tap an address to deliver there:");
  }

  if (ctx.ui.addressWrite) {
    kb.text("➕ Add Address", bind({ type: "prompt", field: "address" }));
  }
  kb.text("← Back", bind({ type: "back" }));
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderSuggestions(data: unknown, bind: Parameters<Renderer>[1]) {
  const list = extractArray(data, [
    "suggestions",
    "predictions",
    "addresses",
    "results",
    "data",
  ]);
  const kb = new InlineKeyboard();
  const lines = ["🔎 Address Matches", DIVIDER];

  let count = 0;
  for (const raw of list) {
    if (!isRecord(raw)) continue;
    const placeId = asString(raw.place_id);
    if (!placeId) continue;
    count++;
    const desc =
      asString(raw.description) ??
      asString(raw.formatted_address) ??
      asString(raw.pretty_name) ??
      asString(raw.name) ??
      asString(
        [asString(raw.main_text), asString(raw.secondary_text)]
          .filter(Boolean)
          .join(", "),
      ) ??
      placeId;
    lines.push(`📍 ${count}. ${desc}`);
    if (count <= MAX_LIST_BUTTONS) {
      kb.text(
        label(`📍 ${desc}`),
        bind({ type: "resolve", place_id: placeId }),
      ).row();
    }
  }

  if (count === 0) {
    lines.push(
      "😕 No matching addresses found. Try a street name or nearby landmark.",
    );
  }

  kb.text("🔍 Search Again", bind({ type: "prompt", field: "address" }))
    .text("📍 Saved", bind({ type: "command", name: "address" }))
    .row()
    .text("← Back", bind({ type: "back" }));
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderResolved(data: unknown, bind: Parameters<Renderer>[1]) {
  const fields = extractResolvedAddressFields(data);
  const kb = new InlineKeyboard();
  if (!fields) {
    kb.text("🔍 Search Again", bind({ type: "prompt", field: "address" }))
      .text("📍 Saved", bind({ type: "command", name: "address" }))
      .row()
      .text("← Back", bind({ type: "back" }));
    return {
      text: "😕 Could not resolve complete address details.\n\nTry another search with a street name or landmark.",
      reply_markup: kb,
    };
  }

  const lines = [
    "📌 Address Ready to Save",
    DIVIDER,
    `🏷️ Name: ${String(fields.pretty_name)}`,
    `🛣️ Street: ${String(fields.street)}`,
    `🏙️ City/State: ${String(fields.city)}, ${String(fields.state)}`,
    `🌍 Country: ${String(fields.country)}`,
    `🧭 Coordinates: ${String(fields.latitude)}, ${String(fields.longitude)}`,
  ];
  if (fields.house_number)
    lines.push(`🚪 House: ${String(fields.house_number)}`);
  if (fields.floor) lines.push(`🏢 Floor: ${String(fields.floor)}`);
  if (fields.direction)
    lines.push(`🧭 Directions: ${String(fields.direction)}`);
  if (fields.tag) lines.push(`🏷️ Tag: ${String(fields.tag)}`);

  kb.text("💾 Review & Save Address", bind({ type: "address", fields }))
    .row()
    .text("🔍 Search Again", bind({ type: "prompt", field: "address" }))
    .text("← Back", bind({ type: "back" }));
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderSelected(
  data: unknown,
  bind: Parameters<Renderer>[1],
  ctx: ResolvedContext,
) {
  const kb = new InlineKeyboard().text(
    "🔍 Search Food",
    bind({ type: "prompt", field: "search" }),
  );
  if (ctx.ui.reorder) {
    kb.text("🔁 Reorder", bind({ type: "command", name: "reorder" }));
  }
  kb.row()
    .text("📍 Change Address", bind({ type: "command", name: "address" }))
    .text("← Back", bind({ type: "back" }));
  return {
    text: [
      "✅ Delivery Address Active",
      DIVIDER,
      deliveryArea(isRecord(data) ? data : {}),
      "",
      "What are you craving today?",
    ].join("\n"),
    reply_markup: kb,
  };
}

function renderResults(
  data: unknown,
  bind: Parameters<Renderer>[1],
  ctx: ResolvedContext,
) {
  const record = isRecord(data) ? data : {};
  const page = asNonNegativeInt(record.page) ?? 0;
  const results = Array.isArray(record.results) ? record.results : [];
  const total = asNonNegativeInt(record.total) ?? results.length;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const lines = [
    `🔍 Restaurants · Page ${page + 1}/${totalPages} (${total} found)`,
    DIVIDER,
  ];
  const kb = new InlineKeyboard();

  let count = 0;
  for (const raw of results) {
    if (!isRecord(raw)) continue;
    const id = asEntityId(raw.id) ?? asEntityId(raw.vendor_id);
    if (id === undefined) continue;
    count++;
    const name =
      asString(raw.name) ?? asString(raw.vendor_name) ?? `Restaurant #${id}`;
    const meta: string[] = [];
    const rating = asFiniteNumber(raw.rating);
    if (rating !== undefined) meta.push(`⭐ ${rating.toFixed(1)}`);
    const eta =
      asString(raw.eta) ??
      asString(raw.delivery_time) ??
      asString(raw.estimated_delivery_time);
    if (eta) meta.push(`⏱️ ${eta}`);
    const fee = formatMoneySafe(
      raw.delivery_fee,
      raw.currency,
      ctx.supportedCurrencies,
    );
    if (fee) meta.push(`🛵 ${fee}`);
    else if (!ctx.capabilities.checkout) meta.push("🛵 Fee unknown");
    if (raw.is_open === false) meta.push("🔴 Closed");

    const num = page * PAGE_SIZE + count;
    lines.push("", `${num}. 🍽️ ${cleanDisplayName(name)}`);
    if (meta.length > 0) lines.push(`   ${meta.join(" · ")}`);
    kb.text(
      label(`🍽️ ${cleanDisplayName(name)}`),
      bind({ type: "vendor", id }),
    ).row();
  }

  if (count === 0) {
    lines.push("😕 No restaurants matched that search.");
  }

  const hasPrev = page > 0;
  const hasNext = (page + 1) * PAGE_SIZE < total;
  if (hasPrev || hasNext) {
    if (hasPrev) kb.text("⬅️ Prev", bind({ type: "page", page: page - 1 }));
    if (hasNext) kb.text("Next ➡️", bind({ type: "page", page: page + 1 }));
    kb.row();
  }

  kb.text("🔍 New Search", bind({ type: "prompt", field: "search" }));
  if (ctx.ui.cart) {
    kb.text("🛒 Cart", bind({ type: "command", name: "cart" }));
  }
  kb.text("← Back", bind({ type: "back" }));
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderMenu(
  data: unknown,
  bind: Parameters<Renderer>[1],
  ctx: ResolvedContext,
) {
  const isEnvelope =
    isRecord(data) &&
    "menu" in data &&
    ("page" in data || "vendorName" in data || "category" in data);
  const rawMenu = isEnvelope ? data.menu : data;
  const requestedPage = isEnvelope ? (asNonNegativeInt(data.page) ?? 0) : 0;
  const activeCategory = isEnvelope ? asEntityId(data.category) : undefined;
  const envelopeVendorName = isEnvelope ? asString(data.vendorName) : undefined;

  const record = isRecord(rawMenu) ? rawMenu : undefined;
  const currency = record ? asString(record.currency) : undefined;
  const vendorName =
    (record
      ? (asString(record.vendor_name) ?? asString(record.name))
      : undefined) ?? envelopeVendorName;

  const categoriesRaw = record
    ? extractArray(record, ["categories", "menu_categories"])
    : [];
  const categories: Array<{ id: EntityId; name: string }> = [];
  const itemsRaw: unknown[] = [];

  if (Array.isArray(rawMenu)) {
    itemsRaw.push(...rawMenu);
  } else if (record) {
    itemsRaw.push(
      ...extractArray(record, ["items", "menu_items", "menu", "data"]),
    );
  }

  for (const rawCat of categoriesRaw) {
    if (!isRecord(rawCat)) continue;
    const id = asEntityId(rawCat.id) ?? asEntityId(rawCat.menu_category_id);
    const name = asString(rawCat.name) ?? asString(rawCat.title);
    if (id !== undefined && name) categories.push({ id, name });
    const nested = extractArray(rawCat, ["items", "menu_items", "menus"]);
    if (itemsRaw.length === 0 && nested.length > 0) {
      itemsRaw.push(...nested);
    }
  }

  const validItems: Array<{ raw: RecordLike; itemId: EntityId }> = [];
  for (const rawItem of itemsRaw) {
    if (!isRecord(rawItem)) continue;
    const itemId = asEntityId(rawItem.item_id) ?? asEntityId(rawItem.id);
    if (itemId !== undefined) validItems.push({ raw: rawItem, itemId });
  }

  const totalItems = validItems.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / PAGE_SIZE));
  const page = Math.min(requestedPage, totalPages - 1);
  const start = page * PAGE_SIZE;
  const pageItems = validItems.slice(start, start + PAGE_SIZE);

  const heading = vendorName
    ? `🍽️ ${cleanDisplayName(vendorName)}`
    : "📖 Restaurant Menu";
  const pageSuffix =
    totalPages > 1
      ? ` · Page ${page + 1}/${totalPages} (${totalItems} items)`
      : totalItems > 0
        ? ` (${totalItems} item${totalItems === 1 ? "" : "s"})`
        : "";

  const lines = [`${heading}${pageSuffix}`, DIVIDER];
  const kb = new InlineKeyboard();

  if (categories.length > 0) {
    let catBtns = 0;
    if (activeCategory !== undefined) {
      kb.text("🏷️ All", bind({ type: "menuPage", page: 0 }));
      catBtns++;
    }
    for (const cat of categories.slice(0, Math.min(6, MAX_CATEGORY_BUTTONS))) {
      const prefix = activeCategory === cat.id ? "✓ " : "🏷️ ";
      kb.text(
        label(`${prefix}${cat.name}`, 20),
        bind({ type: "category", id: cat.id }),
      );
      catBtns++;
      if (catBtns % 2 === 0) kb.row();
    }
    if (catBtns % 2 !== 0) kb.row();
  }

  let totalButtons = 0;
  pageItems.forEach(({ raw: rawItem, itemId }, idx) => {
    const num = start + idx + 1;
    const rawName =
      asString(rawItem.name) ?? asString(rawItem.title) ?? `Item #${itemId}`;
    const name = cleanDisplayName(rawName);
    const itemCurrency = asString(rawItem.currency) ?? currency;
    const price = formatMoneySafe(
      rawItem.price ?? rawItem.unit_price ?? rawItem.amount,
      itemCurrency,
      ctx.supportedCurrencies,
    );
    const compactPrice = shortPrice(price);
    const desc = asString(rawItem.description);
    const unavailable =
      rawItem.available === false || rawItem.in_stock === false;

    const { variants, modifierSummary } = unavailable
      ? { variants: [], modifierSummary: "🚫 Sold out" }
      : ctx.ui.cart
        ? buildMenuItemVariants(rawItem, itemId, name)
        : { variants: [], modifierSummary: undefined };

    lines.push("", `${num}. ${name}${unavailable ? " (Sold out)" : ""}`);
    if (price) lines.push(`   💰 ${price}`);
    else if (!ctx.capabilities.cart) lines.push("   💰 Price unavailable");
    if (desc) lines.push(`   ${truncateWords(desc, 76)}`);
    if (modifierSummary) lines.push(`   ↳ ${modifierSummary}`);

    for (const variant of variants) {
      if (totalButtons >= MAX_LIST_BUTTONS) break;
      const btnText =
        variants.length === 1
          ? label(
              `➕ ${num}. ${name}${compactPrice ? ` · ${compactPrice}` : ""}`,
            )
          : label(`${num}. ${variant.buttonLabel}`);
      kb.text(btnText, bind(variant.action)).row();
      totalButtons++;
    }
  });

  if (pageItems.length === 0) {
    lines.push("", "😕 No menu items available in this category.");
  }

  if (totalPages > 1) {
    const catArg =
      activeCategory !== undefined ? { category: activeCategory } : {};
    if (page > 0) {
      kb.text("⬅️ Prev", bind({ type: "menuPage", page: page - 1, ...catArg }));
    }
    if (page + 1 < totalPages) {
      kb.text("Next ➡️", bind({ type: "menuPage", page: page + 1, ...catArg }));
    }
    kb.row();
  }

  if (ctx.ui.cart) {
    kb.text("🛒 Cart", bind({ type: "command", name: "cart" }));
  }
  if (ctx.ui.checkout) {
    kb.text("💳 Checkout", bind({ type: "command", name: "checkout" }));
  }
  kb.text("← Back", bind({ type: "back" }));
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderCart(
  data: unknown,
  bind: Parameters<Renderer>[1],
  ctx: ResolvedContext,
) {
  const record = isRecord(data) ? data : {};
  const vendorId = asEntityId(record.vendor_id);
  const vendorName = asString(record.vendor_name);
  const currency = asString(record.currency);
  const items = Array.isArray(record.items) ? record.items : [];
  const totalFormatted = formatMoneySafe(
    record.total,
    currency,
    ctx.supportedCurrencies,
  );
  const vendorNote = asString(record.customer_vendor_note);
  const deliveryNote = asString(record.customer_delivery_note);

  const lines = [
    vendorName
      ? `🛒 Cart · ${vendorName}`
      : vendorId
        ? `🛒 Cart · Vendor #${vendorId}`
        : "🛒 Your Cart",
    DIVIDER,
  ];
  const kb = new InlineKeyboard();

  if (items.length === 0) {
    lines.push(
      "Your cart is empty right now.",
      "",
      "Browse restaurants to add items:",
    );
    kb.text("🔍 Search Food", bind({ type: "prompt", field: "search" })).text(
      "← Back",
      bind({ type: "back" }),
    );
    if (vendorId) {
      kb.row().text("📖 Menu", bind({ type: "vendor", id: vendorId }));
    }
    return { text: clamp(lines.join("\n")), reply_markup: kb };
  }

  items.forEach((raw, index) => {
    if (!isRecord(raw)) return;
    const itemId = asEntityId(raw.item_id) ?? asEntityId(raw.id);
    const qty = asNonNegativeInt(raw.quantity) ?? 1;
    const name =
      asString(raw.name) ??
      asString(raw.title) ??
      (itemId !== undefined ? `Item #${itemId}` : `Item #${index + 1}`);
    const itemPrice = formatMoneySafe(
      raw.total ?? raw.subtotal ?? raw.price,
      currency,
      ctx.supportedCurrencies,
    );
    const modText = formatItemModifiers(raw.modifiers);
    lines.push(
      `${index + 1}. 🍽️ ${name} ×${qty}${itemPrice ? ` — ${itemPrice}` : ""}`,
    );
    if (modText) lines.push(`   ↳ ${modText}`);
    if (index < MAX_LIST_BUTTONS) {
      if (qty > 1) {
        kb.text(
          `${index + 1} · ➖`,
          bind({ type: "quantity", index, quantity: qty - 1 }),
        );
      }
      if (qty < 50) {
        kb.text(
          `${index + 1} · ➕`,
          bind({ type: "quantity", index, quantity: qty + 1 }),
        );
      }
      kb.text(
        `${index + 1} · 🗑️`,
        bind({ type: "quantity", index, quantity: 0 }),
      ).row();
    }
  });

  if (vendorNote) lines.push("", `📝 Vendor note: ${vendorNote}`);
  if (deliveryNote) lines.push(`🛵 Delivery note: ${deliveryNote}`);
  if (totalFormatted) {
    lines.push("", DIVIDER, `💰 Subtotal: ${totalFormatted}`);
  }

  kb.text("📝 Vendor Note", bind({ type: "prompt", field: "vendorNote" }))
    .text("🛵 Delivery Note", bind({ type: "prompt", field: "deliveryNote" }))
    .row();
  if (ctx.ui.vouchers || ctx.ui.checkout) {
    if (ctx.ui.vouchers) {
      kb.text("🎟️ Vouchers", bind({ type: "command", name: "vouchers" }));
    }
    if (ctx.ui.checkout) {
      kb.text("💳 Checkout", bind({ type: "command", name: "checkout" }));
    }
    kb.row();
  }
  if (vendorId) {
    kb.text("📖 Menu", bind({ type: "vendor", id: vendorId }));
  }
  kb.text("← Back", bind({ type: "back" }));
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderVouchers(
  data: unknown,
  bind: Parameters<Renderer>[1],
  ctx: ResolvedContext,
) {
  const record = isRecord(data) ? data : {};
  const currency = asString(record.currency);
  const offers = extractArray(record.offers, ["offers", "vouchers", "data"]);
  const balances = extractArray(record.balances, [
    "balances",
    "vouchers",
    "data",
  ]);

  const lines = ["🎟️ Vouchers & Promos", DIVIDER];
  const kb = new InlineKeyboard();
  let offerCount = 0;

  if (offers.length > 0) {
    lines.push("🎁 Available to Claim:");
    for (const raw of offers) {
      if (!isRecord(raw)) continue;
      const code = asString(raw.code);
      if (!code) continue;
      offerCount++;
      const question = asString(raw.security_question);
      const amount = formatMoneySafe(
        raw.amount ?? raw.value ?? raw.discount,
        asString(raw.currency) ?? currency,
        ctx.supportedCurrencies,
      );
      const desc = asString(raw.description) ?? asString(raw.title);
      lines.push(
        `• ${code}${amount ? ` (${amount})` : ""}${desc ? ` — ${desc}` : ""}${question ? " 🔐" : ""}`,
      );
      if (ctx.ui.voucherRedeem && offerCount <= MAX_LIST_BUTTONS) {
        kb.text(
          label(`🎁 Claim ${code}`),
          bind({
            type: "claim",
            code,
            ...(question ? { question } : {}),
          }),
        ).row();
      }
    }
  }

  const balanceCodes: string[] = [];
  if (balances.length > 0) {
    if (offerCount > 0) lines.push("");
    lines.push("✅ Ready to Apply:");
    for (const raw of balances) {
      if (!isRecord(raw)) continue;
      const code = asString(raw.code);
      if (!code || code.length > 100) continue;
      balanceCodes.push(code);
      const balance = formatMoneySafe(
        raw.balance ?? raw.amount ?? raw.value,
        asString(raw.currency) ?? currency,
        ctx.supportedCurrencies,
      );
      lines.push(`• ${code}${balance ? ` — ${balance}` : ""}`);
      if (ctx.ui.voucherRedeem && balanceCodes.length <= MAX_LIST_BUTTONS) {
        kb.text(
          label(`✨ Apply ${code}`),
          bind({ type: "apply", codes: [code] }),
        ).row();
      }
    }
  }

  if (ctx.ui.voucherRedeem && balanceCodes.length > 1) {
    kb.text(
      "✨ Apply All Vouchers",
      bind({ type: "apply", codes: balanceCodes.slice(0, 10) }),
    ).row();
  }

  if (offerCount === 0 && balanceCodes.length === 0) {
    lines.push("No vouchers available right now.");
  } else if (ctx.ui.voucherRedeem) {
    kb.text("🧹 Clear Vouchers", bind({ type: "apply", codes: [] })).row();
  }

  if (ctx.ui.cart) {
    kb.text("🛒 Cart", bind({ type: "command", name: "cart" }));
  }
  if (ctx.ui.checkout) {
    kb.text("💳 Checkout", bind({ type: "command", name: "checkout" }));
  }
  kb.text("← Back", bind({ type: "back" }));
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderPrompt(
  data: unknown,
  bind: Parameters<Renderer>[1],
  ctx: ResolvedContext,
) {
  const record = isRecord(data) ? data : {};
  const field = asString(record.field) ?? "";
  const question = asString(record.question);

  let text: string;

  switch (field) {
    case "address":
      text = [
        "📍 Search Delivery Address",
        DIVIDER,
        "↩️ Reply directly to this message with your street, estate, or landmark.",
      ].join("\n");
      break;
    case "search":
      text = [
        "🔍 Search Food or Restaurants",
        DIVIDER,
        "↩️ Reply directly to this message with what you want to eat (e.g. Jollof, Burger, Shawarma).",
      ].join("\n");
      break;
    case "vendorNote":
      text = [
        "📝 Restaurant Note",
        DIVIDER,
        "↩️ Reply directly to this message with your note for the kitchen.",
      ].join("\n");
      break;
    case "deliveryNote":
      text = [
        "🛵 Delivery Instructions",
        DIVIDER,
        "↩️ Reply directly to this message with gate code or directions for the rider.",
      ].join("\n");
      break;
    case "tip":
      text = [
        "💵 Set Rider Tip",
        DIVIDER,
        "↩️ Reply directly to this message with integer minor units:",
        "• 50000 = ₦500.00 · 100 = GH₵1.00 · 500 = CFA 500 · 0 = no tip",
      ].join("\n");
      break;
    case "order":
      text = [
        "🧾 Verify Order ID",
        DIVIDER,
        `↩️ Reply directly to this message with the ${ctx.providerName} order ID from your order history so we can verify ownership and attach live tracking.`,
      ].join("\n");
      break;
    case "answer":
      text = [
        "🔐 Voucher Security Question",
        DIVIDER,
        question ? `❓ ${question}` : "❓ Enter your security answer.",
        "",
        "↩️ Reply directly to this message with your answer. It is sent only to claim the voucher and is never echoed or stored.",
      ].join("\n");
      break;
    default:
      text = "↩️ Reply directly to this message with your input.";
      break;
  }

  const kb = new InlineKeyboard().text("← Back", bind({ type: "back" }));
  return { text: clamp(text), reply_markup: kb };
}

type PaymentOption =
  | { kind: "wallet"; label: string; balance?: string; eligible: boolean }
  | {
      kind: "card";
      id: EntityId;
      label: string;
      eligible: boolean;
      canSplit: boolean;
    };

function extractPaymentOptions(
  rawOptions: unknown,
  currency: string | undefined,
  allowedCurrencies: ReadonlySet<string>,
): PaymentOption[] {
  const result: PaymentOption[] = [];

  const isEligible = (obj: RecordLike) =>
    obj.eligible !== false &&
    obj.available !== false &&
    obj.enabled !== false &&
    obj.disabled !== true;

  const parseCard = (obj: RecordLike, walletAvailable: boolean) => {
    const id =
      asEntityId(obj.id) ??
      asEntityId(obj.card_id) ??
      asEntityId(obj.payment_method_id);
    if (id === undefined) return;
    const brand = asString(obj.brand) ?? asString(obj.card_type) ?? "Card";
    const last4 = asString(obj.last4) ?? asString(obj.last_4);
    const cardLabel =
      asString(obj.label) ??
      (last4 ? `${brand} •••• ${last4}` : `${brand} #${id}`);
    const explicitSplit =
      typeof obj.split_eligible === "boolean"
        ? obj.split_eligible
        : typeof obj.can_split === "boolean"
          ? obj.can_split
          : typeof obj.allow_split === "boolean"
            ? obj.allow_split
            : typeof obj.supports_split === "boolean"
              ? obj.supports_split
              : undefined;
    result.push({
      kind: "card",
      id,
      label: cardLabel,
      eligible: isEligible(obj),
      canSplit: explicitSplit ?? walletAvailable,
    });
  };

  if (Array.isArray(rawOptions)) {
    const walletEntry = rawOptions.find(
      (item) =>
        isRecord(item) &&
        (item.method === "wallet" || item.type === "wallet") &&
        isEligible(item),
    );
    const walletAvailable = Boolean(walletEntry);
    for (const raw of rawOptions) {
      if (!isRecord(raw)) continue;
      const method = asString(raw.method) ?? asString(raw.type);
      if (method === "wallet") {
        result.push({
          kind: "wallet",
          label: asString(raw.label) ?? "Wallet",
          balance: formatMoneySafe(
            raw.balance,
            asString(raw.currency) ?? currency,
            allowedCurrencies,
          ),
          eligible: isEligible(raw),
        });
      } else if (method === "card" || asEntityId(raw.card_id) !== undefined) {
        parseCard(raw, walletAvailable);
      }
    }
    return result;
  }

  if (isRecord(rawOptions)) {
    const list = extractArray(rawOptions, [
      "options",
      "payment_options",
      "methods",
      "payment_methods",
    ]);
    if (list.length > 0)
      return extractPaymentOptions(list, currency, allowedCurrencies);

    let walletAvailable = false;
    if (isRecord(rawOptions.wallet)) {
      const eligible = isEligible(rawOptions.wallet);
      walletAvailable = eligible;
      result.push({
        kind: "wallet",
        label: asString(rawOptions.wallet.label) ?? "Wallet",
        balance: formatMoneySafe(
          rawOptions.wallet.balance,
          asString(rawOptions.wallet.currency) ?? currency,
          allowedCurrencies,
        ),
        eligible,
      });
    }
    const cards = extractArray(rawOptions, ["cards", "saved_cards"]);
    for (const rawCard of cards) {
      if (isRecord(rawCard)) parseCard(rawCard, walletAvailable);
    }
  }

  return result;
}

function renderPayments(
  data: unknown,
  bind: Parameters<Renderer>[1],
  ctx: ResolvedContext,
) {
  const record = isRecord(data) ? data : {};
  const cartData = isRecord(record.cart) ? record.cart : {};
  const currency = asString(cartData.currency);
  const cartTotal = asNonNegativeInt(cartData.total);
  const tip = asNonNegativeInt(record.tip) ?? 0;
  const codes = Array.isArray(record.codes)
    ? record.codes.filter(
        (c): c is string => typeof c === "string" && c.length > 0,
      )
    : [];
  const items = Array.isArray(cartData.items) ? cartData.items : [];

  const lines = ["💳 Choose Payment Method", DIVIDER];
  const vendorName = asString(cartData.vendor_name);
  if (vendorName) lines.push(`🏪 ${vendorName} · ${items.length} item(s)`);
  const subtotalText = formatMoneySafe(
    cartTotal,
    currency,
    ctx.supportedCurrencies,
  );
  if (subtotalText) lines.push(`🛒 Cart: ${subtotalText}`);
  const tipText = formatMoneySafe(tip, currency, ctx.supportedCurrencies);
  if (tip > 0 && tipText) lines.push(`💵 Tip: ${tipText}`);
  if (codes.length > 0) lines.push(`🎟️ Vouchers: ${codes.join(", ")}`);
  const estTotal =
    cartTotal !== undefined
      ? formatMoneySafe(cartTotal + tip, currency, ctx.supportedCurrencies)
      : undefined;
  if (estTotal) lines.push(`📊 Est. before fees: ${estTotal}`);
  if (ctx.ui.checkout && !ctx.ui.checkoutConfirm) {
    lines.push(
      "🧪 Preview mode: payment options & quotes are live, but Confirm & Pay is disabled.",
    );
  }

  const options = extractPaymentOptions(
    record.options,
    currency,
    ctx.supportedCurrencies,
  );
  const kb = new InlineKeyboard();
  let eligibleCount = 0;

  if (options.length > 0) {
    lines.push("", "Select how to pay to preview your exact quote:");
    for (const opt of options) {
      if (opt.kind === "wallet") {
        lines.push(
          `👛 ${opt.label}${opt.balance ? ` (${opt.balance})` : ""}${opt.eligible ? "" : " · Unavailable"}`,
        );
        if (opt.eligible) {
          eligibleCount++;
          kb.text(
            label(
              opt.balance
                ? `👛 Wallet (${opt.balance})`
                : `👛 Pay with ${opt.label}`,
            ),
            bind({ type: "payment", method: "wallet" }),
          ).row();
        }
      } else {
        lines.push(`💳 ${opt.label}${opt.eligible ? "" : " · Unavailable"}`);
        if (opt.eligible) {
          eligibleCount++;
          kb.text(
            label(`💳 ${opt.label}`),
            bind({
              type: "payment",
              method: "card",
              card: opt.id,
              split: false,
            }),
          ).row();
          if (opt.canSplit) {
            kb.text(
              label(`⚡ Split: Wallet + ${opt.label}`),
              bind({
                type: "payment",
                method: "card",
                card: opt.id,
                split: true,
              }),
            ).row();
          }
        }
      }
    }
  }

  if (eligibleCount === 0) {
    lines.push(
      "",
      "😕 No eligible payment methods are available for this order.",
    );
  }

  kb.text("💵 Set Tip", bind({ type: "prompt", field: "tip" }))
    .text("🎟️ Vouchers", bind({ type: "command", name: "vouchers" }))
    .row()
    .text("🛒 Cart", bind({ type: "command", name: "cart" }))
    .text("← Back", bind({ type: "back" }));
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderCheckoutApproval(
  data: unknown,
  bind: Parameters<Renderer>[1],
  ctx: ResolvedContext,
) {
  const record = isRecord(data) ? data : {};
  const cartData = isRecord(record.cart) ? record.cart : {};
  const amounts = isRecord(record.amounts) ? record.amounts : {};
  const currency = asString(record.currency);
  const totalText =
    asString(record.total) ??
    formatMoneySafe(amounts.total, currency, ctx.supportedCurrencies) ??
    "Unknown";
  const paymentLabel = asString(record.payment) ?? "Selected payment method";
  const expiryText = formatExpiry(record.expires);

  const lines = ["🧾 Checkout Review — Confirm & Pay", DIVIDER];
  const vendorName = asString(cartData.vendor_name);
  if (vendorName) lines.push(`🏪 ${vendorName}`);
  const addressLabel = isRecord(cartData.address)
    ? describeAddress(cartData.address)
    : asString(cartData.address);
  if (addressLabel) lines.push(`📍 ${addressLabel}`);
  else if (cartData.address_id !== undefined)
    lines.push(`📍 Address #${String(cartData.address_id)}`);

  const items = Array.isArray(cartData.items) ? cartData.items : [];
  if (items.length > 0) {
    lines.push("", "🍽️ Items:");
    items.forEach((raw, idx) => {
      if (!isRecord(raw)) return;
      const qty = asNonNegativeInt(raw.quantity) ?? 1;
      const name =
        asString(raw.name) ??
        asString(raw.title) ??
        (raw.item_id !== undefined
          ? `Item #${String(raw.item_id)}`
          : `Item #${idx + 1}`);
      lines.push(`${idx + 1}. ${name} ×${qty}`);
      const modText = formatItemModifiers(raw.modifiers);
      if (modText) lines.push(`   ↳ ${modText}`);
    });
  }

  const vendorNote = asString(cartData.customer_vendor_note);
  const deliveryNote = asString(cartData.customer_delivery_note);
  if (vendorNote) lines.push(`📝 Vendor note: ${vendorNote}`);
  if (deliveryNote) lines.push(`🛵 Delivery note: ${deliveryNote}`);

  const breakdownLines: string[] = [];
  for (const [key, value] of Object.entries(amounts)) {
    if (key === "total") continue;
    const formatted = formatMoneySafe(value, currency, ctx.supportedCurrencies);
    if (formatted)
      breakdownLines.push(`• ${formatKeyLabel(key)}: ${formatted}`);
  }
  if (breakdownLines.length > 0) {
    lines.push("", "💵 Price Breakdown:", ...breakdownLines);
  }

  lines.push(
    "",
    DIVIDER,
    `💰 TOTAL: ${totalText}${currency ? ` (${currency})` : ""}`,
    `💳 Payment: ${paymentLabel}`,
  );
  if (expiryText) lines.push(`⏳ Quote expires: ${expiryText}`);

  const kb = new InlineKeyboard();
  if (ctx.ui.checkoutConfirm) {
    kb.text("✅ Confirm & Pay", bind({ type: "approve" }));
  } else {
    lines.push(
      "",
      "🧪 Preview only: final payment confirmation is disabled in live testing.",
    );
  }
  kb.text("❌ Cancel", bind({ type: "cancel" }));
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderAddressApproval(data: unknown, bind: Parameters<Renderer>[1]) {
  const record = isRecord(data) ? data : {};
  const expiryText = formatExpiry(record.expires);

  const lines = ["📍 Confirm Saving Address", DIVIDER];
  const pairs: Array<[string, string, unknown]> = [
    ["🏷️", "Name", record.pretty_name],
    ["🔖", "Tag", record.tag],
    ["🛣️", "Street", record.street],
    ["🚪", "House", record.house_number],
    ["🏢", "Floor", record.floor],
    ["🧭", "Directions", record.direction],
    ["🏙️", "City", record.city],
    ["🗺️", "State", record.state],
    ["🌍", "Country", record.country],
  ];
  for (const [icon, heading, val] of pairs) {
    const str = asString(val);
    if (str) lines.push(`${icon} ${heading}: ${str}`);
  }
  const lat = asFiniteNumber(record.latitude);
  const lng = asFiniteNumber(record.longitude);
  if (lat !== undefined && lng !== undefined) {
    lines.push(`📌 Coordinates: ${lat}, ${lng}`);
  }
  if (expiryText) lines.push("", `⏳ Expires: ${expiryText}`);

  const kb = new InlineKeyboard()
    .text("✅ Confirm & Save", bind({ type: "approve" }))
    .text("❌ Cancel", bind({ type: "cancel" }));
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderOrders(data: unknown, bind: Parameters<Renderer>[1]) {
  const list = Array.isArray(data) ? data : [];
  const lines = ["🛵 Your Orders", DIVIDER];
  const kb = new InlineKeyboard();

  let count = 0;
  for (const raw of list) {
    if (!isRecord(raw)) continue;
    const key = asString(raw.key);
    if (!key) continue;
    count++;
    const vendor = asString(raw.vendor) ?? "Order";
    const status = asString(raw.status) ?? "unknown";
    const payment = asString(raw.payment) ?? "pending";
    const payIcon =
      payment === "paid" ? "✅" : payment === "failed" ? "❌" : "⏳";
    lines.push(
      `${count}. 🍽️ ${vendor} — ${formatKeyLabel(status)} (${payIcon} ${payment})`,
    );
    if (count <= MAX_LIST_BUTTONS) {
      kb.text(label(`🛵 Track: ${vendor}`), bind({ type: "track", key })).row();
    }
  }

  if (count === 0) {
    lines.push("No active orders in this session yet.");
    kb.text("🔍 Search Food", bind({ type: "prompt", field: "search" })).text(
      "← Back",
      bind({ type: "back" }),
    );
  } else {
    kb.text("← Back", bind({ type: "back" }));
  }
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderHistory(
  data: unknown,
  bind: Parameters<Renderer>[1],
  ctx: ResolvedContext,
) {
  const list = Array.isArray(data) ? data : [];
  const lines = ["🔁 Past Orders — 1-Tap Reorder", DIVIDER];
  const kb = new InlineKeyboard();

  let count = 0;
  for (const raw of list) {
    if (!isRecord(raw)) continue;
    const key = asString(raw.key);
    if (!key) continue;
    count++;
    const vendor = asString(raw.vendor) ?? "Order";
    const total = formatMoneySafe(
      raw.total,
      raw.currency,
      ctx.supportedCurrencies,
    );
    lines.push(`${count}. 🍽️ ${vendor}${total ? ` — ${total}` : ""}`);
    if (count <= MAX_LIST_BUTTONS) {
      kb.text(
        label(total ? `🔁 ${vendor} (${total})` : `🔁 Reorder ${vendor}`),
        bind({ type: "reorder", key }),
      ).row();
    }
  }

  if (count === 0) {
    lines.push("No previous orders found to reorder.");
    kb.text("🔍 Search Food", bind({ type: "prompt", field: "search" })).text(
      "← Back",
      bind({ type: "back" }),
    );
  } else {
    kb.text("← Back", bind({ type: "back" }));
  }
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function trackingProgressBar(status: string): string {
  const s = status.toLowerCase();
  if (s.includes("cancel")) return "❌ Cancelled";
  if (s.includes("deliver")) return "●━━●━━●━━● Delivered";
  if (s.includes("transit") || s.includes("rider") || s.includes("pickup"))
    return "●━━●━━●━━○ On the way";
  if (s.includes("prepar") || s.includes("cook") || s.includes("accept"))
    return "●━━●━━○━━○ Preparing";
  return "●━━○━━○━━○ Order placed";
}

function renderTracking(data: unknown) {
  const record = isRecord(data) ? data : {};
  const paymentRaw = asString(record.payment_status) ?? "pending";
  const paymentLabel =
    paymentRaw === "paid"
      ? "✅ Paid (verified)"
      : paymentRaw === "failed"
        ? "❌ Failed"
        : "⏳ Pending verification";
  const fulfillment = asString(record.fulfillment_status) ?? "unknown";
  const isTerminal = Boolean(record.is_terminal);
  const pin =
    typeof record.pin === "string" || typeof record.pin === "number"
      ? String(record.pin).trim()
      : "";

  const header = fulfillment.toLowerCase().includes("cancel")
    ? "❌ Order Cancelled"
    : isTerminal
      ? "✅ Order Completed"
      : "🛵 Live Order Tracking (auto-updating)";

  const lines = [
    header,
    DIVIDER,
    trackingProgressBar(fulfillment),
    "",
    `💳 Payment: ${paymentLabel}`,
    `📦 Status: ${formatKeyLabel(fulfillment)}`,
  ];

  if (pin) {
    lines.push(
      "",
      `🔐 Private Delivery PIN: ${pin}`,
      "   Keep this private — share only with your rider at handoff.",
    );
  }

  if (Array.isArray(record.timeline)) {
    const events = record.timeline.filter(
      (entry): entry is RecordLike =>
        isRecord(entry) && entry.time !== null && entry.time !== undefined,
    );
    if (events.length > 0) {
      lines.push("", "📍 Timeline:");
      for (const event of events) {
        const time = asString(event.time) ?? String(event.time);
        const detail =
          asString(event.title) ??
          asString(event.status) ??
          asString(event.label) ??
          asString(event.description) ??
          asString(event.message) ??
          "Update";
        lines.push(`✓ ${time} — ${detail}`);
      }
    }
  }

  return { text: clamp(lines.join("\n")) };
}

function renderRecovery(
  data: unknown,
  bind: Parameters<Renderer>[1],
  ctx: ResolvedContext,
) {
  const record = isRecord(data) ? data : {};
  const warning =
    asString(record.warning) ??
    `Check ${ctx.providerName} order history or support. Placing another order could charge you twice.`;
  const orderId =
    typeof record.order === "string" || typeof record.order === "number"
      ? asString(String(record.order))
      : undefined;
  const status = asString(record.status) ?? "uncertain";

  const lines = [
    "⚠️ Unresolved Checkout Attempt",
    DIVIDER,
    `📌 Status: ${status}`,
    ...(orderId ? [`🧾 Recorded Order ID: ${orderId}`] : []),
    "",
    `🚨 ${warning}`,
    "",
    `New checkouts are paused until resolved. Please check your ${ctx.providerName} app order history or support first:`,
  ];

  const kb = new InlineKeyboard()
    .text(
      "🔎 Enter Order ID to Verify",
      bind({ type: "prompt", field: "order" }),
    )
    .row();

  if (!orderId) {
    kb.text(
      `☑️ Checked ${ctx.providerName} — No Order Placed`,
      bind({ type: "checkedNoOrder" }),
    ).row();
  }

  kb.text("← Back", bind({ type: "back" }));
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderDelete(data: unknown, bind: Parameters<Renderer>[1]) {
  const deferred = isRecord(data) && Boolean(data.deferred);
  const lines = [
    "🗑️ Delete Local Data",
    DIVIDER,
    "Confirming will erase your OAuth credentials, active session, pending cards, and saved order history.",
  ];
  if (deferred) {
    lines.push(
      "",
      "⚠️ Deferred recovery retention: You have an unresolved checkout attempt. Minimal recovery records (owner mapping, guarded attempt, and duplicate-charge guard) will be retained until resolved, then deleted automatically.",
    );
  }
  const kb = new InlineKeyboard()
    .text("🗑️ Confirm Delete My Data", bind({ type: "erase" }))
    .row()
    .text("← Back", bind({ type: "back" }));
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderDeleted(bind: Parameters<Renderer>[1]) {
  const kb = new InlineKeyboard().text("← Back", bind({ type: "back" }));
  return {
    text: "✅ Your local data has been deleted.\n\nAny active unresolved checkout guard stays protected until resolved. Send /login anytime to reconnect.",
    reply_markup: kb,
  };
}

function renderAi(
  data: unknown,
  bind: Parameters<Renderer>[1],
  ctx: ResolvedContext,
) {
  const record = isRecord(data) ? data : {};
  const available = Boolean(record.available);
  const kb = new InlineKeyboard();

  if (!available) {
    kb.text("← Back", bind({ type: "back" }));
    return {
      text: [
        "✨ AI Assistant",
        DIVIDER,
        "AI chat mode is not configured on this bot.",
        "",
        "Everything works directly via buttons — no AI key needed!",
      ].join("\n"),
      reply_markup: kb,
    };
  }

  const linked = record.linked !== false;
  const enabled = Boolean(record.enabled);
  const requiresConsent = Boolean(record.requiresConsent);
  const provider = asString(record.provider);
  const modelName = asString(record.model);
  const endpoint = asString(record.endpoint);
  const destinationLines: string[] = [];
  if (provider) destinationLines.push(`🤖 Provider: ${provider}`);
  if (modelName) destinationLines.push(`🧠 Model: ${modelName}`);
  if (endpoint) destinationLines.push(`🌐 Endpoint: ${endpoint}`);

  if (!linked) {
    kb.text("← Back", bind({ type: "back" }));
    return {
      text: clamp(
        [
          "✨ AI Assistant",
          DIVIDER,
          `🔒 Link your ${ctx.providerName} account first (/login) before enabling AI chat mode.`,
          ...(destinationLines.length > 0 ? ["", ...destinationLines] : []),
        ].join("\n"),
      ),
      reply_markup: kb,
    };
  }

  if (enabled) {
    kb.text(
      "🛑 Turn AI Off",
      bind({ type: "command", name: "ai", input: "off" }),
    ).text("← Back", bind({ type: "back" }));
    return {
      text: clamp(
        [
          "✨ AI Assistant · Enabled",
          DIVIDER,
          ...(destinationLines.length > 0 ? destinationLines : []),
          "",
          '💬 Just type naturally (e.g. "find jollof" or "order 2 jollof rice").',
          "🔒 Payments and address saves still require your button tap.",
        ].join("\n"),
      ),
      reply_markup: kb,
    };
  }

  if (requiresConsent) {
    kb.text(
      "✅ Confirm & Enable AI",
      bind({ type: "command", name: "ai", input: "on" }),
    )
      .row()
      .text("← Back", bind({ type: "back" }));
    return {
      text: clamp(
        [
          "✨ AI Assistant — Privacy Disclosure",
          DIVIDER,
          ...(destinationLines.length > 0 ? destinationLines : []),
          "",
          "🔒 Only filtered food keywords and opaque restaurant/menu choices are sent. Addresses, payment details, voucher answers, and delivery PINs stay private, and final checkout always requires your button tap.",
          "",
          "Tap Confirm below within 5 minutes to enable AI:",
        ].join("\n"),
      ),
      reply_markup: kb,
    };
  }

  kb.text("✨ Enable AI", bind({ type: "command", name: "ai" })).text(
    "← Back",
    bind({ type: "back" }),
  );
  return {
    text: clamp(
      [
        "✨ AI Assistant · Disabled",
        DIVIDER,
        ...(destinationLines.length > 0 ? destinationLines : []),
        "",
        "Tap Enable AI to review privacy disclosure, or keep ordering with buttons.",
      ].join("\n"),
    ),
    reply_markup: kb,
  };
}

function renderAiFallback(data: unknown, bind: Parameters<Renderer>[1]) {
  const record = isRecord(data) ? data : {};
  const commandsList = Array.isArray(record.commands)
    ? record.commands.filter((c): c is string => typeof c === "string")
    : ["/address", "/search", "/cart", "/checkout"];
  const kb = new InlineKeyboard()
    .text("📍 Address", bind({ type: "command", name: "address" }))
    .text("🔍 Search", bind({ type: "command", name: "search" }))
    .row()
    .text("🛒 Cart", bind({ type: "command", name: "cart" }))
    .text("💳 Checkout", bind({ type: "command", name: "checkout" }))
    .row()
    .text("← Back", bind({ type: "back" }));
  return {
    text: clamp(
      [
        "✨ Let's use quick buttons for that",
        DIVIDER,
        "AI couldn't match that request directly — pick an action below:",
        commandsList.join(" · "),
      ].join("\n"),
    ),
    reply_markup: kb,
  };
}

function renderCancelled(bind: Parameters<Renderer>[1]) {
  const kb = new InlineKeyboard()
    .text("🛒 Cart", bind({ type: "command", name: "cart" }))
    .text("📍 Addresses", bind({ type: "command", name: "address" }))
    .row()
    .text("← Back", bind({ type: "back" }));
  return {
    text: "❌ Action cancelled — no changes were submitted.",
    reply_markup: kb,
  };
}

export const render: Renderer = (model, bind, context) => {
  const ctx = resolveContext(context);
  switch (model.kind) {
    case "home":
      return renderHome(model.data, bind, ctx);
    case "addresses":
      return renderAddresses(model.data, bind, ctx);
    case "suggestions":
      return renderSuggestions(model.data, bind);
    case "resolved":
      return renderResolved(model.data, bind);
    case "selected":
      return renderSelected(model.data, bind, ctx);
    case "results":
      return renderResults(model.data, bind, ctx);
    case "menu":
      return renderMenu(model.data, bind, ctx);
    case "cart":
      return renderCart(model.data, bind, ctx);
    case "vouchers":
      return renderVouchers(model.data, bind, ctx);
    case "prompt":
      return renderPrompt(model.data, bind, ctx);
    case "payments":
      return renderPayments(model.data, bind, ctx);
    case "checkout":
      return renderCheckoutApproval(model.data, bind, ctx);
    case "address":
      return renderAddressApproval(model.data, bind);
    case "orders":
      return renderOrders(model.data, bind);
    case "history":
      return renderHistory(model.data, bind, ctx);
    case "tracking":
      return renderTracking(model.data);
    case "recovery":
      return renderRecovery(model.data, bind, ctx);
    case "delete":
      return renderDelete(model.data, bind);
    case "deleted":
      return renderDeleted(bind);
    case "ai":
      return renderAi(model.data, bind, ctx);
    case "aiFallback":
      return renderAiFallback(model.data, bind);
    case "cancelled":
      return renderCancelled(bind);
    default:
      return {
        text: "🍽️ View updated — tap below to go back.",
        reply_markup: new InlineKeyboard().text(
          "← Back",
          bind({ type: "back" }),
        ),
      };
  }
};
