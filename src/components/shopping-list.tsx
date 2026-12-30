"use client";

import { useMemo } from "react";
import { Check, CopySimple, Minus } from "@phosphor-icons/react";
import { toast } from "sonner";
import { buy, drainBuys, newReqId } from "@/lib/meal-actions";
import { selectPrepMeals, usePrepUi } from "@/lib/prep-store";
import type { Meal } from "@/lib/protocol";
import { buildMealShoppingList, isBought, type MealShopItem } from "@/lib/shopping";
import { useCart } from "@/lib/store";
import { useGuard } from "@/lib/use-guard";
import { cn, haptic } from "@/lib/utils";
import { GroupCard, GroupRow } from "./grouped-list";

/**
 * 买菜清单的数据：主料 / 辅料 / 调料一视同仁，都能勾选、都计进度。
 * 先筛正式订单，再合并食材。菜品、概要、进度和勾选共用同一批订单。
 */
export function useShoppingData(upcoming: Meal[], today: string) {
  const range = usePrepUi((s) => s.range);
  const picked = usePrepUi((s) => s.date);
  const bought = useCart((s) => s.bought);
  const buyQueue = useCart((s) => s.buyQueue);
  const selection = useMemo(
    () => selectPrepMeals(upcoming, today, range, picked),
    [upcoming, today, range, picked],
  );
  const { meals } = selection;
  const { groups, items, showSource } = useMemo(() => {
    const groups = buildMealShoppingList(meals);
    // 清单已跨组按食材名合并，同名食材只占一行。
    const items = new Map<string, MealShopItem>();
    for (const group of groups) {
      for (const item of group.items) items.set(item.name, item);
    }
    const dishIds = new Set(meals.flatMap((m) => m.items.map((i) => i.dishId)));
    return { groups, items, showSource: dishIds.size > 1 };
  }, [meals]);

  const { checked, pending } = useMemo(() => {
    const checked = new Set<string>();
    for (const item of items.values()) {
      if (isBought(item, bought)) checked.add(item.name);
    }
    // 跨周、跨天切换时，只计与当前行订单有交集的勾选或取消。
    const pending = new Set<string>();
    for (const job of buyQueue) {
      const item = items.get(job.name);
      if (item && job.mealIds.some((id) => item.mealIds.includes(id))) pending.add(job.name);
    }
    return { checked, pending };
  }, [items, bought, buyQueue]);

  return {
    ...selection,
    range,
    groups,
    showSource,
    total: items.size,
    done: checked.size,
    checked,
    pending,
  };
}

/** 分割线缩进：行内左边距 14 + 勾选圈 20 + 间距 10 */
const ROW_INSET = 44;

/**
 * 买菜清单：只显示当前筛选范围的食材，勾选状态实时同步给所有人。
 * 样式是 iOS 分组列表：组标题在卡片外，卡片内一行一样食材。
 * 顺序固定，勾选不改变行高和位置；多道菜时在食材下方显示来源。
 */
export function ShoppingList({ data }: { data: ReturnType<typeof useShoppingData> }) {
  const { groups, showSource, total, done, checked, pending } = data;

  const copy = useGuard(async () => {
    const text = groups
      .map((g) => `【${g.group}】\n` + g.items.map((i) => `${i.name} ${i.amount}`).join("\n"))
      .join("\n\n");
    try {
      await navigator.clipboard.writeText(text);
      toast("已复制清单");
    } catch {
      toast("复制失败，请长按手动选择");
    }
  }, 1000);

  // 勾选状态全部来自 store.bought（服务端快照 + 本地还没确认的勾选），这里不再另存状态
  const toggle = (item: MealShopItem, on: boolean) => {
    haptic(6);
    buy(item.mealIds, item.name, !on);
  };
  // 仍按食材独立入队、重试和确认。整组入队后只扫描一次发送队列。
  const toggleGroup = (items: MealShopItem[], next: boolean) => {
    haptic(8);
    const { queueBuy } = useCart.getState();
    for (const { name, mealIds } of items) {
      if (checked.has(name) === next) continue;
      queueBuy({ type: "buy", reqId: newReqId(), mealIds, name, done: next });
    }
    drainBuys();
  };

  if (groups.length === 0) {
    return <p className="py-14 text-center text-[13px] text-ink-3">这几餐没有要买的食材</p>;
  }

  const allDone = total > 0 && done >= total;

  return (
    <div>
      {/* 进度 */}
      {total > 0 && (
        <div className="mb-4 px-1">
          <div className="mb-2 flex items-center justify-between gap-3">
            <p className="flex h-5 items-center gap-1.5 text-[12.5px] text-ink-2">
              {allDone ? (
                <>
                  <Check size={14} weight="bold" className="text-accent" />
                  <span className="font-display tracking-wider text-accent">都买齐了</span>
                </>
              ) : (
                <>
                  已买 <span className="tabular-nums text-ink">{done}</span> /{" "}
                  <span className="tabular-nums">{total}</span>
                </>
              )}
              <span role="status">
                {pending.size > 0 && (
                  <span className="rounded-full bg-caramel-soft px-2 py-0.5 text-[11px] tabular-nums text-ink-2">
                    {pending.size} 项待同步
                  </span>
                )}
              </span>
            </p>
            <button
              type="button"
              onClick={copy}
              className="-mr-1 flex items-center gap-1 px-1 py-0.5 text-[12px] text-ink-3 transition active:opacity-60"
            >
              <CopySimple size={14} />
              复制
            </button>
          </div>
          <div
            role="progressbar"
            aria-label="买菜进度"
            aria-valuemin={0}
            aria-valuemax={total}
            aria-valuenow={done}
            className="h-1 overflow-hidden rounded-full bg-paper-2"
          >
            <div
              className="h-full rounded-full bg-accent transition-[width] duration-300"
              style={{ width: `${(done / total) * 100}%` }}
            />
          </div>
        </div>
      )}

      <div className="flex flex-col gap-5">
        {groups.map((g) => {
          // 顺序固定（用得多的在前），勾选不改变位置
          const groupDone = g.items.filter((it) => checked.has(it.name)).length;
          return (
            <section key={g.group}>
              <GroupHeader
                title={g.group}
                done={groupDone}
                total={g.items.length}
                onToggle={(next) => toggleGroup(g.items, next)}
              />
              <GroupCard>
                {g.items.map((it, idx) => (
                  <ShopRow
                    key={it.name}
                    item={it}
                    last={idx === g.items.length - 1}
                    on={checked.has(it.name)}
                    pending={pending.has(it.name)}
                    onToggle={toggle}
                    showSource={showSource}
                  />
                ))}
              </GroupCard>
            </section>
          );
        })}
      </div>
    </div>
  );
}

function ShopRow({
  item,
  last,
  on,
  pending,
  onToggle,
  showSource,
}: {
  item: MealShopItem;
  last: boolean;
  on: boolean;
  pending: boolean;
  onToggle: (item: MealShopItem, on: boolean) => void;
  /** 清单只来自一道菜时不必每行重复写菜名 */
  showSource: boolean;
}) {
  // 食材下面一行小字写用在哪几道菜（参考 iOS 提醒事项的副标题），不用点开
  const source =
    item.from.length > 2
      ? `${item.from.slice(0, 2).join("、")} 等 ${item.from.length} 道`
      : item.from.join("、");

  return (
    <GroupRow last={last} inset={ROW_INSET}>
      {/* 整行就是勾选，行内没有别的可点元素 */}
      <button
        type="button"
        aria-pressed={on}
        onClick={() => onToggle(item, on)}
        className="flex min-h-12 w-full items-center gap-2.5 px-3.5 py-2.5 text-left transition active:bg-paper"
      >
        <span
          className={cn(
            "relative grid size-5 shrink-0 place-items-center rounded-full border-[1.5px] transition",
            on ? "border-accent bg-accent text-white" : "border-line-2",
          )}
        >
          {on && <Check size={11} weight="bold" />}
          {pending && (
            <span className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-caramel ring-2 ring-card">
              <span className="sr-only">待同步</span>
            </span>
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span
            className={cn(
              "block truncate text-[14.5px] leading-snug transition",
              on ? "text-ink-3 line-through" : "text-ink",
            )}
          >
            {item.name}
          </span>
          {showSource && source && (
            <span className="mt-0.5 block truncate text-[11.5px] leading-snug text-ink-3">{source}</span>
          )}
        </span>
        <span className={cn("shrink-0 text-[12px] tabular-nums", on ? "text-line-2" : "text-ink-2")}>
          {item.amount}
        </span>
      </button>
    </GroupRow>
  );
}

/**
 * 组标题条（主料 / 辅料 / 调料）：整条都能点，前面是三态勾选框。
 * 全勾 → 实心对勾；部分勾 → 横杠；没勾 → 空圈。点一下整组全选 / 全取消。
 */
function GroupHeader({
  title,
  done,
  total,
  onToggle,
}: {
  title: string;
  done: number;
  total: number;
  onToggle: (next: boolean) => void;
}) {
  const all = total > 0 && done >= total;
  const some = done > 0 && !all;
  return (
    <button
      type="button"
      aria-pressed={some ? "mixed" : all}
      aria-label={`${title}，已买 ${done} / ${total}，点一下${all ? "全部取消" : "全部勾选"}`}
      onClick={() => onToggle(!all)}
      className="flex min-h-11 w-full items-center gap-2.5 rounded-lg px-3.5 text-left transition active:bg-paper-2"
    >
      <span
        className={cn(
          "grid size-5 shrink-0 place-items-center rounded-full border-[1.5px] transition",
          all || some ? "border-accent bg-accent text-white" : "border-line-2",
        )}
      >
        {all && <Check size={11} weight="bold" />}
        {some && <Minus size={11} weight="bold" />}
      </span>
      <span className="min-w-0 flex-1 truncate font-display text-[16px] tracking-wider text-ink">{title}</span>
      <span className="shrink-0 text-[11px] tabular-nums text-ink-3">
        {done}/{total}
      </span>
    </button>
  );
}
