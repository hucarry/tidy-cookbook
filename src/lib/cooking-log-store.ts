"use client";

import { create } from "zustand";
import type { DishImages } from "@/data/types";
import { authHeaders, useAuth } from "./auth-store";
import { PHOTO_SIZES, validateCookingPhoto, type CookingPhoto, type PhotoSize } from "./image-compress";
import { useTabs } from "./tab-store";

export type CookingMedia = {
  id: string;
  logId: string;
  mime: string;
  width: number;
  height: number;
  sizeBytes: number;
  createdAt: number;
};

type Entry = {
  id: string;
  authorId: string;
  authorName: string | null;
  note: string;
  createdAt: number;
};

export type CookingLog = Entry & {
  dishId: string | null;
  mealId: string | null;
  cookedAt: number;
  media: CookingMedia[];
};

export type CustomRecipe = Entry & {
  title: string;
  ingredients: string[];
  steps: string[];
  mediaId: string | null;
  sourceLogId: string | null;
};

export type DishCover = {
  dishId: string;
  mediaId: string;
  updatedBy: string;
  updatedAt: number;
};

export type LogFilter = { dishId?: string; mealId?: string };
export type LogDraft = LogFilter & { note?: string; cookedAt?: number };
export type RecipeDraft = Pick<CustomRecipe, "title" | "note" | "ingredients" | "steps" | "mediaId" | "sourceLogId">;

export function logKey({ dishId, mealId }: LogFilter = {}) {
  const query = new URLSearchParams();
  if (dishId) query.set("dishId", dishId);
  if (mealId) query.set("mealId", mealId);
  return query.toString();
}

/** 原生图片请求随同源会话走，地址只含媒体 ID 和规格，不把鉴权信息放进 URL。 */
export function cookingMediaUrl(id: string, size: PhotoSize) {
  return `/api/cooking-media/${encodeURIComponent(id)}/${size}`;
}

export function coverImages(id: string): DishImages {
  return {
    thumb: cookingMediaUrl(id, 224),
    card: cookingMediaUrl(id, 512),
    detail: cookingMediaUrl(id, 800),
  };
}

type LogPage = {
  logs: CookingLog[];
  nextCursor: string | null;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  moreError: string | null;
};

const emptyPage: LogPage = {
  logs: [], nextCursor: null, loading: false, loadingMore: false, error: null, moreError: null,
};

const initial = {
  pages: {} as Record<string, LogPage>,
  recipes: [] as CustomRecipe[],
  recipesLoading: false,
  recipesError: null as string | null,
  covers: {} as Record<string, DishCover>,
  coversLoading: false,
  coversError: null as string | null,
};

type State = typeof initial & {
  loadLogs: (filter?: LogFilter, more?: boolean) => Promise<void>;
  loadRecipes: () => Promise<void>;
  refreshCovers: () => Promise<void>;
  createLog: (draft: LogDraft) => Promise<CookingLog>;
  uploadPhoto: (logId: string, photo: CookingPhoto) => Promise<CookingMedia>;
  deleteLog: (id: string) => Promise<void>;
  createRecipe: (draft: RecipeDraft) => Promise<CustomRecipe>;
  deleteRecipe: (id: string) => Promise<void>;
  setCover: (dishId: string, mediaId: string) => Promise<void>;
  clearCover: (dishId: string) => Promise<void>;
};

let session = 0;
const reads = new Map<string, symbol>();
let revision = 0;

async function request<T>(path: string, method = "GET", body?: object): Promise<T> {
  const current = session;
  const form = body instanceof FormData;
  const response = await fetch(`/api/${path}`, {
    method, credentials: "same-origin", cache: "no-store",
    headers: authHeaders(body && !form ? { "Content-Type": "application/json" } : undefined),
    body: form ? body : JSON.stringify(body),
  });
  const result = await response.json().catch(() => null);
  if (current !== session) throw new Error("登录信息已变更，请重新打开");
  if (!response.ok || !result || (method !== "GET" && result.ok !== true)) {
    if (response.status === 503 && form) throw new Error("照片服务暂不可用，请稍后重试");
    throw new Error(result?.error || "操作失败，请重试");
  }
  if (method !== "GET") revision++;
  return result as T;
}

// 同一列表重拉时丢弃旧请求。请求期间若写入过，再取一次，避免晚到的分页恢复已删除项。
async function read<T>(key: string, path: string, apply: (value: T) => void, fail: () => void) {
  const id = Symbol();
  reads.set(key, id);
  try {
    while (reads.get(key) === id) {
      const before = revision;
      const data = await request<T>(path);
      if (before !== revision) continue;
      if (reads.get(key) === id) apply(data);
      break;
    }
  } catch {
    if (reads.get(key) === id) fail();
  } finally {
    if (reads.get(key) === id) reads.delete(key);
  }
}

type LogResponse = { logs: CookingLog[]; hasMore: boolean; nextCursor: string | null };

export const useCookingLogs = create<State>()((set, get) => {
  function patch(key: string, changes: Partial<LogPage>) {
    set(({ pages }) => ({ pages: { ...pages, [key]: { ...(pages[key] ?? emptyPage), ...changes } } }));
  }

  function updateLogs(change: (logs: CookingLog[], filter: LogFilter) => CookingLog[]) {
    const pages = { ...get().pages };
    for (const [key, page] of Object.entries(pages)) {
      const filter = Object.fromEntries(new URLSearchParams(key));
      pages[key] = { ...page, logs: change(page.logs, filter) };
    }
    set({ pages });
  }

  return {
    ...initial,
    loadLogs: async (filter = {}, more = false) => {
      const key = logKey(filter);
      const page = get().pages[key] ?? emptyPage;
      if (more && (!page.nextCursor || page.loading || page.loadingMore)) return;
      const params = new URLSearchParams(key);
      params.set("limit", "24");
      if (more && page.nextCursor) params.set("before", page.nextCursor);
      patch(key, { loading: !more, loadingMore: more, error: null, moreError: null });

      await read<LogResponse>(key, `cooking-logs?${params}`, ({ logs, nextCursor, hasMore }) => {
        if (!Array.isArray(logs) || typeof hasMore !== "boolean" ||
            (hasMore && (!nextCursor || typeof nextCursor !== "string" || (more && nextCursor === page.nextCursor)))) {
          throw new Error("记录分页数据不完整");
        }
        const combined = new Map((more ? get().pages[key].logs : []).map((log) => [log.id, log]));
        for (const log of logs) combined.set(log.id, log);
        patch(key, {
          logs: [...combined.values()], nextCursor: hasMore ? nextCursor : null,
          loading: false, loadingMore: false,
        });
      }, () => patch(key, more
        ? { loadingMore: false, moreError: "加载更多记录失败" }
        : { loading: false, error: "做菜记录加载失败" }));
    },

    loadRecipes: async () => {
      if (get().recipesLoading) return;
      set({ recipesLoading: true, recipesError: null });
      await read<{ recipes: CustomRecipe[] }>("recipes", "custom-recipes", ({ recipes }) => {
        if (!Array.isArray(recipes)) throw new Error("菜谱数据不完整");
        set({ recipes, recipesLoading: false });
      }, () => set({ recipesLoading: false, recipesError: "图文菜谱加载失败" }));
    },

    refreshCovers: async () => {
      if (get().coversLoading) return;
      set({ coversLoading: true, coversError: null });
      await read<{ covers: DishCover[] }>("covers", "dish-covers", ({ covers }) => {
        set({ covers: Object.fromEntries(covers.map((c) => [c.dishId, c])), coversLoading: false });
      }, () => set({ coversLoading: false, coversError: "共享封面加载失败" }));
    },

    createLog: async (draft) => {
      const { log } = await request<{ log: CookingLog }>("cooking-logs", "POST", draft);
      updateLogs((logs, { dishId, mealId }) => {
        if ((dishId && log.dishId !== dishId) || (mealId && log.mealId !== mealId)) return logs;
        return [log, ...logs.filter((l) => l.id !== log.id)];
      });
      return log;
    },

    uploadPhoto: async (logId, photo) => {
      validateCookingPhoto(photo);
      const form = new FormData();
      form.set("logId", logId);
      for (const size of PHOTO_SIZES) form.set(String(size), photo[size], `${size}.webp`);
      const { media } = await request<{ media: CookingMedia }>("cooking-media", "POST", form);
      updateLogs((logs) => logs.map((log) => log.id !== logId ? log : {
        ...log, media: [...log.media.filter((m) => m.id !== media.id), media],
      }));
      return media;
    },

    deleteLog: async (id) => {
      await request("cooking-logs", "DELETE", { id });
      // 服务器保留封面和独立菜谱引用的图片，删记录不能擅自撤销封面。
      updateLogs((logs) => logs.filter((log) => log.id !== id));
    },

    createRecipe: async (draft) => {
      const { recipe } = await request<{ recipe: CustomRecipe }>("custom-recipes", "POST", draft);
      set(({ recipes }) => ({ recipes: [recipe, ...recipes.filter((r) => r.id !== recipe.id)] }));
      return recipe;
    },

    deleteRecipe: async (id) => {
      await request("custom-recipes", "DELETE", { id });
      set(({ recipes }) => ({ recipes: recipes.filter((r) => r.id !== id) }));
    },

    setCover: async (dishId, mediaId) => {
      const { cover } = await request<{ cover: DishCover }>("dish-covers", "PUT", { dishId, mediaId });
      set(({ covers }) => ({ covers: { ...covers, [dishId]: cover } }));
    },

    clearCover: async (dishId) => {
      await request("dish-covers", "DELETE", { dishId });
      const covers = { ...get().covers };
      delete covers[dishId];
      set({ covers });
    },
  };
});

useAuth.subscribe(({ me }, prev) => {
  if (me?.id === prev.me?.id && me?.kitchenId === prev.me?.kitchenId) return;
  session++;
  reads.clear();
  useCookingLogs.setState(initial);
});

type CoverTarget = {
  setDishCoverMap: (covers: Record<string, DishImages>) => void;
  clearDishCoverMap: () => void;
};

/** 在常驻组件的 useEffect 中连接轻量封面映射。列表里每张 DishThumb 都不需要发请求。 */
export function connectCookingLogs(target: CoverTarget) {
  const publish = ({ covers }: State) => {
    if (!Object.keys(covers).length) return target.clearDishCoverMap();
    target.setDishCoverMap(Object.fromEntries(Object.values(covers).map((cover) =>
      [cover.dishId, coverImages(cover.mediaId)])));
  };
  const refresh = () => {
    if (useAuth.getState().me && document.visibilityState !== "hidden") {
      void useCookingLogs.getState().refreshCovers();
    }
  };
  const unsubscribe = useCookingLogs.subscribe((state, prev) => {
    if (state.covers !== prev.covers) publish(state);
  });
  const stopAuth = useAuth.subscribe(({ me }, prev) => {
    if (me?.id !== prev.me?.id || me?.kitchenId !== prev.me?.kitchenId) refresh();
  });
  const stopTabs = useTabs.subscribe((state, prev) => {
    if (state.activeTab !== prev.activeTab) refresh();
  });
  document.addEventListener("visibilitychange", refresh);
  publish(useCookingLogs.getState());
  refresh();
  return () => {
    unsubscribe();
    stopAuth();
    stopTabs();
    document.removeEventListener("visibilitychange", refresh);
    target.clearDishCoverMap();
  };
}
