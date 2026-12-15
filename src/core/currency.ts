const formats = {
  NGN: ["₦", 2],
  GHS: ["GH₵", 2],
  XAF: ["FCFA ", 0],
  XOF: ["CFA ", 0],
} as const;
export function money(amount: number, currency: string) {
  if (!Number.isSafeInteger(amount) || !Object.hasOwn(formats, currency))
    throw Error("Invalid money");
  const [symbol, digits] = formats[currency as keyof typeof formats];
  const value = Math.abs(amount);
  return (
    (amount < 0 ? "-" : "") +
    symbol +
    Math.floor(value / (digits ? 100 : 1)).toLocaleString("en-US") +
    (digits ? "." + String(value % 100).padStart(2, "0") : "")
  );
}
