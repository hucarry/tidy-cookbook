/**
 * 点菜单 / 历史订单 实时同步协议。Worker（worker/kitchen-do.ts）和前端（src/lib/sync.ts）共用。
 * 改这里就是改协议，两端要一起改，并把 PROTOCOL_VERSION 加一。
 */
import type { IngredientGroup } from "../data/types";
import type { Slot } from "./meal-time";

/**
 * 客户端连接 /api/sync 时带 ?v=；服务端发现低于此版本时，对 v>=2 的页面回 { type: "reload" }（自动刷新一次），
 * 更早的页面回 denied 提示手动刷新
 */
export const PROTOCOL_VERSION = 5;

export function newOpId(): string {
  // 局域网 HTTP 可能没有 randomUUID。
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** 点菜单里的一行 */
export type CartItem = {
  dishId: string;
  qty: number;
  addedAt: number;
  /** 第一个点这道菜的人（user.id） */
  addedById?: string | null;
  /** 同上的显示名 */
  addedBy?: string | null;
};

/** 订单里的一行 */
export type MealItem = {
  dishId: string;
  qty: number;
  addedById?: string | null;
  addedBy?: string | null;
};

/** 订单点评：家庭共用一份 */
export type MealReview = {
  mealId: string;
  rating: number; // 1 ~ 5
  ratingText: string; // "夯爆了" | "顶级" | "人上人" | "NPC" | "拉完了"
  tags: string[];
  dishRatings: Record<string, number>; // dishId -> 1~5
  comment: string;
  reviewedBy: string;
  updatedAt: number;
};

/** 一张订单（历史订单）。就餐日期 >= today 的叫「待吃」，在快照里实时同步 */
export type Meal = {
  id: string;
  mealDate: string; // 'YYYY-MM-DD'
  slot: Slot;
  /** 乐观锁版本号，saveMeal 必须带上打开编辑时的值 */
  rev: number;
  orderedAt: number;
  orderedBy: string | null; // 显示名
  updatedAt: number;
  items: MealItem[];
  review?: MealReview | null;
};

/** 周菜谱草稿，备注和选项仅供计划使用。 */
export type PlanItem = { dishId: string; qty: number; note?: string; options?: string };
export type PlanSlot = {
  id: string;
  date: string;
  slot: Slot;
  rev: number;
  updatedById: string;
  updatedBy: string | null;
  updatedAt: number;
  items: PlanItem[];
};

/** 买菜勾选：某张订单的某个食材已买 */
export type BoughtMark = { mealId: string; name: string };

/** 每种计量单位单独累计。文字用量（含未写用量）按原文计份，不能与数字单位混加。 */
export type IngredientDemand = Record<string, number>;
export type BuyDemand = Record<string, { rev: number; amounts: IngredientDemand }>;
type IngredientTable = ReadonlyMap<string, { ingredients: IngredientGroup[] }>;

/** "半小勺" → [0.5, "小勺"]；"适量" → null。「各」随单位保留。 */
export function parseAmount(raw: string): [number, string] | null {
  const m = raw.match(/^(各?)(半|[\d.]+)\s*(.*)$/);
  if (!m) return null;
  const [, prefix, amount, unit] = m;
  const n = amount === "半" ? 0.5 : Number(amount);
  return Number.isFinite(n) ? [n, prefix + unit.trim()] : null;
}

/** 两端共用。Worker 只传食材表，不需要加载前端的拼音、配图等数据。 */
export function mealDemand(items: readonly MealItem[], dishes: IngredientTable): Map<string, IngredientDemand> {
  const result = new Map<string, IngredientDemand>();
  for (const { dishId, qty } of items) {
    for (const group of dishes.get(dishId)?.ingredients ?? []) {
      for (const { name, amount } of group.items) {
        const totals = result.get(name) ?? {};
        const parsed = parseAmount(amount);
        const key = parsed ? `n:${parsed[1]}` : `t:${amount}`;
        totals[key] = (totals[key] ?? 0) + (parsed?.[0] ?? 1) * qty;
        result.set(name, totals);
      }
    }
  }
  return result;
}

/** 快照明细不可变，整组勾选复用同一份汇总。快照被替换后缓存可随之回收。 */
export function createDemandLookup(dishes: IngredientTable) {
  const cache = new WeakMap<readonly MealItem[], Map<string, IngredientDemand>>();
  return (items: readonly MealItem[]) => {
    let demand = cache.get(items);
    if (!demand) {
      demand = mealDemand(items, dishes);
      cache.set(items, demand);
    }
    return demand;
  };
}

/** 同展示精度比较，换菜、换序或减量后原勾选仍可能足够。 */
export function coversDemand(before: IngredientDemand | undefined, after: IngredientDemand): boolean {
  return !!before && Object.entries(after).every(([unit, qty]) => {
    const old = before[unit];
    return Number.isFinite(old) && Number(old.toFixed(10)) >= Number(qty.toFixed(10));
  });
}

export function matchesBuyDemand(seen: BuyDemand[string] | undefined, rev: number, amounts: IngredientDemand): boolean {
  return !!seen && Number.isSafeInteger(seen.rev) && seen.rev >= 0 && seen.rev <= rev
    && coversDemand(seen.amounts, amounts);
}

/** 一次勾选实际涉及的订单。服务端、差量接收方和乐观更新共用同一套合并规则。 */
export type BoughtChange = { mealIds: string[]; name: string; done: boolean };

export function applyBoughtChange(marks: BoughtMark[], change: BoughtChange): BoughtMark[] {
  const { mealIds, name, done } = change;
  const ids = new Set(mealIds);
  if (!done) return marks.filter((m) => m.name !== name || !ids.has(m.mealId));
  for (const m of marks) if (m.name === name) ids.delete(m.mealId);
  return ids.size ? [...marks, ...Array.from(ids, (mealId) => ({ mealId, name }))] : marks;
}

export type Snapshot = {
  /** 厨房内单调递增的状态序号，快照和勾选差量共用。重复拉取同一状态不递增。 */
  seq: number;
  /** 仅发给增减份数的发起方。此快照已包含该操作，不能再叠加一次。 */
  cartOpId?: string;
  /** 服务端认定的餐饮日（凌晨 4 点切日），前端一律以此为「今天」 */
  today: string;
  /** 点菜单 */
  items: CartItem[];
  /** 待吃订单：mealDate >= today，按 mealDate、slot 升序 */
  meals: Meal[];
  /** 本周一至下周日的草稿，按 date、slot 升序，不计入订单、买菜和销量。 */
  planSlots: PlanSlot[];
  /** 待吃订单的买菜勾选 */
  bought: BoughtMark[];
  /** 菜品累计销量（份数） */
  stats: Record<string, number>;
};

/** 绝对值操作用于单道移除、本地回放和兼容旧队列。 */
export type CartAction =
  | { type: "set"; dishId: string; qty: number; ts: number }
  | { type: "removeMany"; dishIds: string[]; ts: number }
  | { type: "clear"; ts: number };

/** 入队时分配 opId，离线持久化和重发均使用原 ID。 */
export type CartOp = CartAction & { opId: string };
export type CartDelta = { type: "delta"; opId: string; dishId: string; delta: number; ts: number };
export type CartMutation = CartOp | CartDelta;

/**
 * 订单及勾选请求：在线发出，带 reqId，服务端回 ack。
 * reqId 由客户端生成（crypto.randomUUID），服务端用它去重，重发不会重复下单。
 */
export type RequestOp =
  /** 下单：把 items 从点菜单移进 (date, slot) 的订单；该餐已有订单就合并（份数相加） */
  | { type: "placeOrder"; reqId: string; date: string; slot: Slot; items: { dishId: string; qty: number }[] }
  /**
   * 保存订单：整单覆盖。rev 不等于当前版本就拒绝（reason: "conflict"）。
   * 改到已有订单的另一餐时，两单合并到目标单，原单删除。items 为空等同删除。
   */
  | {
      type: "saveMeal";
      reqId: string;
      mealId: string;
      rev: number;
      /** 迁入已有订单须指定所见的目标及版本，未指定表示目标餐应为空。 */
      mergeTarget?: Pick<Meal, "id" | "rev">;
      date: string;
      slot: Slot;
      items: { dishId: string; qty: number }[];
    }
  | { type: "deleteMeal"; reqId: string; mealId: string }
  /** 新建用 rev=0，编辑带打开时的 slotId、rev，空明细表示删除。 */
  | {
      type: "savePlan";
      reqId: string;
      date: string;
      slot: Slot;
      slotId?: string;
      rev: number;
      items: PlanItem[];
    }
  /** 仅消费指定版本的草稿。同餐有单时，须明确指定所见最早单及其版本才合并。 */
  | {
      type: "confirmPlan";
      reqId: string;
      slotId: string;
      rev: number;
      mergeTarget?: Pick<Meal, "id" | "rev">;
    }
  /** 勾选 / 取消勾选买菜清单里的一项（合并后的食材可能涉及多张订单） */
  | ({ type: "buy"; reqId: string; demand: BuyDemand } & BoughtChange);

export type ClientMessage = CartMutation | RequestOp | { type: "pull" };

/** occupied、expired 表示跳过该餐，草稿原样保留。 */
export type RequestError = "conflict" | "forbidden" | "invalid" | "not_found" | "occupied" | "expired";

export type ServerMessage =
  | ({ type: "snapshot" } & Snapshot)
  | ({ type: "boughtDelta"; seq: number } & BoughtChange)
  /** 点菜单回执只发给操作发起方。成功时先发送对应状态，再确认。 */
  | { type: "ack"; opId: string; seq: number; ok: true }
  | { type: "reject"; opId: string; reason: string; code?: "forbidden" | "invalid" }
  | {
      type: "ack";
      reqId: string;
      ok: boolean;
      /** 勾选或周菜谱操作成功时对应的状态序号，包括同号重试。 */
      seq?: number;
      /** ok=false 时：给人看的原因 */
      reason?: string;
      /** 冲突等可识别的失败 */
      code?: RequestError;
      /** placeOrder / saveMeal / confirmPlan 成功后订单的 id（合并时是目标单） */
      mealId?: string;
    }
  | { type: "denied"; reason: string }
  | { type: "reload" };
