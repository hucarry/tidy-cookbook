import type { CartAction, CartItem, CartOp } from "./protocol.ts";

/** 旧缓存没有 opId。只在入队或首次读回旧操作时分配，保留已发操作的 ID。 */
export function withCartId(op: CartAction & { opId?: string }): CartOp {
  const opId = typeof op.opId === "string" && op.opId
    ? op.opId
    : globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return { ...op, opId };
}

function applyCartOp(items: CartItem[], op: CartOp, fallback: CartItem[]): CartItem[] {
  switch (op.type) {
    case "set": {
      if (op.qty <= 0) return items.filter((item) => item.dishId !== op.dishId);
      if (items.some((item) => item.dishId === op.dishId)) {
        return items.map((item) => item.dishId === op.dishId ? { ...item, qty: op.qty } : item);
      }
      const local = fallback.find((item) => item.dishId === op.dishId);
      return [
        ...items,
        {
          ...(local ?? { addedAt: op.ts }),
          dishId: op.dishId,
          qty: op.qty,
        },
      ];
    }
    case "removeMany": {
      const ids = new Set(op.dishIds);
      return items.filter((item) => !ids.has(item.dishId));
    }
    case "clear":
      return [];
  }
}

/**
 * 把本地尚未确认的操作重新叠到服务端快照上。
 *
 * 快照可能来自其他设备，不能按数量推断操作是否成功。
 * 收到 ack / reject 才移除对应的 inflight，其余操作按原顺序重放。
 */
export function reconcileCartSnapshot(
  serverItems: CartItem[],
  inflight: CartOp[],
  outbox: CartOp[],
  fallback: CartItem[] = [],
  settledId?: string,
): { items: CartItem[]; inflight: CartOp[] } {
  const pendingInflight = settledId ? inflight.filter((op) => op.opId !== settledId) : inflight;
  const pending = [...pendingInflight, ...outbox];
  let items = serverItems;
  for (const op of pending) items = applyCartOp(items, op, fallback);
  return { items, inflight: pendingInflight };
}
