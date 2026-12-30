import assert from "node:assert/strict";
import test from "node:test";
// @ts-expect-error Node's strip-types test runner resolves the explicit TypeScript extension.
import { reconcileCartSnapshot, withCartId } from "./cart-sync.ts";
import type { CartItem, CartOp } from "./protocol";

const item = (dishId: string, qty: number): CartItem => ({
  dishId,
  qty,
  addedAt: 1,
});

test("a matching snapshot cannot confirm a sent operation without its ID", () => {
  const op: CartOp = { type: "set", opId: "a", dishId: "90", qty: 1, ts: 10 };
  const first = reconcileCartSnapshot([], [op], [], [item("90", 1)]);

  assert.deepEqual(first.items, [item("90", 1)]);
  assert.deepEqual(first.inflight, [op]);

  const matching = reconcileCartSnapshot([item("90", 1)], first.inflight, []);
  assert.deepEqual(matching.inflight, [op]);
  const confirmed = reconcileCartSnapshot([item("90", 1)], matching.inflight, [], [], op.opId);
  assert.deepEqual(confirmed.items, [item("90", 1)]);
  assert.deepEqual(confirmed.inflight, []);
});

test("only the addressed receipt settles and a rejection restores the server quantity", () => {
  const first: CartOp = { type: "set", opId: "a", dishId: "90", qty: 1, ts: 10 };
  const second: CartOp = { type: "set", opId: "b", dishId: "91", qty: 2, ts: 11 };
  const result = reconcileCartSnapshot(
    [item("90", 4)],
    [first, second],
    [],
    [item("90", 1), item("91", 2)],
    first.opId,
  );

  assert.deepEqual(result.inflight, [second]);
  assert.deepEqual(result.items, [item("90", 4), item("91", 2)]);
  const duplicate = reconcileCartSnapshot([item("90", 4)], result.inflight, [], result.items, first.opId);
  assert.deepEqual(duplicate, result);
});

test("an old empty snapshot cannot confirm clear behind an earlier pending set", () => {
  const setOp: CartOp = { type: "set", opId: "a", dishId: "90", qty: 1, ts: 10 };
  const clearOp: CartOp = { type: "clear", opId: "b", ts: 11 };
  const result = reconcileCartSnapshot([], [setOp, clearOp], []);

  assert.deepEqual(result.items, []);
  assert.deepEqual(result.inflight, [setOp, clearOp]);
  const rejected = reconcileCartSnapshot([], result.inflight, [], [], clearOp.opId);
  assert.deepEqual(rejected.inflight, [setOp]);
  assert.equal(rejected.items[0].qty, 1);
});

test("replays an operation moved back to outbox after a disconnect", () => {
  const op = withCartId({ type: "set", dishId: "92", qty: 1, ts: 12 });
  const result = reconcileCartSnapshot([], [], [op], [item("92", 1)]);

  assert.deepEqual(result.items, [item("92", 1)]);
  assert.deepEqual(result.inflight, []);
});

test("legacy operations acquire distinct IDs once, even with the same timestamp", () => {
  const legacy = { type: "clear", ts: 1 } as const;
  const first = withCartId(legacy);
  assert.ok(first.opId);
  assert.notEqual(withCartId(legacy).opId, first.opId);
  assert.equal(withCartId(JSON.parse(JSON.stringify(first))).opId, first.opId);
});
