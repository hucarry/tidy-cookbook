"use client";

import { PencilSimple, Trash } from "@phosphor-icons/react";
import { toast } from "sonner";
import { useConfirm } from "@/lib/confirm-store";
import { deleteMeal } from "@/lib/meal-actions";
import type { Meal } from "@/lib/protocol";
import { getSyncStatus, useSyncStatus } from "@/lib/sync";
import { haptic } from "@/lib/utils";
import { openMealEdit } from "./meal-edit-sheet";

/**
 * 订单卡片右上角的「编辑 / 删除」两个图标，订单页和备菜页共用。
 * MealTicket 用 onDelete 控制入口是否可见。旧回调可能只有 id，实际删除统一使用卡片快照。
 */
export function MealCardActions({
  meal,
  title,
}: {
  meal: Meal;
  title: string;
  onDelete: () => Promise<boolean>;
}) {
  const confirm = useConfirm((s) => s.confirm);
  const online = useSyncStatus() === "online";
  const btn =
    "grid size-8 shrink-0 place-items-center rounded-full text-ink-3 transition active:scale-90 active:bg-paper-2";

  return (
    <span className="-mr-2 flex shrink-0 items-center">
      <button
        type="button"
        aria-label={`编辑 ${title}`}
        onClick={() => {
          haptic(6);
          openMealEdit(meal);
        }}
        className={btn}
      >
        <PencilSimple size={16} />
      </button>
      <button
        type="button"
        aria-label={online ? `删除 ${title}` : `离线中，无法删除 ${title}`}
        disabled={!online}
        title={online ? undefined : "离线中，联网后才能删除"}
        onClick={() => {
          const { id, mealDate, slot, rev } = meal;
          confirm({
            title: `删除\n${title}？`,
            desc: "删除后无法恢复",
            confirmText: "删除",
            onConfirm: async () => {
              if (getSyncStatus() !== "online") {
                toast("离线中，联网后才能删除");
                return;
              }
              const ack = await deleteMeal({ id, mealDate, slot, rev });
              toast(ack.ok ? "订单已删除" : ack.reason ?? "删除失败，请稍后重试");
            },
          });
        }}
        className={`${btn} disabled:opacity-40`}
      >
        <Trash size={16} />
      </button>
    </span>
  );
}
