import type { CartItem, CartOp } from "./protocol.ts";

/** 判断一份服务端点菜单是否已经反映了某个点菜单操作。 */
export function isCartOpApplied(items: CartItem[], op: CartOp): boolean {
  switch (op.type) {
    case "set": {
      const item = items.find((i) => i.dishId === op.dishId);
      return op.qty <= 0 ? !item : item?.qty === op.qty;
    }
    case "removeMany": {
      const ids = new Set(op.dishIds);
      return items.every((item) => !ids.has(item.dishId));
    }
    case "clear":
      return items.length === 0;
  }
}

function applyCartOp(items: CartItem[], op: CartOp, fallback: CartItem[]): CartItem[] {
  switch (op.type) {
    case "set": {
      const without = items.filter((item) => item.dishId !== op.dishId);
      if (op.qty <= 0) return without;
      const old = items.find((item) => item.dishId === op.dishId);
      const local = fallback.find((item) => item.dishId === op.dishId);
      return [
        ...without,
        {
          ...(old ?? local ?? { dishId: op.dishId, addedAt: op.ts }),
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
 * inflight 是按发送顺序排列的。快照只能确认一个连续前缀，遇到第一个
 * 未反映的操作就停止确认，避免空的旧快照错误地确认后续 clear 等操作。
 */
export function reconcileCartSnapshot(
  serverItems: CartItem[],
  inflight: CartOp[],
  outbox: CartOp[],
  fallback: CartItem[] = [],
): { items: CartItem[]; inflight: CartOp[] } {
  let confirmed = 0;
  while (confirmed < inflight.length && isCartOpApplied(serverItems, inflight[confirmed])) {
    confirmed += 1;
  }

  const pendingInflight = inflight.slice(confirmed);
  const pending = [...pendingInflight, ...outbox];
  let items = serverItems;
  for (const op of pending) items = applyCartOp(items, op, fallback);
  return { items, inflight: pendingInflight };
}
