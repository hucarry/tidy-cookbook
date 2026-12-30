import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { hasCartQuantities, placeOrderKey } from "../worker/order-consistency.ts";

const kitchenDo = await readFile(new URL("../worker/kitchen-do.ts", import.meta.url), "utf8");
const workerIndex = await readFile(new URL("../worker/index.ts", import.meta.url), "utf8");

test("a consumed cart version cannot satisfy a repeated order", () => {
  const first = [{ dishId: "1", qty: 1, updatedAt: 100 }];
  const request = [{ dishId: "1", qty: 1 }];
  assert.equal(hasCartQuantities(first, request), true);
  assert.equal(hasCartQuantities([], request), false);
  assert.notEqual(
    placeOrderKey("main", "2026-12-30", 3, request, first),
    placeOrderKey("main", "2026-12-30", 3, request, [{ dishId: "1", qty: 0, updatedAt: 101 }]),
  );
});

test("order writes record both request and cart-version idempotency", () => {
  assert.match(kitchenDo, /placeOrderKey\(K, op\.date, op\.slot, items, cart\)/);
  assert.match(kitchenDo, /if \(orderKey !== op\.reqId\) stmts\.push\(this\.opSeen\(orderKey, mealId, now\)\)/);
  assert.match(kitchenDo, /hasCartQuantities\(cart, items\)/);
});

test("deleted or merged meals cannot provide review ratings", () => {
  assert.match(kitchenDo, /DELETE FROM meal_review WHERE meal_id = \? AND kitchen_id = \?/g);
  assert.match(workerIndex, /JOIN meal m ON m\.id = r\.meal_id AND m\.kitchen_id = r\.kitchen_id/);
});
