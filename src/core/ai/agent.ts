import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { Config } from "../../storage/types.js";
import type { ordering } from "../ordering.js";
import { DEFAULT_CURRENCIES, isSupportedCurrency } from "../currency.js";
import { entityIdSchema, type EntityId } from "../../providers/types.js";
import { model, type Choice, type Selection } from "./providers.js";

type Read = ReturnType<ReturnType<typeof ordering>>["read"];
const label = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[\p{L}\p{M}0-9 &'’(),./+-]+$/u)
  .refine((v) => !/\d{4,}/.test(v));
const option = z.object({
  id: entityIdSchema.optional(),
  vendor_id: entityIdSchema.optional(),
  item_id: entityIdSchema.optional(),
  name: label,
  price: z.number().int().nonnegative().optional(),
  currency: z.string().min(3).max(3).optional(),
});
const unsafe =
  /\b(?:pin|password|passcode|secret|otp|key|token|authorization|bearer|security|answer|voucher|card|account|bank|wallet|cvv|address|street|road|avenue|lane|close|drive|estate|house|suite|flat|apartment|deliver|delivery|phone|ignore|instruction[s]?|system|checkout|confirm|tool|prompt)\b/i;
const words = (v: string) =>
  v
    .toLowerCase()
    .split(/[^\p{L}0-9]+/u)
    .filter((w) => w.length > 1 && /\p{L}/u.test(w));
function catalog(
  raw: unknown,
  items: boolean,
  allowedCurrencies: ReadonlySet<string>,
) {
  const choices: Choice[] = [],
    ids = new Map<string, EntityId>();
  function visit(value: unknown, depth: number) {
    if (depth > 4 || choices.length >= 20) return;
    if (Array.isArray(value)) {
      for (const child of value.slice(0, 50)) visit(child, depth + 1);
      return;
    }
    if (!value || typeof value !== "object") return;
    const row = option.safeParse(value).data;
    const id = items ? row?.item_id : (row?.vendor_id ?? row?.id);
    if (id !== undefined && row && !unsafe.test(row.name)) {
      const ref = randomBytes(12).toString("base64url");
      ids.set(ref, id);
      choices.push({
        ref,
        name: row.name,
        ...(items &&
        row.currency &&
        isSupportedCurrency(row.currency, allowedCurrencies) &&
        row.price !== undefined
          ? { price: row.price, currency: row.currency }
          : {}),
      });
    }
    for (const k of items
      ? ["categories", "items", "menu"]
      : ["restaurants", "vendors"])
      visit((value as Record<string, unknown>)[k], depth + 1);
  }
  visit(raw, 0);
  return { choices, ids };
}
export function assistant(
  cfg: Config,
  request = fetch,
  clock = Date.now,
  options: { allowedCurrencies?: ReadonlySet<string> } = {},
) {
  const llm = model(cfg, request);
  const allowedCurrencies = options.allowedCurrencies ?? DEFAULT_CURRENCIES;
  const budgets = new Map<
    string,
    { until: number; requests: number; tokens: number }
  >();
  function sweep() {
    for (const [key, value] of budgets)
      if (value.until <= clock()) budgets.delete(key);
  }
  async function plan(
    user: string,
    text: string,
    address: EntityId | undefined,
    read: Read,
  ) {
    if (
      !llm ||
      address === undefined ||
      text.length > 160 ||
      unsafe.test(text) ||
      !/^[\p{L} 0-9&’',.!?-]+$/u.test(text) ||
      /\d{2}|\d\D+\d/.test(text)
    )
      throw Error("Use commands");
    const add = /^(?:please\s+)?(?:add|order|buy|get)\s+/i.test(text);
    const query = text
      .replace(
        /^(?:please\s+)?(?:add|order|buy|get|find|show|search for)\s+(?:me\s+)?/i,
        "",
      )
      .trim();
    const quantity = Number(query.match(/^([1-9])\s+/)?.[1] ?? 1);
    const food = query.replace(/^[1-9]\s+/, "");
    if (!words(food).length) throw Error("Missing food");
    sweep();
    const budget = budgets.get(user) ?? {
      until: clock() + 60000,
      requests: 0,
      tokens: 0,
    };
    budgets.set(user, budget);
    let steps = 0;
    function reserve(charge: number) {
      if (
        ++steps > cfg.LLM_MAX_STEPS ||
        budget.requests >= cfg.LLM_REQUESTS_PER_MINUTE ||
        budget.tokens + charge > cfg.LLM_TOKENS_PER_MINUTE
      )
        throw Error("Budget exhausted");
      budget.requests++;
      budget.tokens += charge;
    }
    async function choose(tool: Selection["tool"], raw: unknown) {
      const { choices, ids } = catalog(
        raw,
        tool === "select_item",
        allowedCurrencies,
      );
      if (!choices.length) throw Error("No options");
      // Only send terms that already occur in public catalog labels, never chat text.
      const labels = new Set(choices.flatMap((c) => words(c.name)));
      const keywords = words(food).filter((w) => labels.has(w));
      if (tool === "select_item" && !keywords.length)
        throw Error("No matching food");
      const selected = await llm!.select({ tool, choices, keywords }, reserve);
      const id = ids.get(selected);
      if (id === undefined) throw Error("Unknown reference");
      if (
        tool === "select_item" &&
        !words(choices.find((c) => c.ref === selected)!.name).some((w) =>
          keywords.includes(w),
        )
      )
        throw Error("Unrelated selection");
      return id;
    }
    const vendor = await choose(
      "select_restaurant",
      await read("search_restaurants", { query: food, address_id: address }),
    );
    const menu = await read("get_restaurant_menu", { vendor_id: vendor });
    if (!add) return { vendor, menu };
    const item = await choose("select_item", menu);
    return {
      vendor,
      menu,
      item: { item_id: item, quantity, type: "menu" as const },
    };
  }
  return { destination: llm?.destination, plan, sweep };
}
