"use client";

import { useLayoutEffect, useRef } from "react";
import type { Dish } from "@/data/types";
import { useDishSheet } from "@/lib/ui-store";
import { haptic } from "@/lib/utils";
import { DishAction } from "./dish-action";
import { DishThumb } from "./dish-thumb";
import { Meta } from "./meta";
import { RatingBadge } from "./rating-badge";

/** 加减到 0 或上限时按钮会被替换或禁用，让后续按键仍落在同一张卡片内。 */
export function useDishActionFocus(items: readonly { dishId: string }[]) {
  const action = useRef<{ button: HTMLButtonElement; card: Element } | null>(null);

  useLayoutEffect(() => {
    const prev = action.current;
    action.current = null;
    if (!prev || (prev.button.isConnected && !prev.button.disabled)) return;
    // 浏览器可能到下一帧才让禁用的按钮失焦。用户已移到别处则不抢焦点。
    if (document.activeElement !== document.body && document.activeElement !== prev.button) return;
    const buttons = prev.card.querySelectorAll<HTMLButtonElement>("button:enabled");
    buttons[buttons.length - 1]?.focus({ preventScroll: true });
  }, [items]);

  return (e: React.MouseEvent) => {
    const button = e.target instanceof Element ? e.target.closest("button") : null;
    const card = button?.closest("[data-dish-card]");
    action.current = button && card && button === document.activeElement ? { button, card } : null;
  };
}

export function DishCard({ dish, priority }: { dish: Dish; priority?: boolean }) {
  const open = useDishSheet((s) => s.open);

  return (
    <div
      data-dish-card
      role="button"
      tabIndex={0}
      onClick={(e) => {
        // 加减按钮节流时可能没有消费 click，仍不能把它当作卡片点击。
        if (e.target instanceof Element && e.target.closest("button")) return;
        haptic(6);
        open(dish.id);
      }}
      onKeyDown={(e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.stopPropagation();
        // 子按钮保留原生键盘点击，只有卡片本身获得焦点时才打开详情。
        if (e.target !== e.currentTarget || e.defaultPrevented || e.nativeEvent.isComposing) return;
        if (e.altKey || e.ctrlKey || e.metaKey) return;
        e.preventDefault();
        if (!e.repeat) e.currentTarget.click();
      }}
      className="group flex w-full cursor-pointer items-stretch gap-3 rounded-card border border-line bg-card p-2.5 text-left transition active:border-line-2 active:bg-paper"
    >
      <DishThumb dish={dish} priority={priority} className="size-[76px] shrink-0 rounded-[10px]" />

      <div className="flex min-w-0 flex-1 flex-col justify-between py-0.5">
        <div className="min-w-0">
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="truncate font-display text-[16px] leading-tight tracking-wide text-ink">
              {dish.name}
            </h3>
            <RatingBadge dishId={dish.id} />
          </div>
          <p className="mt-1 line-clamp-2 text-[11.5px] leading-[1.55] text-ink-3">
            {dish.desc}
          </p>
        </div>

        <div className="mt-1.5 flex items-center justify-between">
          <Meta dish={dish} />
          <DishAction dish={dish} />
        </div>
      </div>
    </div>
  );
}
