"use client";

import { create } from "zustand";
import { authHeaders } from "./auth-store";
import { addDays } from "./meal-time";
import type { Meal, MealItem, MealReview } from "./protocol";
import { useCart } from "./store";
import { useTabs } from "./tab-store";

export type { Meal, MealItem, MealReview };

export type HistoryRange = "all" | "7d" | "30d" | "90d";

export const RANGE_OPTIONS: { key: HistoryRange; label: string; days: number | null }[] = [
  { key: "all", label: "全部", days: null },
  { key: "90d", label: "近 3 个月", days: 90 },
  { key: "30d", label: "近 1 个月", days: 30 },
  { key: "7d", label: "近 7 天", days: 7 },
];

/** 起点和今天都计入范围。今天已过饭点的订单由实时快照补到列表顶部。 */
export function getSinceDate(range: HistoryRange): string | null {
  const days = RANGE_OPTIONS.find((o) => o.key === range)?.days;
  return days ? addDays(useCart.getState().today, 1 - days) : null;
}

export type RangeData = {
  meals: Meal[];
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  nextCursor: string | null;
  error: string | null;
  moreError: string | null;
  initialized: boolean;
};

const createEmptyBucket = (): RangeData => ({
  meals: [],
  loading: false,
  loadingMore: false,
  hasMore: false,
  nextCursor: null,
  error: null,
  moreError: null,
  initialized: false,
});

type HistoryState = {
  range: HistoryRange;
  cache: Record<HistoryRange, RangeData>;
  /** 日历直查单独展示，不把不连续的订单插入普通分页，也不改变翻页游标。 */
  day: (RangeData & { date: string }) | null;
  selectDay: (date: string | null) => Promise<void>;
  setRange: (range: HistoryRange) => void;
  ensureRange: (range: HistoryRange, force?: boolean) => Promise<void>;
  loadMoreForRange: (range: HistoryRange) => Promise<void>;
  /** 仅在服务端确认删除后移除，保留已加载的其他分页。 */
  removeFromCache: (id: string) => void;
  /**
   * 点评的本地覆盖表：保存 / 删除后立即生效，也用来放「今天已吃完」那几餐补拉回来的点评
   * （它们来自实时快照，快照里不带点评）。键存在就以它为准，值为 null 表示没有点评
   */
  reviews: Record<string, MealReview | null>;
  updateReview: (mealId: string, review: MealReview | null) => void;
  setReviews: (map: Record<string, MealReview | null>) => void;
  /** 订单有变动（补录、改已吃订单等）后：所有范围标记为未初始化，并强制重拉当前范围 */
  invalidateAll: () => Promise<void>;
};

const PAGE_SIZE = 15;

const initialCache: Record<HistoryRange, RangeData> = {
  all: createEmptyBucket(),
  "7d": createEmptyBucket(),
  "30d": createEmptyBucket(),
  "90d": createEmptyBucket(),
};

type Page = { meals: Meal[]; nextCursor: string | null; hasMore: boolean };

async function requestPage(url: string, signal?: AbortSignal): Promise<Page> {
  const r = await fetch(url, { credentials: "same-origin", headers: authHeaders(), signal });
  if (!r.ok) throw new Error(String(r.status));
  const page = (await r.json()) as Page;
  if (
    !Array.isArray(page.meals) ||
    typeof page.hasMore !== "boolean" ||
    (page.hasMore && (typeof page.nextCursor !== "string" || !page.nextCursor))
  ) {
    throw new Error("订单分页数据不完整");
  }
  return page;
}

function fetchPage(range: HistoryRange, before: string | null): Promise<Page> {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
  // before 是服务端给的不透明游标，原样回传
  if (before !== null) params.set("before", before);
  const since = getSinceDate(range);
  if (since !== null) params.set("since", since);
  return requestPage(`/api/history?${params}`);
}

/** 日历定位、复制上周共用。按 [from, to] 查最多 366 天内早于今天的正式订单，不读写列表缓存。 */
export async function fetchHistoryRange(from: string, to: string, signal?: AbortSignal): Promise<Meal[]> {
  const params = new URLSearchParams({ from, to });
  const meals: Meal[] = [];
  const cursors = new Set<string>();
  for (;;) {
    const page = await requestPage(`/api/history/range?${params}`, signal);
    meals.push(...page.meals);
    if (!page.hasMore) return meals;
    if (!page.nextCursor || cursors.has(page.nextCursor)) throw new Error("订单翻页游标无效");
    cursors.add(page.nextCursor);
    params.set("before", page.nextCursor);
  }
}

/**
 * 每个范围的「第几次整页重拉」。整页重拉会作废还在路上的旧请求：
 * 晚到的旧首页、旧翻页回来时发现代号变了就丢掉，不会把新数据盖回去
 */
const gen: Record<HistoryRange, number> = { all: 0, "7d": 0, "30d": 0, "90d": 0 };

export const useHistory = create<HistoryState>()((set, get) => {
  let dayRequest: AbortController | null = null;

  // 刚拉回来的订单已包含最新点评，撤掉这些订单的旧覆盖。
  const remainingReviews = (meals: Meal[]) => {
    const fresh = new Set(meals.map((m) => m.id));
    return Object.fromEntries(Object.entries(get().reviews).filter(([id]) => !fresh.has(id)));
  };

  /** 只改一个范围；永远基于最新状态合并，不用请求发出前的旧快照 */
  const patch = (range: HistoryRange, fn: (b: RangeData) => Partial<RangeData>) => {
    const cache = get().cache;
    const b = cache[range] ?? createEmptyBucket();
    set({ cache: { ...cache, [range]: { ...b, ...fn(b) } } });
  };

  return {
    range: "all",
    cache: initialCache,
    reviews: {},
    day: null,

    selectDay: async (date) => {
      dayRequest?.abort();
      if (!date) {
        dayRequest = null;
        set({ day: null });
        return;
      }

      const request = new AbortController();
      dayRequest = request;
      const day = { ...createEmptyBucket(), date };
      set({ day: { ...day, loading: true } });
      try {
        const meals = await fetchHistoryRange(date, date, request.signal);
        if (request.signal.aborted) return;
        set({ day: { ...day, meals, initialized: true }, reviews: remainingReviews(meals) });
      } catch {
        if (request.signal.aborted) return;
        set({ day: { ...day, error: "加载当天订单失败，请重试" } });
      }
    },

    setRange: (range) => {
      if (get().day) void get().selectDay(null);
      if (get().range === range) return;
      set({ range });
      void get().ensureRange(range);
    },

    ensureRange: async (range, force = false) => {
      const bucket = get().cache[range] ?? createEmptyBucket();
      if (!force && (bucket.initialized || bucket.loading)) return;

      const my = ++gen[range];
      patch(range, () => ({ loading: true, loadingMore: false, error: null, moreError: null }));
      try {
        const data = await fetchPage(range, null);
        if (my !== gen[range]) return;
        set({ reviews: remainingReviews(data.meals) });
        patch(range, () => ({
          meals: data.meals,
          hasMore: Boolean(data.hasMore),
          nextCursor: data.nextCursor ?? null,
          loading: false,
          error: null,
          initialized: true,
        }));
      } catch {
        if (my !== gen[range]) return;
        patch(range, () => ({ loading: false, error: "加载订单失败，请重试", initialized: true }));
      }
    },

    loadMoreForRange: async (range) => {
      const bucket = get().cache[range];
      if (!bucket?.initialized || bucket.loading || bucket.loadingMore || !bucket.hasMore || bucket.nextCursor === null) {
        return;
      }

      const my = gen[range];
      patch(range, () => ({ loadingMore: true, moreError: null }));
      try {
        const data = await fetchPage(range, bucket.nextCursor);
        if (my !== gen[range]) return;
        if (data.hasMore && data.nextCursor === bucket.nextCursor) throw new Error("订单翻页游标无效");
        patch(range, (b) => {
          // 翻页期间可能删了单或刷新过，按 id 去重合并到最新列表上
          const seen = new Set(b.meals.map((m) => m.id));
          return {
            meals: [...b.meals, ...data.meals.filter((m) => !seen.has(m.id))],
            hasMore: Boolean(data.hasMore),
            nextCursor: data.nextCursor ?? null,
            loadingMore: false,
          };
        });
      } catch {
        if (my !== gen[range]) return;
        patch(range, () => ({ loadingMore: false, moreError: "加载更多订单失败" }));
      }
    },

    removeFromCache: (id) => {
      const drop = <T extends RangeData>(b: T) => ({ ...b, meals: b.meals.filter((m) => m.id !== id) });
      const { cache: c, day } = get();
      set({
        cache: { all: drop(c.all), "7d": drop(c["7d"]), "30d": drop(c["30d"]), "90d": drop(c["90d"]) },
        day: day && drop(day),
      });
    },

    updateReview: (mealId: string, review: MealReview | null) => {
      const updateMeals = (meals: Meal[]) =>
        meals.map((m) => (m.id === mealId ? { ...m, review } : m));
      const { cache: c, day } = get();
      set({
        reviews: { ...get().reviews, [mealId]: review },
        day: day && { ...day, meals: updateMeals(day.meals) },
        cache: {
          all: { ...c.all, meals: updateMeals(c.all.meals) },
          "7d": { ...c["7d"], meals: updateMeals(c["7d"].meals) },
          "30d": { ...c["30d"], meals: updateMeals(c["30d"].meals) },
          "90d": { ...c["90d"], meals: updateMeals(c["90d"].meals) },
        },
      });
    },

    setReviews: (map) => set({ reviews: { ...get().reviews, ...map } }),

    invalidateAll: async () => {
      // 切日时其它范围也可能正在预取。作废在途请求，避免旧起点的响应重新标记为有效。
      const { cache, day, selectDay, ensureRange, range } = get();
      const cleared = { ...cache };
      for (const { key } of RANGE_OPTIONS) {
        ++gen[key];
        const bucket = cache[key];
        // 切日后即使重拉失败，也不把已经滑出时间范围的旧餐留在列表中。
        const since = getSinceDate(key);
        const meals = since ? bucket.meals.filter((m) => m.mealDate >= since) : bucket.meals;
        cleared[key] = { ...bucket, meals, initialized: false, loading: false, loadingMore: false };
      }
      set({ cache: cleared });
      await Promise.all([ensureRange(range, true), day && selectDay(day.date)]);
    },
  };
});

// 「今天」变了（凌晨 4 点切日）：昨天的待吃订单变成已吃，历史页要重拉
let lastToday = useCart.getState().today;
useCart.subscribe((s) => {
  if (s.today === lastToday) return;
  lastToday = s.today;
  // 历史页还没打开过就不用拉
  if (!Object.values(useHistory.getState().cache).some((b) => b.initialized || b.loading)) return;
  void useHistory.getState().invalidateAll();
});

// 订单可能在别的设备上被补录、修改、删除，这些不走实时同步。
// 每次切到订单页，把已加载的数据静默重拉一次（列表先照旧显示，拉到再替换）
useTabs.subscribe((s, prev) => {
  if (prev.activeTab === "history" && s.activeTab !== "history" && useHistory.getState().day) {
    void useHistory.getState().selectDay(null);
  }
  if (s.activeTab !== "history" || prev.activeTab === "history") return;
  const { range, cache, invalidateAll } = useHistory.getState();
  if (!cache[range]?.initialized) return;
  void invalidateAll();
});
