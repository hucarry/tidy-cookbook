"use client";

import type { RequestOp } from "./protocol";
import { request, type Ack } from "./sync";

type SavePlan = Omit<Extract<RequestOp, { type: "savePlan" }>, "type">;
type ConfirmPlan = Omit<Extract<RequestOp, { type: "confirmPlan" }>, "type">;

/** 用 newReqId() 给一次操作分配编号，超时重试复用原编号和参数。新建用 rev=0。 */
export function savePlanSlot(p: SavePlan): Promise<Ack> {
  return request({ ...p, type: "savePlan" });
}

/** 删除也是一次带版本的保存，避免误删别人重建或刚改过的草稿。 */
export function deletePlanSlot(p: Omit<SavePlan, "items"> & { slotId: string }): Promise<Ack> {
  return savePlanSlot({ ...p, items: [] });
}

/** 只发草稿标识和版本，菜品及日期由服务端读取。合并时传入用户确认过的目标单版本。 */
export function confirmPlanSlot({ reqId, slotId, rev, mergeTarget }: ConfirmPlan): Promise<Ack> {
  return request({ type: "confirmPlan", reqId, slotId, rev, mergeTarget });
}
