import { dishes, normalizeDishId } from "../data/dishes";
import type { Dish } from "../data/types";
import type { DishRating } from "./dish-rating-store";
import { addDays, isMealDate, isMealOver, mealKey, planDays, SLOTS, weekdayOf, type Slot } from "./meal-time";
import type { Meal, PlanSlot } from "./protocol";

type Target = Pick<PlanSlot, "date" | "slot">;
type Order = Pick<Meal, "mealDate" | "slot" | "items">;
export type PlanSuggestion = Pick<PlanSlot, "date" | "slot" | "items">;

export type PlanRecommendInput = {
  /** 与周计划视图共用快照餐饮日和分钟时钟，不读本机时间。 */
  today: string;
  now: number;
  week?: 0 | 1;
  filter?: "usual" | "all" | Slot;
  planSlots: readonly PlanSuggestion[];
  existingMeals: readonly Order[];
  history?: readonly Order[];
  ratings?: Readonly<Record<string, DishRating>>;
  /** 可传筛选后的菜库，默认使用全部在架菜。 */
  dishes?: readonly Dish[];
};

function emptySlots({ today, now, week = 0, filter = "usual", planSlots, existingMeals }: PlanRecommendInput) {
  const taken = new Set(planSlots.map((p) => mealKey(p.date, p.slot)));
  for (const order of existingMeals) taken.add(mealKey(order.mealDate, order.slot));

  const slots: Target[] = [];
  if (!isMealDate(today) || !Number.isFinite(now)) return slots;
  for (const date of planDays(today, week)) {
    const weekend = [0, 6].includes(weekdayOf(date));
    for (const { id: slot } of SLOTS) {
      const usual = slot === 3 || (weekend && slot === 2);
      if (filter === "usual" ? !usual : filter !== "all" && filter !== slot) continue;
      if (taken.has(mealKey(date, slot)) || isMealOver(date, slot, now, today)) continue;
      slots.push({ date, slot });
    }
  }
  return slots;
}

// 菜库的「素菜」也包含肉末涨蛋、排骨汤等，搭配时再看主料。
function isSide(dish: Dish) {
  return dish.category === "veggie" && !dish.ingredients.some(({ group, items }) =>
    group === "主料" && items.some(({ name }) => /肉|肋排|排骨|鸡腿|鸡翅|鱼|虾|蟹|蛤蜊/.test(name)),
  );
}

// 餐次键按就餐顺序可直接比较，未出现过的菜排在最前。
function oldestFirst(a = "", b = "") {
  return a === b ? 0 : a < b ? -1 : 1;
}

function suggest(
  { today, now, planSlots, existingMeals, history = [], ratings = {}, dishes: catalog = dishes }: PlanRecommendInput,
  targets: readonly Target[],
  previous?: PlanSuggestion,
): PlanSuggestion[] {
  if (!targets.length) return [];
  const byId = new Map(catalog.map((d) => [d.id, d]));
  const lastUsed = new Map<string, string>();
  const lastSub = new Map<Dish["sub"], string>();
  function remember(date: string, slot: Slot, items: PlanSuggestion["items"]) {
    const key = mealKey(date, slot);
    for (const { dishId } of items) {
      const dish = byId.get(normalizeDishId(dishId));
      if (!dish) continue;
      if (key > (lastUsed.get(dish.id) ?? "")) lastUsed.set(dish.id, key);
      if (key > (lastSub.get(dish.sub) ?? "")) lastSub.set(dish.sub, key);
    }
  }

  // 按就餐日而非下单日计算。今天已吃的订单仍在快照里，历史分页可能无序或重叠。
  const since = addDays(today, -7);
  for (const meal of history) {
    if (meal.mealDate >= since && isMealOver(meal.mealDate, meal.slot, now, today)) {
      remember(meal.mealDate, meal.slot, meal.items);
    }
  }
  for (const meal of existingMeals) {
    if (meal.mealDate >= since) remember(meal.mealDate, meal.slot, meal.items);
  }
  for (const plan of planSlots) {
    if (!isMealOver(plan.date, plan.slot, now, today)) remember(plan.date, plan.slot, plan.items);
  }

  const pool = [...byId.values()];
  const mains = pool.filter((d) => d.category === "meat" || d.category === "seafood");
  const sides = pool.filter(isSide);
  const breakfast = pool.filter((d) => d.category === "breakfast");
  const simple = pool.filter((d) => d.category === "staple" || d.category === "diet");
  const regular = mains.length || sides.length ? [mains, sides] : [simple];
  const groups: Record<Slot, Dish[][]> = {
    1: [breakfast.length ? breakfast : simple], 2: regular, 3: regular, 4: [simple],
  };
  const previousIds = new Set(previous?.items.map((item) => item.dishId));

  // 没有评分按中性处理。同分优先换小类，避免连续几餐都是猪肉或鸡蛋。
  const neutral = { avg: 3, n: 0 };
  function compare(a: Dish, b: Dish) {
    const ra = ratings[a.id]?.n > 0 ? ratings[a.id] : neutral;
    const rb = ratings[b.id]?.n > 0 ? ratings[b.id] : neutral;
    return oldestFirst(lastUsed.get(a.id), lastUsed.get(b.id))
      || rb.avg - ra.avg || rb.n - ra.n
      || oldestFirst(lastSub.get(a.sub), lastSub.get(b.sub));
  }

  const results: PlanSuggestion[] = [];
  for (const { date, slot } of targets) {
    // 仍然同分时按日期和餐次轮换起点，避免每周都从菜库第一道开始。
    const start = Number(date.replaceAll("-", "")) * SLOTS.length + slot;
    const items: PlanSuggestion["items"] = [];
    for (const group of groups[slot]) {
      if (!group.length) continue;
      const offset = start % group.length;
      const ranked = [...group.slice(offset), ...group.slice(0, offset)].sort(compare);
      let pick = ranked[0];
      if (previous) {
        // 同等新鲜的菜依次轮换，到末尾就从头开始。没有替代品时保留这一道。
        const next = ranked[ranked.findIndex((d) => previousIds.has(d.id)) + 1];
        if (next && lastUsed.get(next.id) === lastUsed.get(pick.id)) pick = next;
      }
      items.push({ dishId: pick.id, qty: 1 });
    }
    if (!items.length) continue;
    remember(date, slot, items);
    results.push({ date, slot, items });
  }
  return results;
}

/** 只生成预览，用户确认后才由调用方保存草稿。 */
export function recommendEmptySlots(input: PlanRecommendInput): PlanSuggestion[] {
  return suggest(input, emptySlots(input));
}

/** 只换指定餐，保留其余建议。若该餐已被占用或过了饭点，从预览中移除。 */
export function replacePlanSuggestion(
  input: PlanRecommendInput,
  suggestions: readonly PlanSuggestion[],
  target: Target,
): PlanSuggestion[] {
  const matches = (s: Target) => s.date === target.date && s.slot === target.slot;
  const previous = suggestions.find(matches);
  if (!previous) return [...suggestions];
  const others = suggestions.filter((s) => !matches(s));
  const available = emptySlots(input).filter(matches);
  const [replacement] = suggest({ ...input, planSlots: [...input.planSlots, ...others] }, available, previous);
  return replacement ? suggestions.map((s) => matches(s) ? replacement : s) : others;
}
