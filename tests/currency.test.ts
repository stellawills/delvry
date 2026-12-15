import { expect, it } from "vitest";
import { money } from "../src/core/currency.js";
it("formats supported minor units and rejects invalid amounts", () => {
  expect(money(100000, "NGN")).toBe("₦1,000.00");
  expect(money(101, "GHS")).toBe("GH₵1.01");
  expect(money(1000, "XAF")).toBe("FCFA 1,000");
  expect(money(1000, "XOF")).toBe("CFA 1,000");
  expect(() => money(1, "USD")).toThrow();
  expect(() => money(0.1, "NGN")).toThrow();
});
