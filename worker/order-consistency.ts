/**
 * 下单幂等所需的纯函数。点菜单的 updated_at 是这道菜当前状态的版本，
 * 将它和请求内容一起作为幂等指纹，避免两个不同 reqId 重放同一份点菜单。
 */

export type OrderLine = { dishId: string; qty: number };
export type CartVersion = { dishId: string; qty: number; updatedAt: number };

/** 请求的份数必须仍然存在于当前点菜单中。 */
export function hasCartQuantities(cart: readonly CartVersion[], requested: readonly OrderLine[]) {
  const available = new Map(cart.map((item) => [item.dishId, item.qty]));
  return requested.every((item) => (available.get(item.dishId) ?? 0) >= item.qty);
}

/**
 * 用厨房、目标餐次、请求菜品和各菜的点菜单版本生成稳定指纹。
 * 排序后再编码，保证同一请求换菜品顺序也能命中幂等记录。
 */
export function placeOrderKey(
  kitchenId: string,
  date: string,
  slot: number,
  requested: readonly OrderLine[],
  cart: readonly CartVersion[],
) {
  const lines = [...requested]
    .sort((a, b) => a.dishId.localeCompare(b.dishId))
    .map((item) => `${item.dishId}=${item.qty}`)
    .join(",");
  const versions = [...cart]
    .sort((a, b) => a.dishId.localeCompare(b.dishId))
    .map((item) => `${item.dishId}=${item.qty}@${item.updatedAt}`)
    .join(",");
  return `place:${kitchenId}:${date}:${slot}:${lines}|${versions}`;
}
