"use client";

/**
 * 订单类操作（下单 / 保存订单 / 删订单 / 买菜勾选）。这些操作必须在线，发出后等服务端 ack。
 * reqId 由调用方传入：失败重试时复用同一个，服务端按 reqId 去重，不会重复下单。
 */

import { toast } from "sonner";
import { useHistory } from "./history-store";
import type { Slot } from "./meal-time";
import { newOpId, type Meal } from "./protocol";
import { useCart } from "./store";
import { getSyncStatus, onSyncStatus, request, type Ack } from "./sync";

type Lines = { dishId: string; qty: number }[];

export const newReqId = newOpId;

/** 涉及的日期早于今天（已吃订单有变动）时，历史页的缓存要重拉 */
function refreshIfPast(...dates: (string | undefined)[]) {
  const today = useCart.getState().today;
  if (dates.some((d) => d && d < today)) useHistory.getState().invalidateAll();
}

/** 下单：点菜单里的 items 移进 (date, slot) 的订单；该餐已有订单就合并 */
export async function placeOrder(p: {
  reqId: string;
  date: string;
  slot: Slot;
  items: Lines;
}): Promise<Ack> {
  const ack = await request({ type: "placeOrder", ...p });
  if (ack.ok) refreshIfPast(p.date);
  return ack;
}

type MergeTarget = Pick<Meal, "id" | "rev">;

/** 只从保存时本地可见的订单取版本。旧数据同餐有多单时，与服务端一样取最早一单。 */
function visibleMergeTarget(mealId: string, date: string, slot: Slot): MergeTarget | undefined {
  const { meals, today } = useCart.getState();
  const candidates = date < today ? historyMeals() : meals;
  if (candidates.some((m) => m.id === mealId && m.mealDate === date && m.slot === slot)) return;
  const target = candidates
    .filter((m) => m.id !== mealId && m.mealDate === date && m.slot === slot)
    .sort((a, b) => a.orderedAt - b.orderedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
  if (target) return { id: target.id, rev: target.rev };
}

function historyMeals() {
  const { cache } = useHistory.getState();
  return [...cache.all.meals, ...cache["7d"].meals];
}

/**
 * 保存订单（整单覆盖）。
 * fromDate：编辑前订单原来的日期。改的是已吃订单、或把订单从过去挪走时，历史页也要刷新。
 */
export async function saveMeal(p: {
  reqId: string;
  mealId: string;
  rev: number;
  date: string;
  slot: Slot;
  items: Lines;
  fromDate?: string;
  /** 调用方已锁定目标时直接沿用，null 表示确认时目标餐为空。 */
  mergeTarget?: MergeTarget | null;
}): Promise<Ack> {
  const { fromDate, mergeTarget, ...op } = p;
  const target = mergeTarget === undefined && p.items.length
    ? visibleMergeTarget(p.mealId, p.date, p.slot) : mergeTarget;
  const ack = await request({ type: "saveMeal", ...op, ...(target && { mergeTarget: target }) });
  if (!p.items.length && p.date < useCart.getState().today) {
    // 历史订单不在实时快照里。确认删除后再移除，冲突或结果不明则重拉。
    const history = useHistory.getState();
    if (ack.ok || ack.code === "not_found") history.removeFromCache(p.mealId);
    else if (ack.code === "conflict" || !ack.code) void history.invalidateAll();
  } else if (ack.ok || ack.code === "conflict") {
    refreshIfPast(p.date, fromDate);
  }
  return ack;
}

type DeleteTarget = Pick<Meal, "id" | "mealDate" | "slot" | "rev">;

/** 只删除确认时看到的版本。旧卡片回调没有版本，不能用实时快照补齐。 */
export async function deleteMeal(
  target: DeleteTarget | { mealId: string; date: string },
  reqId = newReqId(),
): Promise<Ack> {
  if (!("rev" in target) || !Number.isInteger(target.rev)) {
    return { ok: false, code: "conflict", reason: "请刷新订单后重新确认删除" };
  }
  const ack = await saveMeal({
    reqId,
    mealId: target.id,
    rev: target.rev,
    date: target.mealDate,
    slot: target.slot,
    items: [],
  });
  if (ack.code === "conflict") return { ...ack, reason: "订单已被修改，未删除" };
  return ack;
}

// ── 买菜勾选 ──────────────────────────────────────────────────────────────
// 勾选先记进 store.buyQueue（界面立刻按它显示），再在后台发给服务端：
// - 服务端快照为准，本地没确认的勾选叠在快照上面，所以旧快照盖不掉刚点的勾选
// - 断网、超时都不回滚，联网后继续发（reqId 去重，重发不会出错）
// - 只有服务端明确拒绝（订单没了、没有这个食材）才撤销，并提示原因

/** 正在发送中的勾选，避免重复发 */
const sendingBuys = new Set<string>();
let retryTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleRetry() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    drainBuys();
  }, 4000);
}

/** 把队列里的勾选发出去；联网、切回前台、定时重试时都会调用 */
export function drainBuys() {
  if (typeof window === "undefined") return;
  if (getSyncStatus() !== "online") return;
  for (const job of useCart.getState().buyQueue) {
    if (sendingBuys.has(job.reqId)) continue;
    sendingBuys.add(job.reqId);
    void request(job).then((ack) => {
      sendingBuys.delete(job.reqId);
      if (ack.ok) {
        useCart.getState().settleBuy(job.reqId);
      } else if (ack.code) {
        // 服务端明确拒绝：撤销这次勾选
        useCart.getState().settleBuy(job.reqId);
        toast(ack.reason ?? "勾选没有生效");
      } else {
        // 超时 / 掉线：保留，稍后重发
        scheduleRetry();
      }
    });
  }
}

if (typeof window !== "undefined") {
  onSyncStatus((st) => {
    if (st === "online") drainBuys();
  });
  // 从后台切回来：连接可能已经悄悄断了，先补发一轮，发不出去会按重试节奏再来
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") drainBuys();
  });
}

/** 勾选 / 取消勾选买菜清单里的一项（合并后的食材可能涉及多张订单） */
export function buy(mealIds: string[], name: string, done: boolean): void {
  useCart.getState().queueBuy({ type: "buy", reqId: newReqId(), mealIds, name, done });
  drainBuys();
}
