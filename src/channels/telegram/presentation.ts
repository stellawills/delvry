import { InlineKeyboard } from "grammy";
import { money } from "../../core/currency.js";
import type { Args } from "../../providers/chowdeck.js";
import type { Action, Renderer } from "./commands.js";

type RecordLike = Record<string, unknown>;

const MAX_TEXT_LENGTH = 4000;
const MAX_LABEL_LENGTH = 48;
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

function formatMoneySafe(
  amount: unknown,
  currency: unknown,
): string | undefined {
  if (
    typeof amount !== "number" ||
    !Number.isSafeInteger(amount) ||
    typeof currency !== "string"
  )
    return undefined;
  try {
    return money(amount, currency);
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
  return `${iso} UTC (~${rel} left)`;
}

function formatKeyLabel(key: string): string {
  return key.replace(/[_-]+/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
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
  const id = asPositiveInt(entry.id);
  return id ? `Address #${id}` : "Saved address";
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
  id: number;
  menu_group_id: number;
  quantity: number;
  label?: string;
};

type MenuItemVariant = {
  buttonLabel: string;
  action: Extract<Action, { type: "add" }>;
};

function buildMenuItemVariants(
  entry: RecordLike,
  itemId: number,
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
    groupId: number;
    min: number;
    options: Array<{ id: number; groupId: number; name: string }>;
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
      asPositiveInt(rawGroup.menu_group_id) ?? asPositiveInt(rawGroup.id);
    if (!groupId) continue;
    const min =
      asNonNegativeInt(rawGroup.min_selection) ??
      asNonNegativeInt(rawGroup.min) ??
      (rawGroup.required === true || rawGroup.is_required === true ? 1 : 0);
    if (min <= 0) continue;

    const options: Array<{ id: number; groupId: number; name: string }> = [];
    for (const rawOpt of optionsRaw) {
      if (!isRecord(rawOpt)) continue;
      if (rawOpt.available === false || rawOpt.in_stock === false) continue;
      const optId =
        asPositiveInt(rawOpt.id) ??
        asPositiveInt(rawOpt.option_id) ??
        asPositiveInt(rawOpt.modifier_id);
      if (!optId) continue;
      options.push({
        id: optId,
        groupId: asPositiveInt(rawOpt.menu_group_id) ?? groupId,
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
          buttonLabel: label(`+ Add ${name}`),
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
        buttonLabel: label(`+ ${name} (${opt.name})`),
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
      modifierSummary: `Options: ${group.options.map((o) => o.name).join(", ")}`,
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
          chosenNames ? `+ ${name} (${chosenNames})` : `+ Add ${name}`,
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

function renderAddresses(data: unknown, bind: Parameters<Renderer>[1]) {
  const list = extractArray(data, [
    "addresses",
    "saved_addresses",
    "items",
    "data",
  ]);
  const kb = new InlineKeyboard();
  const lines = ["Saved Delivery Addresses"];

  let count = 0;
  for (const raw of list) {
    if (!isRecord(raw)) continue;
    const id = asPositiveInt(raw.id);
    if (!id) continue;
    count++;
    const desc = describeAddress(raw);
    lines.push(`${count}. ${desc}`);
    if (count <= MAX_LIST_BUTTONS) {
      kb.text(label(desc), bind({ type: "selectAddress", id })).row();
    }
  }

  if (count === 0) {
    lines.push("", "No saved addresses found yet.");
  }

  kb.text("+ Add Address", bind({ type: "prompt", field: "address" }));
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
  const lines = ["Address Suggestions"];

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
    lines.push(`${count}. ${desc}`);
    if (count <= MAX_LIST_BUTTONS) {
      kb.text(label(desc), bind({ type: "resolve", place_id: placeId })).row();
    }
  }

  if (count === 0) {
    lines.push("", "No matching addresses found. Try a more specific search.");
  }

  kb.text("Search again", bind({ type: "prompt", field: "address" })).text(
    "Saved addresses",
    bind({ type: "command", name: "address" }),
  );
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderResolved(data: unknown, bind: Parameters<Renderer>[1]) {
  const fields = extractResolvedAddressFields(data);
  const kb = new InlineKeyboard();
  if (!fields) {
    kb.text("Search again", bind({ type: "prompt", field: "address" })).text(
      "Saved addresses",
      bind({ type: "command", name: "address" }),
    );
    return {
      text: "Could not resolve complete address details. Please try another address search.",
      reply_markup: kb,
    };
  }

  const lines = [
    "Resolved Address",
    "",
    `Name: ${String(fields.pretty_name)}`,
    `Street: ${String(fields.street)}`,
    `City/State: ${String(fields.city)}, ${String(fields.state)}`,
    `Country: ${String(fields.country)}`,
    `Coordinates: ${String(fields.latitude)}, ${String(fields.longitude)}`,
  ];
  if (fields.house_number) lines.push(`House: ${String(fields.house_number)}`);
  if (fields.floor) lines.push(`Floor: ${String(fields.floor)}`);
  if (fields.direction) lines.push(`Directions: ${String(fields.direction)}`);
  if (fields.tag) lines.push(`Tag: ${String(fields.tag)}`);

  kb.text("Review & Save Address", bind({ type: "address", fields }))
    .row()
    .text("Search again", bind({ type: "prompt", field: "address" }))
    .text("Saved addresses", bind({ type: "command", name: "address" }));
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderSelected(data: unknown, bind: Parameters<Renderer>[1]) {
  const addressId = isRecord(data) ? asPositiveInt(data.address) : undefined;
  const kb = new InlineKeyboard()
    .text("Search restaurants", bind({ type: "prompt", field: "search" }))
    .text("Change address", bind({ type: "command", name: "address" }));
  return {
    text: addressId
      ? `Active delivery address set (#${addressId}). You can now search restaurants.`
      : "Active delivery address updated. You can now search restaurants.",
    reply_markup: kb,
  };
}

function renderResults(data: unknown, bind: Parameters<Renderer>[1]) {
  const record = isRecord(data) ? data : {};
  const page = asNonNegativeInt(record.page) ?? 0;
  const results = Array.isArray(record.results) ? record.results : [];
  const total = asNonNegativeInt(record.total) ?? results.length;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const lines = [
    `Restaurant Results (Page ${page + 1}/${totalPages}, ${total} total)`,
  ];
  const kb = new InlineKeyboard();

  let count = 0;
  for (const raw of results) {
    if (!isRecord(raw)) continue;
    const id = asPositiveInt(raw.id) ?? asPositiveInt(raw.vendor_id);
    if (!id) continue;
    count++;
    const name =
      asString(raw.name) ?? asString(raw.vendor_name) ?? `Restaurant #${id}`;
    const meta: string[] = [];
    const rating = asFiniteNumber(raw.rating);
    if (rating !== undefined) meta.push(`★ ${rating.toFixed(1)}`);
    const eta =
      asString(raw.eta) ??
      asString(raw.delivery_time) ??
      asString(raw.estimated_delivery_time);
    if (eta) meta.push(eta);
    const fee = formatMoneySafe(raw.delivery_fee, raw.currency);
    if (fee) meta.push(`Delivery ${fee}`);
    if (raw.is_open === false) meta.push("Closed");

    const num = page * PAGE_SIZE + count;
    lines.push(`${num}. ${name}${meta.length ? ` — ${meta.join(" · ")}` : ""}`);
    kb.text(label(name), bind({ type: "vendor", id })).row();
  }

  if (count === 0) {
    lines.push("", "No restaurants matched your search.");
  }

  const hasPrev = page > 0;
  const hasNext = (page + 1) * PAGE_SIZE < total;
  if (hasPrev || hasNext) {
    if (hasPrev) kb.text("◀ Previous", bind({ type: "page", page: page - 1 }));
    if (hasNext) kb.text("Next ▶", bind({ type: "page", page: page + 1 }));
    kb.row();
  }

  kb.text("New search", bind({ type: "prompt", field: "search" })).text(
    "View Cart",
    bind({ type: "command", name: "cart" }),
  );
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderMenu(data: unknown, bind: Parameters<Renderer>[1]) {
  const record = isRecord(data) ? data : undefined;
  const currency = record ? asString(record.currency) : undefined;
  const vendorName = record
    ? (asString(record.vendor_name) ?? asString(record.name))
    : undefined;

  const categoriesRaw = record
    ? extractArray(record, ["categories", "menu_categories"])
    : [];
  const categories: Array<{ id: number; name: string }> = [];
  const itemsRaw: unknown[] = [];

  if (Array.isArray(data)) {
    itemsRaw.push(...data);
  } else if (record) {
    itemsRaw.push(
      ...extractArray(record, ["items", "menu_items", "menu", "data"]),
    );
  }

  for (const rawCat of categoriesRaw) {
    if (!isRecord(rawCat)) continue;
    const id =
      asPositiveInt(rawCat.id) ?? asPositiveInt(rawCat.menu_category_id);
    const name = asString(rawCat.name) ?? asString(rawCat.title);
    if (id && name) categories.push({ id, name });
    const nested = extractArray(rawCat, ["items", "menu_items", "menus"]);
    if (itemsRaw.length === 0 && nested.length > 0) {
      itemsRaw.push(...nested);
    }
  }

  const lines = [vendorName ? `Menu — ${vendorName}` : "Restaurant Menu"];
  const kb = new InlineKeyboard();

  if (categories.length > 0) {
    lines.push("", "Categories available below:");
    let catBtns = 0;
    for (const cat of categories.slice(0, MAX_CATEGORY_BUTTONS)) {
      kb.text(label(cat.name, 24), bind({ type: "category", id: cat.id }));
      catBtns++;
      if (catBtns % 2 === 0) kb.row();
    }
    if (catBtns % 2 !== 0) kb.row();
  }

  let shownItems = 0;
  let totalButtons = 0;
  for (const rawItem of itemsRaw) {
    if (!isRecord(rawItem)) continue;
    const itemId = asPositiveInt(rawItem.item_id) ?? asPositiveInt(rawItem.id);
    if (!itemId) continue;
    shownItems++;
    const name =
      asString(rawItem.name) ?? asString(rawItem.title) ?? `Item #${itemId}`;
    const itemCurrency = asString(rawItem.currency) ?? currency;
    const price = formatMoneySafe(
      rawItem.price ?? rawItem.unit_price ?? rawItem.amount,
      itemCurrency,
    );
    const desc = asString(rawItem.description);
    const unavailable =
      rawItem.available === false || rawItem.in_stock === false;

    const { variants, modifierSummary } = unavailable
      ? { variants: [], modifierSummary: "Unavailable" }
      : buildMenuItemVariants(rawItem, itemId, name);

    lines.push(
      `${shownItems}. ${name}${price ? ` — ${price}` : ""}${unavailable ? " (Unavailable)" : ""}`,
    );
    if (desc) lines.push(`   ${clamp(desc, 120)}`);
    if (modifierSummary) lines.push(`   ${modifierSummary}`);

    for (const variant of variants) {
      if (totalButtons >= MAX_LIST_BUTTONS) break;
      kb.text(variant.buttonLabel, bind(variant.action)).row();
      totalButtons++;
    }
  }

  if (shownItems === 0) {
    lines.push("", "No menu items available in this view.");
  }

  kb.text("View Cart", bind({ type: "command", name: "cart" })).text(
    "Checkout",
    bind({ type: "command", name: "checkout" }),
  );
  return { text: clamp(lines.join("\n")), reply_markup: kb };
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

function renderCart(data: unknown, bind: Parameters<Renderer>[1]) {
  const record = isRecord(data) ? data : {};
  const vendorId = asPositiveInt(record.vendor_id);
  const vendorName = asString(record.vendor_name);
  const currency = asString(record.currency);
  const items = Array.isArray(record.items) ? record.items : [];
  const totalFormatted = formatMoneySafe(record.total, currency);
  const vendorNote = asString(record.customer_vendor_note);
  const deliveryNote = asString(record.customer_delivery_note);

  const lines = [
    vendorName
      ? `Cart — ${vendorName}`
      : vendorId
        ? `Cart — Vendor #${vendorId}`
        : "Your Cart",
    "",
  ];
  const kb = new InlineKeyboard();

  if (items.length === 0) {
    lines.push("Your cart is empty.");
    kb.text("Search restaurants", bind({ type: "prompt", field: "search" }));
    if (vendorId) {
      kb.row().text("Back to Menu", bind({ type: "vendor", id: vendorId }));
    }
    return { text: clamp(lines.join("\n")), reply_markup: kb };
  }

  items.forEach((raw, index) => {
    if (!isRecord(raw)) return;
    const itemId = asPositiveInt(raw.item_id) ?? asPositiveInt(raw.id);
    const qty = asNonNegativeInt(raw.quantity) ?? 1;
    const name =
      asString(raw.name) ??
      asString(raw.title) ??
      (itemId ? `Item #${itemId}` : `Item #${index + 1}`);
    const itemPrice = formatMoneySafe(
      raw.total ?? raw.subtotal ?? raw.price,
      currency,
    );
    const modText = formatItemModifiers(raw.modifiers);
    lines.push(
      `${index + 1}. ${name} ×${qty}${itemPrice ? ` — ${itemPrice}` : ""}`,
    );
    if (modText) lines.push(`   Modifiers: ${modText}`);
    if (index < MAX_LIST_BUTTONS) {
      if (qty > 1) {
        kb.text(
          `${index + 1}. -`,
          bind({ type: "quantity", index, quantity: qty - 1 }),
        );
      }
      if (qty < 50) {
        kb.text(
          `${index + 1}. +`,
          bind({ type: "quantity", index, quantity: qty + 1 }),
        );
      }
      kb.text(
        `${index + 1}. Remove`,
        bind({ type: "quantity", index, quantity: 0 }),
      ).row();
    }
  });

  if (vendorNote) lines.push("", `Vendor note: ${vendorNote}`);
  if (deliveryNote) lines.push(`Delivery note: ${deliveryNote}`);
  if (totalFormatted) lines.push("", `Subtotal: ${totalFormatted}`);

  kb.text("Vendor note", bind({ type: "prompt", field: "vendorNote" }))
    .text("Delivery note", bind({ type: "prompt", field: "deliveryNote" }))
    .row()
    .text("Vouchers", bind({ type: "command", name: "vouchers" }))
    .text("Checkout", bind({ type: "command", name: "checkout" }));
  if (vendorId) {
    kb.row().text("Back to Menu", bind({ type: "vendor", id: vendorId }));
  }
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderVouchers(data: unknown, bind: Parameters<Renderer>[1]) {
  const record = isRecord(data) ? data : {};
  const currency = asString(record.currency);
  const offers = extractArray(record.offers, ["offers", "vouchers", "data"]);
  const balances = extractArray(record.balances, [
    "balances",
    "vouchers",
    "data",
  ]);

  const lines = ["Vouchers"];
  const kb = new InlineKeyboard();
  let offerCount = 0;

  if (offers.length > 0) {
    lines.push("", "Available to claim:");
    for (const raw of offers) {
      if (!isRecord(raw)) continue;
      const code = asString(raw.code);
      if (!code) continue;
      offerCount++;
      const question = asString(raw.security_question);
      const amount = formatMoneySafe(
        raw.amount ?? raw.value ?? raw.discount,
        asString(raw.currency) ?? currency,
      );
      const desc = asString(raw.description) ?? asString(raw.title);
      lines.push(
        `• ${code}${amount ? ` (${amount})` : ""}${desc ? ` — ${desc}` : ""}${question ? " [Security question required]" : ""}`,
      );
      if (offerCount <= MAX_LIST_BUTTONS) {
        kb.text(
          label(`Claim ${code}`),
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
    lines.push("", "Your claimed vouchers:");
    for (const raw of balances) {
      if (!isRecord(raw)) continue;
      const code = asString(raw.code);
      if (!code || code.length > 100) continue;
      balanceCodes.push(code);
      const balance = formatMoneySafe(
        raw.balance ?? raw.amount ?? raw.value,
        asString(raw.currency) ?? currency,
      );
      lines.push(`• ${code}${balance ? ` — ${balance}` : ""}`);
      if (balanceCodes.length <= MAX_LIST_BUTTONS) {
        kb.text(
          label(`Apply ${code}`),
          bind({ type: "apply", codes: [code] }),
        ).row();
      }
    }
  }

  if (balanceCodes.length > 1) {
    kb.text(
      "Apply all claimed vouchers",
      bind({ type: "apply", codes: balanceCodes.slice(0, 10) }),
    ).row();
  }

  if (offerCount === 0 && balanceCodes.length === 0) {
    lines.push("", "No vouchers available right now.");
  } else {
    kb.text("Clear applied vouchers", bind({ type: "apply", codes: [] })).row();
  }

  kb.text("Back to Cart", bind({ type: "command", name: "cart" })).text(
    "Checkout",
    bind({ type: "command", name: "checkout" }),
  );
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderPrompt(data: unknown) {
  const record = isRecord(data) ? data : {};
  const field = asString(record.field) ?? "";
  const question = asString(record.question);

  let text: string;
  switch (field) {
    case "address":
      text =
        "Reply directly to this message with the address or landmark you want to search for.";
      break;
    case "search":
      text =
        "Reply directly to this message with the food or restaurant name to search.";
      break;
    case "vendorNote":
      text =
        "Reply directly to this message with your note for the restaurant.";
      break;
    case "deliveryNote":
      text =
        "Reply directly to this message with delivery instructions for the rider.";
      break;
    case "tip":
      text =
        "Reply directly to this message with your tip amount as integer minor units (e.g. 50000 for ₦500.00, 100 for GH₵1.00, 500 for CFA 500, or 0 for no tip).";
      break;
    case "order":
      text =
        "Reply directly to this message with the Chowdeck order ID from your order history so we can verify ownership and attach tracking.";
      break;
    case "answer":
      text = [
        "Voucher Security Question",
        "",
        question ? `Question: ${question}` : "Enter the security answer.",
        "",
        "Reply directly to this message with your answer. Your answer is sent only to claim the voucher and will not be echoed or stored.",
      ].join("\n");
      break;
    default:
      text = "Reply directly to this message with your input.";
      break;
  }
  return { text: clamp(text) };
}

type PaymentOption =
  | { kind: "wallet"; label: string; balance?: string; eligible: boolean }
  | {
      kind: "card";
      id: number;
      label: string;
      eligible: boolean;
      canSplit: boolean;
    };

function extractPaymentOptions(
  rawOptions: unknown,
  currency: string | undefined,
): PaymentOption[] {
  const result: PaymentOption[] = [];

  const isEligible = (obj: RecordLike) =>
    obj.eligible !== false &&
    obj.available !== false &&
    obj.enabled !== false &&
    obj.disabled !== true;

  const parseCard = (obj: RecordLike, walletAvailable: boolean) => {
    const id =
      asPositiveInt(obj.id) ??
      asPositiveInt(obj.card_id) ??
      asPositiveInt(obj.payment_method_id);
    if (!id) return;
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
          ),
          eligible: isEligible(raw),
        });
      } else if (method === "card" || asPositiveInt(raw.card_id)) {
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
    if (list.length > 0) return extractPaymentOptions(list, currency);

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

function renderPayments(data: unknown, bind: Parameters<Renderer>[1]) {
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

  const lines = ["Select Payment Method", ""];
  const vendorName = asString(cartData.vendor_name);
  if (vendorName) lines.push(`Vendor: ${vendorName}`);
  lines.push(`Items: ${items.length}`);
  const subtotalText = formatMoneySafe(cartTotal, currency);
  if (subtotalText) lines.push(`Cart total: ${subtotalText}`);
  const tipText = formatMoneySafe(tip, currency);
  if (tip > 0 && tipText) lines.push(`Tip: ${tipText}`);
  if (codes.length > 0) lines.push(`Vouchers: ${codes.join(", ")}`);
  const estTotal =
    cartTotal !== undefined
      ? formatMoneySafe(cartTotal + tip, currency)
      : undefined;
  if (estTotal) lines.push(`Estimated total before quote: ${estTotal}`);

  const options = extractPaymentOptions(record.options, currency);
  const kb = new InlineKeyboard();
  let eligibleCount = 0;

  if (options.length > 0) {
    lines.push("", "Available payment options:");
    for (const opt of options) {
      if (opt.kind === "wallet") {
        lines.push(
          `• ${opt.label}${opt.balance ? ` (${opt.balance})` : ""}${opt.eligible ? "" : " — Unavailable"}`,
        );
        if (opt.eligible) {
          eligibleCount++;
          kb.text(
            label(`Pay with ${opt.label}`),
            bind({ type: "payment", method: "wallet" }),
          ).row();
        }
      } else {
        lines.push(`• ${opt.label}${opt.eligible ? "" : " — Unavailable"}`);
        if (opt.eligible) {
          eligibleCount++;
          kb.text(
            label(`Pay with ${opt.label}`),
            bind({
              type: "payment",
              method: "card",
              card: opt.id,
              split: false,
            }),
          ).row();
          if (opt.canSplit) {
            kb.text(
              label(`Split: Wallet + ${opt.label}`),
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
    lines.push("", "No eligible payment methods are available for this order.");
  }

  kb.text("Set Tip", bind({ type: "prompt", field: "tip" }))
    .text("Vouchers", bind({ type: "command", name: "vouchers" }))
    .row()
    .text("Back to Cart", bind({ type: "command", name: "cart" }));
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderCheckoutApproval(data: unknown, bind: Parameters<Renderer>[1]) {
  const record = isRecord(data) ? data : {};
  const cartData = isRecord(record.cart) ? record.cart : {};
  const amounts = isRecord(record.amounts) ? record.amounts : {};
  const currency = asString(record.currency);
  const totalText =
    asString(record.total) ??
    formatMoneySafe(amounts.total, currency) ??
    "Unknown";
  const paymentLabel = asString(record.payment) ?? "Selected payment method";
  const expiryText = formatExpiry(record.expires);

  const lines = ["Checkout Summary — Confirm & Pay", ""];
  const vendorName = asString(cartData.vendor_name);
  if (vendorName) lines.push(`Vendor: ${vendorName}`);
  const addressLabel = isRecord(cartData.address)
    ? describeAddress(cartData.address)
    : asString(cartData.address);
  if (addressLabel) lines.push(`Address: ${addressLabel}`);
  else if (cartData.address_id !== undefined)
    lines.push(`Address ID: #${String(cartData.address_id)}`);

  const items = Array.isArray(cartData.items) ? cartData.items : [];
  if (items.length > 0) {
    lines.push("", "Items:");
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
      if (modText) lines.push(`   Modifiers: ${modText}`);
    });
  }

  const vendorNote = asString(cartData.customer_vendor_note);
  const deliveryNote = asString(cartData.customer_delivery_note);
  if (vendorNote) lines.push(`Vendor note: ${vendorNote}`);
  if (deliveryNote) lines.push(`Delivery note: ${deliveryNote}`);

  const breakdownLines: string[] = [];
  for (const [key, value] of Object.entries(amounts)) {
    if (key === "total") continue;
    const formatted = formatMoneySafe(value, currency);
    if (formatted) breakdownLines.push(`${formatKeyLabel(key)}: ${formatted}`);
  }
  if (breakdownLines.length > 0) {
    lines.push("", "Amounts:", ...breakdownLines);
  }

  lines.push("", `Total: ${totalText}`);
  if (currency) lines.push(`Currency: ${currency}`);
  lines.push(`Payment: ${paymentLabel}`);
  if (expiryText) lines.push(`Quote expires: ${expiryText}`);

  const kb = new InlineKeyboard()
    .text("✅ Confirm & Pay", bind({ type: "approve" }))
    .text("❌ Cancel", bind({ type: "cancel" }));
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderAddressApproval(data: unknown, bind: Parameters<Renderer>[1]) {
  const record = isRecord(data) ? data : {};
  const expiryText = formatExpiry(record.expires);

  const lines = ["Confirm Saving Delivery Address", ""];
  const pairs: Array<[string, unknown]> = [
    ["Name", record.pretty_name],
    ["Tag", record.tag],
    ["Street", record.street],
    ["House", record.house_number],
    ["Floor", record.floor],
    ["Directions", record.direction],
    ["City", record.city],
    ["State", record.state],
    ["Country", record.country],
  ];
  for (const [heading, val] of pairs) {
    const str = asString(val);
    if (str) lines.push(`${heading}: ${str}`);
  }
  const lat = asFiniteNumber(record.latitude);
  const lng = asFiniteNumber(record.longitude);
  if (lat !== undefined && lng !== undefined) {
    lines.push(`Coordinates: ${lat}, ${lng}`);
  }
  if (expiryText) lines.push("", `Expires: ${expiryText}`);

  const kb = new InlineKeyboard()
    .text("✅ Confirm & Save", bind({ type: "approve" }))
    .text("❌ Cancel", bind({ type: "cancel" }));
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderOrders(data: unknown, bind: Parameters<Renderer>[1]) {
  const list = Array.isArray(data) ? data : [];
  const lines = ["Your Orders"];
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
    lines.push(`${count}. ${vendor} — ${status} (Payment: ${payment})`);
    if (count <= MAX_LIST_BUTTONS) {
      kb.text(
        label(`Track: ${vendor} (${status})`),
        bind({ type: "track", key }),
      ).row();
    }
  }

  if (count === 0) {
    lines.push("", "No orders found in this session.");
    kb.text("Search restaurants", bind({ type: "prompt", field: "search" }));
  }
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderHistory(data: unknown, bind: Parameters<Renderer>[1]) {
  const list = Array.isArray(data) ? data : [];
  const lines = ["Past Orders — Reorder"];
  const kb = new InlineKeyboard();

  let count = 0;
  for (const raw of list) {
    if (!isRecord(raw)) continue;
    const key = asString(raw.key);
    if (!key) continue;
    count++;
    const vendor = asString(raw.vendor) ?? "Order";
    const total = formatMoneySafe(raw.total, raw.currency);
    lines.push(`${count}. ${vendor}${total ? ` — ${total}` : ""}`);
    if (count <= MAX_LIST_BUTTONS) {
      kb.text(
        label(total ? `Reorder: ${vendor} (${total})` : `Reorder: ${vendor}`),
        bind({ type: "reorder", key }),
      ).row();
    }
  }

  if (count === 0) {
    lines.push("", "No previous orders found to reorder.");
    kb.text("Search restaurants", bind({ type: "prompt", field: "search" }));
  }
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderTracking(data: unknown) {
  const record = isRecord(data) ? data : {};
  const paymentRaw = asString(record.payment_status) ?? "pending";
  const paymentLabel =
    paymentRaw === "paid"
      ? "Paid (verified)"
      : paymentRaw === "failed"
        ? "Failed"
        : "Pending verification";
  const fulfillment = asString(record.fulfillment_status) ?? "unknown";
  const isTerminal = Boolean(record.is_terminal);
  const pin =
    typeof record.pin === "string" || typeof record.pin === "number"
      ? String(record.pin).trim()
      : "";

  const lines = [
    isTerminal ? "Order Status (Completed)" : "Live Order Tracking",
    "",
    `Payment: ${paymentLabel}`,
    `Order status: ${formatKeyLabel(fulfillment)}`,
  ];

  if (pin) {
    lines.push("", `Private Delivery PIN (keep private): ${pin}`);
  }

  if (Array.isArray(record.timeline)) {
    const events = record.timeline.filter(
      (entry): entry is RecordLike =>
        isRecord(entry) && entry.time !== null && entry.time !== undefined,
    );
    if (events.length > 0) {
      lines.push("", "Timeline:");
      for (const event of events) {
        const time = asString(event.time) ?? String(event.time);
        const detail =
          asString(event.title) ??
          asString(event.status) ??
          asString(event.label) ??
          asString(event.description) ??
          asString(event.message) ??
          "Update";
        lines.push(`• ${time} — ${detail}`);
      }
    }
  }

  return { text: clamp(lines.join("\n")) };
}

function renderRecovery(data: unknown, bind: Parameters<Renderer>[1]) {
  const record = isRecord(data) ? data : {};
  const warning =
    asString(record.warning) ??
    "Check Chowdeck order history or support. Placing another order could charge you twice.";
  const orderId =
    typeof record.order === "string" || typeof record.order === "number"
      ? asString(String(record.order))
      : undefined;
  const status = asString(record.status) ?? "uncertain";

  const lines = [
    "⚠️ Unresolved Checkout Attempt",
    "",
    `Status: ${status}`,
    ...(orderId ? [`Recorded Order ID: ${orderId}`] : []),
    "",
    warning,
    "",
    "New checkouts are paused until this attempt is resolved. Please check your Chowdeck app order history or contact Chowdeck support first.",
  ];

  const kb = new InlineKeyboard()
    .text("Enter Order ID to verify", bind({ type: "prompt", field: "order" }))
    .row();

  if (!orderId) {
    kb.text(
      "I checked Chowdeck — No order placed",
      bind({ type: "checkedNoOrder" }),
    );
  }

  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderDelete(data: unknown, bind: Parameters<Renderer>[1]) {
  const deferred = isRecord(data) && Boolean(data.deferred);
  const lines = [
    "Delete Your Local Data",
    "",
    "Confirming will erase your OAuth credentials, active session, pending approvals, and saved order history.",
  ];
  if (deferred) {
    lines.push(
      "",
      "Note: You have an unresolved checkout attempt. To prevent accidental duplicate charges, minimal recovery records (your owner mapping, guarded attempt, and duplicate-charge guard) will be retained until that attempt is resolved, then removed automatically.",
    );
  }
  const kb = new InlineKeyboard().text(
    "Confirm Delete My Data",
    bind({ type: "erase" }),
  );
  return { text: clamp(lines.join("\n")), reply_markup: kb };
}

function renderDeleted() {
  return {
    text: "Your local data has been deleted. Any unresolved checkout recovery guard remains protected until resolved. Send /login anytime to reconnect.",
  };
}

function renderAi(data: unknown) {
  const record = isRecord(data) ? data : {};
  const available = Boolean(record.available);
  if (!available) {
    return {
      text: "AI chat mode is not available. All ordering commands (/address, /search, /cart, /vouchers, /checkout, /track, /reorder) work directly without AI.",
    };
  }
  const linked = record.linked !== false;
  const enabled = Boolean(record.enabled);
  const requiresConsent = Boolean(record.requiresConsent);
  const provider = asString(record.provider);
  const modelName = asString(record.model);
  const endpoint = asString(record.endpoint);
  const destinationLines: string[] = [];
  if (provider) destinationLines.push(`Provider: ${provider}`);
  if (modelName) destinationLines.push(`Model: ${modelName}`);
  if (endpoint) destinationLines.push(`Endpoint: ${endpoint}`);

  if (!linked) {
    return {
      text: clamp(
        [
          "AI Chat Mode",
          "",
          "Link your Chowdeck account with /login before enabling AI chat mode.",
          ...(destinationLines.length > 0 ? ["", ...destinationLines] : []),
        ].join("\n"),
      ),
    };
  }
  if (enabled) {
    return {
      text: clamp(
        [
          "AI Chat Mode: Enabled",
          ...(destinationLines.length > 0 ? ["", ...destinationLines] : []),
          "",
          "Checkout confirmations and address saves still require your button tap. Send /ai off anytime to disable and clear AI state.",
        ].join("\n"),
      ),
    };
  }
  if (requiresConsent) {
    return {
      text: clamp(
        [
          "AI Chat Mode — Opt-In Disclosure",
          ...(destinationLines.length > 0 ? ["", ...destinationLines] : []),
          "",
          "Enabling AI sends only filtered food keywords and opaque restaurant/menu choices to the configured model above. Addresses, payment details, voucher answers, and delivery PINs are excluded, and final approvals always require your button tap.",
          "",
          "Send /ai on within 5 minutes to confirm opt-in, or continue using commands directly without AI.",
        ].join("\n"),
      ),
    };
  }
  return {
    text: clamp(
      [
        "AI Chat Mode: Disabled",
        ...(destinationLines.length > 0 ? ["", ...destinationLines] : []),
        "",
        "Send /ai to review disclosure before enabling, or use commands directly.",
      ].join("\n"),
    ),
  };
}

function renderAiFallback(data: unknown, bind: Parameters<Renderer>[1]) {
  const record = isRecord(data) ? data : {};
  const commandsList = Array.isArray(record.commands)
    ? record.commands.filter((c): c is string => typeof c === "string")
    : ["/address", "/search", "/cart", "/checkout"];
  const kb = new InlineKeyboard()
    .text("Address", bind({ type: "command", name: "address" }))
    .text("Search", bind({ type: "command", name: "search" }))
    .row()
    .text("Cart", bind({ type: "command", name: "cart" }))
    .text("Checkout", bind({ type: "command", name: "checkout" }));
  return {
    text: clamp(
      [
        "AI could not handle that request directly. Use the ordering commands below to continue:",
        commandsList.join(" · "),
      ].join("\n"),
    ),
    reply_markup: kb,
  };
}

function renderCancelled(bind: Parameters<Renderer>[1]) {
  const kb = new InlineKeyboard()
    .text("View Cart", bind({ type: "command", name: "cart" }))
    .text("Saved addresses", bind({ type: "command", name: "address" }));
  return {
    text: "Action cancelled. No changes were submitted.",
    reply_markup: kb,
  };
}

export const render: Renderer = (model, bind) => {
  switch (model.kind) {
    case "addresses":
      return renderAddresses(model.data, bind);
    case "suggestions":
      return renderSuggestions(model.data, bind);
    case "resolved":
      return renderResolved(model.data, bind);
    case "selected":
      return renderSelected(model.data, bind);
    case "results":
      return renderResults(model.data, bind);
    case "menu":
      return renderMenu(model.data, bind);
    case "cart":
      return renderCart(model.data, bind);
    case "vouchers":
      return renderVouchers(model.data, bind);
    case "prompt":
      return renderPrompt(model.data);
    case "payments":
      return renderPayments(model.data, bind);
    case "checkout":
      return renderCheckoutApproval(model.data, bind);
    case "address":
      return renderAddressApproval(model.data, bind);
    case "orders":
      return renderOrders(model.data, bind);
    case "history":
      return renderHistory(model.data, bind);
    case "tracking":
      return renderTracking(model.data);
    case "recovery":
      return renderRecovery(model.data, bind);
    case "delete":
      return renderDelete(model.data, bind);
    case "deleted":
      return renderDeleted();
    case "ai":
      return renderAi(model.data);
    case "aiFallback":
      return renderAiFallback(model.data, bind);
    case "cancelled":
      return renderCancelled(bind);
    default:
      return {
        text: "Updated view unavailable. Use a command such as /address, /search, /cart, or /track to continue.",
      };
  }
};
