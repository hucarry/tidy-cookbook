/**
 * 点菜单 / 历史订单 实时同步协议。Worker（worker/kitchen-do.ts）和前端（src/lib/sync.ts）共用。
 * 改这里就是改协议，两端要一起改，并把 PROTOCOL_VERSION 加一。
 */
import type { Slot } from "./meal-time";

/**
 * 客户端连接 /api/sync 时带 ?v=；服务端发现低于此版本时，对 v>=2 的页面回 { type: "reload" }（自动刷新一次），
 * 更早的页面回 denied 提示手动刷新
 */
export const PROTOCOL_VERSION = 4;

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

export type CartAction =
  | { type: "set"; dishId: string; qty: number; ts: number }
  | { type: "removeMany"; dishIds: string[]; ts: number }
  | { type: "clear"; ts: number };

/** 入队时分配 opId，离线持久化和重发均使用原 ID。 */
export type CartOp = CartAction & { opId: string };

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
  | ({ type: "buy"; reqId: string } & BoughtChange);

export type ClientMessage = CartOp | RequestOp | { type: "pull" };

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
