"use client";

import { create } from "zustand";
import { persist } from "zustand/middleware";
import { dishById, normalizeDishId } from "@/data/dishes";
import { canDelete, useAuth } from "./auth-store";
import { reconcileCartSnapshot, withCartId } from "./cart-sync";
import { mealDayOf } from "./meal-time";
import {
  applyBoughtChange,
  createDemandLookup,
  matchesBuyDemand,
  newOpId,
  type BoughtChange,
  type BoughtMark,
  type BuyDemand,
  type CartAction,
  type CartDelta,
  type CartItem,
  type CartMutation,
  type CartOp,
  type Meal,
  type MealItem,
  type PlanItem,
  type PlanSlot,
  type RequestOp,
  type Snapshot,
} from "./protocol";

export type { BoughtMark, CartItem, Meal, MealItem, PlanItem, PlanSlot, Snapshot };
/** 点菜单操作（可离线排队） */
export type Op = CartMutation;

/** 一次买菜勾选。带 reqId，服务端去重，重发不会出错 */
export type BuyJob = Extract<RequestOp, { type: "buy" }>;
type BuyIntent = Omit<BuyJob, "demand"> & { demand?: BuyDemand };

const demandOf = createDemandLookup(dishById);

/** 仅在点击或读取旧缓存时绑定当时的需求。即使缺少旧订单也保留空依据，不能用新快照补签。 */
function bindDemand(job: BuyIntent, meals: Meal[]): BuyJob {
  if (job.demand !== undefined) return { ...job, demand: job.demand };
  const demand: BuyDemand = {};
  for (const meal of meals) {
    if (!job.mealIds.includes(meal.id)) continue;
    const amounts = demandOf(meal.items).get(job.name);
    if (amounts) demand[meal.id] = { rev: meal.rev, amounts };
  }
  return { ...job, demand };
}

/** 服务端勾选 + 还没确认的本地勾选 = 界面上显示的勾选 */
function overlayBuys(server: BoughtMark[], jobs: BuyJob[], meals: Meal[]): BoughtMark[] {
  if (!jobs.length) return server;
  const byId = new Map(meals.map((meal) => [meal.id, meal]));
  return jobs.reduce((marks, job) => {
    const valid = job.mealIds.every((id) => {
      const meal = byId.get(id);
      const amounts = meal && demandOf(meal.items).get(job.name);
      return meal && amounts && matchesBuyDemand(job.demand?.[id], meal.rev, amounts);
    });
    return valid ? applyBoughtChange(marks, job) : marks;
  }, server);
}

/** 按发送顺序重放。增量每次基于前一步的结果投影为本地绝对值，队列中的原操作保持不变。 */
function overlayCart(server: CartItem[], inflight: Op[], outbox: Op[], fallback: CartItem[]) {
  let items = server;
  for (const op of [...inflight, ...outbox]) {
    let projected: CartOp;
    if (op.type === "delta") {
      const qty = (items.find((i) => i.dishId === op.dishId)?.qty ?? 0) + op.delta;
      if (!Number.isSafeInteger(qty)) continue;
      projected = { type: "set", opId: op.opId, dishId: op.dishId, qty, ts: op.ts };
    } else {
      projected = op;
    }
    items = reconcileCartSnapshot(items, [], [projected], fallback).items;
  }
  return items;
}

function reconcileCart(s: CartState, server: CartItem[], settledId?: string) {
  const inflight = settledId ? s.inflight.filter((op) => op.opId !== settledId) : s.inflight;
  const retryIds = settledId ? s.retryIds.filter((id) => id !== settledId) : s.retryIds;
  let items = overlayCart(server, inflight, s.outbox, s.items);
  if (retryIds.length) {
    // 重连首份快照可能已包含上次断线前的增量。等这些 ID 的回执到达再更新对应菜品，
    // 避免从数量猜测是否成功，或让用户短暂看到翻倍的份数并据此下单。
    const held = new Set([...inflight, ...s.outbox].flatMap((op) =>
      op.type === "delta" && retryIds.includes(op.opId) ? [op.dishId] : []));
    items = [...items.filter((i) => !held.has(i.dishId)), ...s.items.filter((i) => held.has(i.dishId))]
      .sort((a, b) => a.addedAt - b.addedAt);
  }
  return { inflight, retryIds, items };
}

/** sync.ts 注册进来的发送钩子。store 不反向 import sync，避免循环依赖。 */
let sink: (() => void) | null = null;
export function setOpSink(fn: (() => void) | null) {
  sink = fn;
}

type CartState = {
  /** 服务端认定的餐饮日；快照到达前用本机时钟估一个 */
  today: string;
  /** 点菜单 */
  items: CartItem[];
  /** 未叠加本地操作的服务端点菜单，供收到回执时重新计算 */
  serverItems: CartItem[];
  /** 待吃订单（mealDate >= today），随快照实时同步 */
  meals: Meal[];
  /** 本周及下周的草稿，只随完整快照更新 */
  planSlots: PlanSlot[];
  /** 买菜清单里已勾选的 (订单, 食材)：服务端为准，叠上本地还没确认的勾选 */
  bought: BoughtMark[];
  /** 服务端快照与后续差量合并后的勾选 */
  serverBought: BoughtMark[];
  /** 本地点了、服务端还没确认的勾选。持久化，断网 / 超时都不回滚，联网后继续发 */
  buyQueue: BuyJob[];
  /** 菜品历史累计点单次数：dishId -> count，O(1) 极速读取 */
  stats: Record<string, number>;
  /** 还没送到服务端的操作 */
  outbox: Op[];
  /** 已发出、等服务端按 opId 回执的操作 */
  inflight: Op[];
  /** 断线时送达结果未知的增量，重试前后保持同一编号。 */
  retryIds: string[];
  onDenied?: (reason: string) => void;

  add: (dishId: string, qty?: number) => void;
  setQty: (dishId: string, qty: number) => void;
  remove: (dishId: string) => void;
  removeMany: (ids: string[]) => void;
  clear: () => void;
  qtyOf: (dishId: string) => number;
  count: () => number;

  // ── 同步层内部用 ──
  enqueue: (op: CartAction) => void;
  takeOutbox: () => Op[];
  requeueInflight: () => void;
  applySnapshot: (snap: Snapshot) => void;
  settleCart: (opId: string) => boolean;
  applyBoughtDelta: (change: BoughtChange) => void;
  /** 勾选 / 取消勾选：同一食材同一批订单只留最新一次 */
  queueBuy: (job: BuyIntent) => void;
  /** 服务端确认（或明确拒绝）后移出队列 */
  settleBuy: (reqId: string) => void;
  setOnDenied: (fn: (reason: string) => void) => void;
};

const fixItem = (i: CartItem): CartItem => ({ ...i, dishId: normalizeDishId(i.dishId) });

/** 旧版本把菜品 id 存成拼音 slug，本地缓存里的点菜单和待发操作要转成数字 id */
const fixOp = (op: CartAction | CartDelta): Op => {
  if (op.type === "delta") return { ...op, dishId: normalizeDishId(op.dishId) };
  const fixed = withCartId(op);
  if (fixed.type === "set") return { ...fixed, dishId: normalizeDishId(fixed.dishId) };
  if (fixed.type === "removeMany") return { ...fixed, dishIds: fixed.dishIds.map(normalizeDishId) };
  return fixed;
};

/** 只保留点菜单操作；旧版本遗留的 lock / unlock / buy 直接丢弃 */
const keepCartOps = (ops: unknown): Op[] =>
  (Array.isArray(ops) ? ops : []).filter(
    (o): o is CartAction | CartDelta => !!o && (o.type === "set" || o.type === "removeMany" || o.type === "clear"
      || (o.type === "delta" && typeof o.opId === "string" && !!o.opId && typeof o.dishId === "string"
        && Number.isSafeInteger(o.delta) && o.delta !== 0)),
  ).map(fixOp);

const keepBuyJobs = (jobs: unknown, meals: Meal[]): BuyJob[] =>
  (Array.isArray(jobs) ? jobs : []).filter(
    (j): j is BuyIntent =>
      !!j &&
      j.type === "buy" &&
      typeof j.reqId === "string" &&
      typeof j.name === "string" &&
      Array.isArray(j.mealIds) &&
      typeof j.done === "boolean",
  ).map((job) => bindDemand(job, meals));

const isMark = (m: unknown): m is BoughtMark =>
  !!m && typeof (m as BoughtMark).mealId === "string" && typeof (m as BoughtMark).name === "string";

export const useCart = create<CartState>()(
  persist(
    (set, get) => {
      /** 本地乐观更新 + 记一笔待发操作 */
      const emit = (op: CartAction) => {
        set((s) => ({ outbox: [...s.outbox, withCartId(op)] }));
        sink?.();
      };

      const adjust = (dishId: string, delta: number) => {
        const s = get();
        const current = s.qtyOf(dishId);
        const qty = current + delta;
        if (!Number.isSafeInteger(delta) || !delta || !Number.isSafeInteger(qty) || qty < 0) return;
        const op: CartDelta = { type: "delta", opId: newOpId(), dishId, delta, ts: Date.now() };
        const me = useAuth.getState().me;
        const fallback = [{ dishId, qty, addedAt: op.ts, addedById: me?.id ?? null, addedBy: me?.displayName ?? null }];
        set({ items: overlayCart(s.items, [], [op], fallback), outbox: [...s.outbox, op] });
        sink?.();
      };

      return {
        today: mealDayOf(Date.now()),
        items: [],
        serverItems: [],
        meals: [],
        planSlots: [],
        bought: [],
        serverBought: [],
        buyQueue: [],
        stats: {},
        outbox: [],
        inflight: [],
        retryIds: [],

        add: (dishId, qty = 1) => adjust(dishId, qty),
        setQty: (dishId, qty) => adjust(dishId, Math.max(0, qty) - get().qtyOf(dishId)),

        remove: (dishId) => {
          set((s) => ({ items: s.items.filter((i) => i.dishId !== dishId) }));
          emit({ type: "set", dishId, qty: 0, ts: Date.now() });
        },

        removeMany: (ids) => {
          if (!canDelete(useAuth.getState().me) || !ids.length) return;
          set((s) => ({ items: s.items.filter((i) => !ids.includes(i.dishId)) }));
          emit({ type: "removeMany", dishIds: ids, ts: Date.now() });
        },

        clear: () => {
          if (!canDelete(useAuth.getState().me)) return;
          set({ items: [] });
          emit({ type: "clear", ts: Date.now() });
        },

        qtyOf: (dishId) => get().items.find((i) => i.dishId === dishId)?.qty ?? 0,
        count: () => get().items.reduce((n, i) => n + i.qty, 0),

        // ── 同步层内部用 ──
        enqueue: (op) => emit(op),

        /** outbox → inflight，返回待发送的批次 */
        takeOutbox: () => {
          const { outbox, inflight } = get();
          if (!outbox.length) return [];
          // 旧版访客可能已经排队了批删。若继续重放，被拒绝的操作会一直覆盖服务端快照。
          const allowed = canDelete(useAuth.getState().me) ? outbox : outbox.filter((op) => op.type === "set" || op.type === "delta");
          set({ outbox: [], inflight: [...inflight, ...allowed] });
          return allowed;
        },

        /** 连接断了，把没确认的放回队首重试 */
        requeueInflight: () =>
          set((s) => ({
            outbox: [...s.inflight, ...s.outbox],
            inflight: [],
            retryIds: [...new Set([...s.retryIds, ...s.inflight.filter((op) => op.type === "delta").map((op) => op.opId)])],
          })),

        /** 快照只替换服务端基线，初连、他人操作或主动拉取均不确认本地操作。 */
        applySnapshot: (snap) =>
          set((s) => {
            const serverItems = (snap.items ?? []).map(fixItem);
            const meals = snap.meals ?? [];
            return {
              today: snap.today || s.today,
              serverItems,
              ...reconcileCart(s, serverItems, snap.cartOpId),
              meals,
              planSlots: snap.planSlots ?? [],
              serverBought: snap.bought ?? [],
              bought: overlayBuys(snap.bought ?? [], s.buyQueue, meals),
              stats: snap.stats ?? s.stats,
            };
          }),

        settleCart: (opId) => {
          const s = get();
          if (!s.inflight.some((op) => op.opId === opId)) return false;
          set(reconcileCart(s, s.serverItems, opId));
          return true;
        },

        applyBoughtDelta: (change) =>
          set((s) => {
            const serverBought = applyBoughtChange(s.serverBought, change);
            return { serverBought, bought: overlayBuys(serverBought, s.buyQueue, s.meals) };
          }),

        queueBuy: (job) =>
          set((s) => {
            const key = (j: BuyIntent) => `${j.name}|${[...j.mealIds].sort().join(",")}`;
            const buyQueue = [...s.buyQueue.filter((j) => key(j) !== key(job)), bindDemand(job, s.meals)];
            return { buyQueue, bought: overlayBuys(s.serverBought, buyQueue, s.meals) };
          }),

        settleBuy: (reqId) =>
          set((s) => {
            const buyQueue = s.buyQueue.filter((j) => j.reqId !== reqId);
            return { buyQueue, bought: overlayBuys(s.serverBought, buyQueue, s.meals) };
          }),

        setOnDenied: (fn) => set({ onDenied: fn }),
      };
    },
    {
      name: "caipu-cart",
      // 本地缓存兼容旧格式，缺少 planSlots 时用空数组，保留 v3 的离线勾选队列。
      version: 3,
      // onDenied 是函数，不能进 localStorage
      partialize: (s) => ({
        items: s.items,
        meals: s.meals,
        planSlots: s.planSlots,
        serverBought: s.serverBought,
        buyQueue: s.buyQueue,
        stats: s.stats,
        outbox: s.outbox,
        inflight: s.inflight,
        retryIds: s.retryIds,
      }),
      // v3：去掉锁单。旧的 bought 是食材名数组、旧 outbox 里有 lock/unlock/buy，都丢掉
      migrate: (old) => {
        const o = (old ?? {}) as Partial<CartState>;
        return {
          items: o.items ?? [],
          stats: o.stats ?? {},
          outbox: keepCartOps(o.outbox),
          inflight: keepCartOps(o.inflight),
        } as CartState;
      },
      // 每次从 localStorage 读出来都规整一遍，不依赖版本号
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<CartState>;
        const meals = Array.isArray(p.meals) ? p.meals : [];
        const serverBought = Array.isArray(p.serverBought) ? p.serverBought.filter(isMark) : [];
        const buyQueue = keepBuyJobs(p.buyQueue, meals);
        return {
          ...current,
          ...p,
          items: (p.items ?? current.items).map(fixItem),
          meals,
          planSlots: Array.isArray(p.planSlots) ? p.planSlots : [],
          serverBought,
          buyQueue,
          bought: overlayBuys(serverBought, buyQueue, meals),
          stats: p.stats ?? {},
          outbox: keepCartOps(p.outbox),
          inflight: keepCartOps(p.inflight),
          retryIds: Array.isArray(p.retryIds) ? p.retryIds : [],
        };
      },
    },
  ),
);
