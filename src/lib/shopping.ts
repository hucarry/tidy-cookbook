import { dishById } from "../data/dishes";
import type { Dish, IngredientGroup } from "../data/types";
import type { BoughtMark, Meal, MealItem } from "./protocol";

export type ShopItem = {
  name: string;
  amount: string;
  from: string[];
};

/** 待吃订单的买菜清单项：多带一个「这个食材出现在哪些订单」 */
export type MealShopItem = ShopItem & { mealIds: string[] };

type ShoppingRow = { dish: Dish; qty: number; mealId?: string };

const GROUP_ORDER: IngredientGroup["group"][] = ["主料", "辅料", "调料"];

/** "半小勺" → [0.5, "小勺"]；"适量" → null。「各」随单位保留，避免与总量混加。 */
function parseAmount(raw: string): [number, string] | null {
  const m = raw.match(/^(各?)(半|[\d.]+)\s*(.*)$/);
  if (!m) return null;
  const [, prefix, amount, unit] = m;
  const n = amount === "半" ? 0.5 : Number(amount);
  return Number.isFinite(n) ? [n, prefix + unit.trim()] : null;
}

function formatAmount(n: number, key: string) {
  const prefix = key.startsWith("各") ? "各" : "";
  const unit = key.slice(prefix.length);
  const amount = n === 0.5 && /^[\u4e00-\u9fff]/.test(unit) ? "半" : Number(n.toFixed(10));
  return `${prefix}${amount}${unit}`;
}

/**
 * 把点菜单里所有菜的食材合并成一张买菜清单。
 * 同名同单位的累加（按份数倍乘），单位不一致或「适量」这类就并排列出。
 */
export function buildShoppingList(
  rows: { dish: Dish; qty: number }[],
): { group: IngredientGroup["group"]; items: ShopItem[] }[] {
  return build(rows);
}

function mealRows(items: readonly MealItem[], mealId?: string): ShoppingRow[] {
  const rows: ShoppingRow[] = [];
  for (const it of items) {
    const dish = dishById.get(it.dishId);
    if (dish) rows.push({ dish, qty: it.qty, mealId });
  }
  return rows;
}

/**
 * 把所有待吃订单的食材合并成一张买菜清单（订单类的 buildShoppingList）。
 * 食材名取自 dishes.ts 的 parseIngredients，与 worker/kitchen-do.ts 的 DISH_INGREDIENTS 同一规则，
 * 所以这里的 (mealId, name) 与服务端 shopping_done 的键一致。
 */
export function buildMealShoppingList(
  meals: Meal[],
): { group: IngredientGroup["group"]; items: MealShopItem[] }[] {
  return build(meals.flatMap((m) => mealRows(m.items, m.id)));
}

/** 对比同一订单改动前后的需求。任一单位用量或文字用量的份数增加，旧勾选就不足以覆盖。 */
export function increasedIngredientNames(before: readonly MealItem[], after: readonly MealItem[]): Set<string> {
  const previous = accumulate(mealRows(before));
  const increased = new Set<string>();
  const grew = (old: Map<string, number>, next: Map<string, number>) =>
    [...next].some(([key, qty]) => qty > (old.get(key) ?? 0));

  for (const [name, next] of accumulate(mealRows(after))) {
    const old = previous.get(name);
    if (!old || grew(old.nums, next.nums) || grew(old.texts, next.texts)) increased.add(name);
  }
  return increased;
}

/** 勾选只含订单和食材名，加量时需先清理失效勾选。所有相关订单都已勾选才算买好。 */
export function isBought(item: { name: string; mealIds: string[] }, bought: BoughtMark[]): boolean {
  if (item.mealIds.length === 0) return false;
  const done = new Set(bought.filter((b) => b.name === item.name).map((b) => b.mealId));
  return item.mealIds.every((id) => done.has(id));
}

function accumulate(rows: ShoppingRow[]) {
  const acc = new Map<
    string,
    {
      group: IngredientGroup["group"];
      name: string;
      nums: Map<string, number>;
      texts: Map<string, number>;
      from: Set<string>;
      mealIds: Set<string>;
    }
  >();

  for (const { dish, qty, mealId } of rows) {
    for (const g of dish.ingredients) {
      for (const it of g.items) {
        const key = it.name;
        let e = acc.get(key);
        if (!e) {
          e = {
            group: g.group,
            name: it.name,
            nums: new Map(),
            texts: new Map(),
            from: new Set(),
            mealIds: new Set(),
          };
          acc.set(key, e);
        }
        // 主料优先级最高，遇到就提升分组
        if (GROUP_ORDER.indexOf(g.group) < GROUP_ORDER.indexOf(e.group)) e.group = g.group;
        e.from.add(dish.name);
        if (mealId) e.mealIds.add(mealId);

        // 文字用量按份计数以判断加量，展示时只保留一份原文。
        const parsed = parseAmount(it.amount);
        const totals = parsed ? e.nums : e.texts;
        const [amount, unit] = parsed ?? [1, it.amount];
        totals.set(unit, (totals.get(unit) ?? 0) + amount * qty);
      }
    }
  }

  return acc;
}

function build(rows: ShoppingRow[]): { group: IngredientGroup["group"]; items: MealShopItem[] }[] {
  const out = GROUP_ORDER.map((group) => ({ group, items: [] as MealShopItem[] }));
  for (const e of accumulate(rows).values()) {
    const parts = [...e.nums].map(([unit, n]) => formatAmount(n, unit));
    for (const text of e.texts.keys()) if (text) parts.push(text);
    out
      .find((o) => o.group === e.group)!
      .items.push({
        name: e.name,
        amount: parts.join(" + "),
        from: [...e.from],
        mealIds: [...e.mealIds],
      });
  }

  for (const o of out) o.items.sort((a, b) => b.from.length - a.from.length);
  return out.filter((o) => o.items.length > 0);
}
