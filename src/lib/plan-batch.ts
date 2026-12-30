import { addDays, isMealOver, type Slot } from "./meal-time";
import type { confirmPlanSlot, savePlanSlot } from "./plan-actions";
import type { Meal, PlanItem, PlanSlot } from "./protocol";

export type PlanBatchMode = "copy" | "confirm";

type Snapshot = {
  today: string;
  now: number;
  planSlots: readonly PlanSlot[];
  existingMeals: readonly Meal[];
};

type BatchRequest =
  | { mode: "copy"; args: { date: string; slot: Slot; rev: 0; items: PlanItem[]; reqId: string } }
  | { mode: "confirm"; args: { slotId: string; rev: number; reqId: string } };

export type PlanBatchRow = {
  date: string;
  slot: Slot;
  items: PlanItem[];
} & (
  | { status: "skipped"; reason: string }
  | { status: "ready" | "sending" | "success" | "failed"; request: BatchRequest; reason?: string }
);

function draftAt(snapshot: Snapshot, date: string, slot: Slot) {
  return snapshot.planSlots.find((p) => p.date === date && p.slot === slot);
}

function skipReason(snapshot: Snapshot, mode: PlanBatchMode, date: string, slot: Slot) {
  if (isMealOver(date, slot, snapshot.now, snapshot.today)) return "已过饭点";
  if (mode === "copy" && draftAt(snapshot, date, slot)) return "已有草稿";
  if (snapshot.existingMeals.some((m) => m.mealDate === date && m.slot === slot)) return "已有正式订单";
}

/** 预览覆盖所选周的所有非空草稿。复制按目标餐判断饭点，本周吃过的餐也能作为模板。 */
export function buildPlanBatch({
  mode, monday, hasDish, newReqId, ...snapshot
}: Snapshot & {
  mode: PlanBatchMode;
  monday: string;
  hasDish: (id: string) => boolean;
  newReqId: () => string;
}): PlanBatchRow[] {
  const end = addDays(monday, 7);
  return snapshot.planSlots
    .filter((p) => p.date >= monday && p.date < end && p.items.length)
    .sort((a, b) => a.date.localeCompare(b.date) || a.slot - b.slot)
    .map((plan): PlanBatchRow => {
      const date = mode === "copy" ? addDays(plan.date, 7) : plan.date;
      const { slot } = plan;
      const items = plan.items.map((item) => ({ ...item }));
      const reason = skipReason(snapshot, mode, date, slot)
        ?? (items.some((item) => !hasDish(item.dishId)) ? "含已下架的菜" : undefined);
      if (reason) return { date, slot, items, status: "skipped", reason };

      // 新建永远不带目标草稿标识。确认只消费看到的版本，绝不自动合入正式单。
      const reqId = newReqId();
      const request: BatchRequest = mode === "copy"
        ? { mode, args: { date, slot, rev: 0, items, reqId } }
        : { mode, args: { slotId: plan.id, rev: plan.rev, reqId } };
      return { date, slot, items, status: "ready", request };
    });
}

type BatchActions = {
  /** 每餐发送前取最新快照。断线或离开页面时返回 null，未发送的餐保留待处理。 */
  current: () => Snapshot | null;
  onSaveSlot: typeof savePlanSlot;
  onConfirmSlot: typeof confirmPlanSlot;
  onChange: (index: number, row: PlanBatchRow) => void;
  onStale: () => void;
};

/** 各餐独立提交。首次只处理待发送项，重试只处理指定的那次未获明确回执的请求。 */
export async function runPlanBatch(
  rows: readonly PlanBatchRow[],
  { current, onSaveSlot, onConfirmSlot, onChange, onStale }: BatchActions,
  retryIndex?: number,
) {
  for (const [index, row] of rows.entries()) {
    if (row.status !== (retryIndex === undefined ? "ready" : "failed")) continue;
    if (retryIndex !== undefined && index !== retryIndex) continue;
    const snapshot = current();
    if (!snapshot) break;
    const { request, date, slot, items } = row;
    const live = draftAt(snapshot, date, slot);
    // 超时后草稿已生成或已消费，可能只是丢了回执。此时按原号查询结果，其他情况仍要检查饭点和占用。
    const mayHaveApplied = row.status === "failed" && (request.mode === "copy" ? !!live : !live);
    if (!mayHaveApplied) {
      const reason = skipReason(snapshot, request.mode, date, slot);
      if (reason) {
        onChange(index, { date, slot, items, status: "skipped", reason });
        continue;
      }
      if (request.mode === "confirm" && (live?.id !== request.args.slotId || live.rev !== request.args.rev)) {
        onChange(index, { date, slot, items, status: "skipped", reason: "草稿已变更，请重新预览" });
        continue;
      }
    }

    onChange(index, { ...row, status: "sending", reason: undefined });
    let result;
    try {
      result = request.mode === "copy"
        ? await onSaveSlot(request.args)
        : await onConfirmSlot(request.args);
    } catch {
      result = { ok: false };
    }
    if (result.ok) {
      onChange(index, { ...row, status: "success", reason: undefined });
    } else if (!result.code) {
      onChange(index, { ...row, status: "failed", reason: result.reason ?? "网络异常，结果待确认" });
    } else {
      if (["conflict", "not_found", "occupied"].includes(result.code)) onStale();
      onChange(index, { date, slot, items, status: "skipped", reason: result.reason ?? "请重新核对这餐" });
    }
  }
}
