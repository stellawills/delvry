const formats = {
  NGN: ["₦", 2],
  GHS: ["GH₵", 2],
  XAF: ["FCFA ", 0],
  XOF: ["CFA ", 0],
  EUR: ["€", 2],
  GBP: ["£", 2],
  USD: ["$", 2],
  CAD: ["CA$", 2],
  KES: ["KSh ", 2],
  ZAR: ["R", 2],
  MAD: ["MAD ", 2],
  EGP: ["E£", 2],
  PLN: ["zł", 2],
  RON: ["RON ", 2],
  UAH: ["₴", 2],
  JPY: ["¥", 0],
} as const;

export type CurrencyCode = keyof typeof formats;

export const DEFAULT_CURRENCIES: ReadonlySet<string> = new Set([
  "NGN",
  "GHS",
  "XAF",
  "XOF",
]);

export function isSupportedCurrency(
  currency: string,
  allowed: ReadonlySet<string> = DEFAULT_CURRENCIES,
) {
  return allowed.has(currency) && Object.hasOwn(formats, currency);
}

export function money(
  amount: number,
  currency: string,
  allowed: ReadonlySet<string> = DEFAULT_CURRENCIES,
) {
  if (!Number.isSafeInteger(amount) || !isSupportedCurrency(currency, allowed))
    throw Error("Invalid money");
  const [symbol, digits] = formats[currency as CurrencyCode];
  const value = Math.abs(amount);
  const scale = digits ? 10 ** digits : 1;
  return (
    (amount < 0 ? "-" : "") +
    symbol +
    Math.floor(value / scale).toLocaleString("en-US") +
    (digits ? "." + String(value % scale).padStart(digits, "0") : "")
  );
}
