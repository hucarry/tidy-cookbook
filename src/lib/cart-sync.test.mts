import assert from "node:assert/strict";
import test from "node:test";
// @ts-expect-error Node's strip-types test runner resolves the explicit TypeScript extension.
import { reconcileCartSnapshot } from "./cart-sync.ts";
import type { CartItem, CartOp } from "./protocol";

const item = (dishId: string, qty: number): CartItem => ({
  dishId,
  qty,
  addedAt: 1,
});

test("replays a sent operation over an empty snapshot until it is confirmed", () => {
  const op: CartOp = { type: "set", dishId: "90", qty: 1, ts: 10 };
  const first = reconcileCartSnapshot([], [op], [], [item("90", 1)]);

  assert.deepEqual(first.items, [item("90", 1)]);
  assert.deepEqual(first.inflight, [op]);

  const confirmed = reconcileCartSnapshot([item("90", 1)], first.inflight, []);
  assert.deepEqual(confirmed.items, [item("90", 1)]);
  assert.deepEqual(confirmed.inflight, []);
});

test("only confirms the reflected prefix and preserves later local operations", () => {
  const first: CartOp = { type: "set", dishId: "90", qty: 1, ts: 10 };
  const second: CartOp = { type: "set", dishId: "91", qty: 2, ts: 11 };
  const result = reconcileCartSnapshot(
    [item("90", 1)],
    [first, second],
    [],
    [item("90", 1), item("91", 2)],
  );

  assert.deepEqual(result.inflight, [second]);
  assert.deepEqual(result.items, [item("90", 1), item("91", 2)]);
});

test("an old empty snapshot cannot confirm clear behind an earlier pending set", () => {
  const setOp: CartOp = { type: "set", dishId: "90", qty: 1, ts: 10 };
  const clearOp: CartOp = { type: "clear", ts: 11 };
  const result = reconcileCartSnapshot([], [setOp, clearOp], []);

  assert.deepEqual(result.items, []);
  assert.deepEqual(result.inflight, [setOp, clearOp]);
});

test("replays an operation moved back to outbox after a disconnect", () => {
  const op: CartOp = { type: "set", dishId: "92", qty: 1, ts: 12 };
  const result = reconcileCartSnapshot([], [], [op], [item("92", 1)]);

  assert.deepEqual(result.items, [item("92", 1)]);
  assert.deepEqual(result.inflight, []);
});
