"use client";

import { create } from "zustand";
import { persist } from "zustand/middleware";
import { addDays, weekdayOf } from "./meal-time";
import type { Meal } from "./protocol";

export type PrepSeg = "dishes" | "shop";
export type PrepRange = "thisWeek" | "nextWeek" | "all" | "date";

/** 只接收 useMealsSplit 的待吃订单。周界跟随服务端餐饮日，周一开始。 */
export function selectPrepMeals(
  upcoming: readonly Meal[],
  today: string,
  range: PrepRange,
  picked: string | null,
) {
  const sorted = [...upcoming].sort((a, b) =>
    a.mealDate === b.mealDate ? a.slot - b.slot : a.mealDate < b.mealDate ? -1 : 1,
  );
  const days = [...new Set(sorted.map((m) => m.mealDate))];
  // 未选择日期或选中的订单已被删除、过了饭点时，回到最近有订单的一天。
  const date = picked && days.includes(picked) ? picked : (days[0] ?? null);

  let meals = sorted;
  if (range === "date") {
    meals = sorted.filter((m) => m.mealDate === date);
  } else if (range === "thisWeek" || range === "nextWeek") {
    const monday = addDays(today, -((weekdayOf(today) + 6) % 7));
    const start = range === "thisWeek" ? monday : addDays(monday, 7);
    const end = addDays(start, 7);
    meals = sorted.filter((m) => m.mealDate >= start && m.mealDate < end);
  }
  return { meals, days, date };
}

type PrepUi = {
  /** 备菜页上次停在哪个分段，下次打开接着用 */
  seg: PrepSeg;
  setSeg: (seg: PrepSeg) => void;
  /** 两个分段共用筛选，刷新后仍默认显示最近一天。 */
  range: PrepRange;
  date: string | null;
  setRange: (range: PrepRange) => void;
  setDate: (date: string) => void;
  /** 周计划下单后直接查看当天菜品，手动切日期仍保留所在分段。 */
  showDishesOn: (date: string) => void;
};

export const usePrepUi = create<PrepUi>()(
  persist(
    (set) => ({
      seg: "dishes",
      setSeg: (seg) => set({ seg }),
      range: "date",
      date: null,
      setRange: (range) => set({ range }),
      setDate: (date) => set({ range: "date", date }),
      showDishesOn: (date) => set({ seg: "dishes", range: "date", date }),
    }),
    {
      name: "prep-ui",
      partialize: (s) => ({ seg: s.seg }),
    },
  ),
);
