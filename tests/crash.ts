import { openStorage } from "../src/storage/factory.js";
import { ordering } from "../src/core/ordering.js";
import { writeSync } from "node:fs";
const db = await openStorage(JSON.parse(process.env.TEST_CFG!));
const phase = process.argv[2];
let accepted = false;
const tx = db.transaction;
db.transaction = (owner, job) =>
  tx(owner, async (r) => {
    const result = await job(r);
    if (accepted && phase === "commit") process.exit(77);
    return result;
  });
const api = ordering(
  db,
  (_, job) =>
    job("g", async (name) => {
      if (name === "get_cart")
        return {
          cart_id: 1,
          address_id: 1,
          vendor_id: 7,
          vendor_name: "A",
          items: [{ quantity: 1 }],
        };
      if (name === "prepare_checkout")
        return {
          checkout_id: 1,
          expires_at: new Date(Date.now() + 60000).toISOString(),
          quote: {
            currency: "NGN",
            fingerprint: "a".repeat(64),
            amounts: { total: 100 },
          },
          payment: { label: "Wallet" },
        };
      if (name !== "confirm_checkout") throw Error("Unexpected request");
      if (phase === "before") process.exit(77);
      writeSync(1, "accepted");
      if (phase === "accepted") process.exit(77);
      accepted = true;
      return { order_id: 99 };
    }),
  "sandbox",
)({ sender: "321", chat: "321", private: true });
let ref = "";
await api.prepare(7, {}, async (card) => {
  ref = card.ref;
  return "1";
});
await api.act({ ref, kind: "checkout" }, "1", true);
