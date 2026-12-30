"use client";

import dynamic from "next/dynamic";
import { useState } from "react";
import { ArrowLeft, type Icon } from "@phosphor-icons/react";
import { motion, useMotionValueEvent, useTransform } from "motion/react";
import { getDish } from "@/data/dishes";
import { catIcon, prepTabIcon, tabIcon } from "@/lib/icons";
import { dayLabel, shortDate } from "@/lib/meal-time";
import { deleteMeal } from "@/lib/meal-actions";
import { confirmPlanSlot, deletePlanSlot, savePlanSlot } from "@/lib/plan-actions";
import { usePrepUi, type PrepRange, type PrepSeg } from "@/lib/prep-store";
import type { Meal } from "@/lib/protocol";
import { useCart } from "@/lib/store";
import { catTheme } from "@/lib/theme";
import { useMealsSplit } from "@/lib/use-meals";
import { useTabs, type TabKey } from "@/lib/tab-store";
import { ui } from "@/lib/ui";
import { cn, haptic } from "@/lib/utils";
import { MealTicket } from "./meal-ticket";
import { ShoppingList, useShoppingData } from "./shopping-list";
import { SwipePanels, usePager, type Pager } from "./swipe-panels";

const WeeklyPlanView = dynamic(() => import("./weekly-plan-view").then((m) => m.WeeklyPlanView));

const SEGS: PrepSeg[] = ["dishes", "shop"];
const RANGES: { key: PrepRange; label: string }[] = [
  { key: "thisWeek", label: "本周" },
  { key: "nextWeek", label: "下周" },
  { key: "all", label: "全部" },
  { key: "date", label: "指定日期" },
];

export function PrepView() {
  const [weeklyOpen, setWeeklyOpen] = useState(false);
  const openWeeklyPlan = () => {
    haptic(6);
    setWeeklyOpen(true);
  };
  return weeklyOpen ? (
    <WeeklyPlanPage onBack={() => setWeeklyOpen(false)} />
  ) : (
    <PrepOrders openWeeklyPlan={openWeeklyPlan} />
  );
}

/** 周计划使用完整快照，不受备菜分段和日期筛选影响。 */
function WeeklyPlanPage({ onBack }: { onBack: () => void }) {
  const today = useCart((s) => s.today);
  const planSlots = useCart((s) => s.planSlots);
  const existingMeals = useCart((s) => s.meals);
  const returnToPrep = () => {
    onBack();
    window.scrollTo({ top: 0, behavior: "instant" });
  };

  return (
    <>
      <header className="sticky top-0 z-20 flex items-center gap-2 bg-paper/90 px-4 pt-4 pb-2 backdrop-blur-lg">
        <button
          type="button"
          aria-label="返回备菜"
          className={cn(ui.iconBtn, "-ml-1.5 text-ink")}
          onClick={() => {
            haptic(4);
            returnToPrep();
          }}
        >
          <ArrowLeft size={19} />
        </button>
        <h1 className="font-display text-[22px] tracking-wider text-ink">周计划</h1>
      </header>
      <WeeklyPlanView
        today={today}
        planSlots={planSlots}
        existingMeals={existingMeals}
        onSaveSlot={({ items, ...target }) =>
          !items.length && target.slotId
            ? deletePlanSlot({ ...target, slotId: target.slotId })
            : savePlanSlot({ ...target, items })
        }
        onConfirmSlot={confirmPlanSlot}
        onConfirmed={(date) => {
          usePrepUi.getState().showDishesOn(date);
          returnToPrep();
        }}
      />
    </>
  );
}

/**
 * 备菜页：仅显示还未过饭点的订单。两个并排的视图——菜品（一餐一组）和买菜清单，
 * 顶部 iOS 分段控件切换，也可以左右滑动。
 * 订单编辑面板由 tabs-host 全局挂一份，这里只管 openMealEdit。
 */
function PrepOrders({ openWeeklyPlan }: { openWeeklyPlan: () => void }) {
  const { upcoming } = useMealsSplit();
  const today = useCart((s) => s.today);
  const seg = usePrepUi((s) => s.seg);
  const setSeg = usePrepUi((s) => s.setSeg);
  const index = SEGS.indexOf(seg);
  const pager = usePager(index);
  const shop = useShoppingData(upcoming, today);
  const { meals: shown, range, days, date } = shop;
  const hasUpcoming = upcoming.length > 0;
  const dishCount = shown.reduce((n, m) => n + m.items.length, 0);

  const pick = (i: number) => {
    if (i === index) return;
    haptic(6);
    pager.snapTo(i);
    setSeg(SEGS[i]);
  };

  return (
    // 至少铺满到底栏上方，面板内容短时下面的空白也在滑动区里
    <div className="flex min-h-[calc(100dvh-3.5rem-env(safe-area-inset-bottom))] flex-col">
      <header className="px-4 pt-4 pb-1">
        <div className="flex items-center justify-between">
          <h1 className="font-display text-[22px] tracking-wider text-ink">备菜</h1>
          <button type="button" onClick={openWeeklyPlan} className={cn(ui.chip, ui.chipSoft)}>
            周计划
          </button>
        </div>
        {hasUpcoming && (
          <p className="mt-1 text-[12px] text-ink-3" aria-live="polite">
            <span className="tabular-nums text-ink-2">{shown.length}</span> 餐 ·{" "}
            <span className="tabular-nums text-ink-2">{dishCount}</span> 道菜
          </p>
        )}
      </header>

      {/* 吸顶：分段控件 + 日期筛选，同时作用于两个视图 */}
      {hasUpcoming && (
        <div className="sticky top-0 z-20 bg-paper/90 backdrop-blur-lg hairline-b">
          <PrepSegmented
            pager={pager}
            index={index}
            onPick={pick}
            items={[
              { text: "菜品", Icon: prepTabIcon.dishes, badge: String(dishCount) },
              {
                text: "买菜清单",
                Icon: prepTabIcon.shopping,
                badge: shop.total > 0 ? `${shop.done}/${shop.total}` : undefined,
              },
            ]}
          />
          <PrepFilters range={range} days={days} date={date} today={today} />
        </div>
      )}

      {shown.length === 0 ? (
        <div className="flex flex-1 items-center justify-center pb-16">
          <Empty
            rangeLabel={hasUpcoming ? RANGES.find((r) => r.key === range)?.label : undefined}
            onOpenWeeklyPlan={openWeeklyPlan}
          />
        </div>
      ) : (
        <SwipePanels
          className="flex-1"
          pager={pager}
          index={index}
          onIndexChange={(i) => setSeg(SEGS[i])}
          panels={[
            <div key="dishes" className="px-4 pt-3 pb-8">
              <DishGroups meals={shown} />
            </div>,
            <div key="shop" className="px-4 pt-3 pb-8">
              <ShoppingList data={shop} />
            </div>,
          ]}
        />
      )}
    </div>
  );
}

// 切回「指定日期」或原日期的订单被删时，让选中项保持可见。
function revealDay(button: HTMLButtonElement | null) {
  button?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}

function PrepFilters({
  range,
  days,
  date,
  today,
}: {
  range: PrepRange;
  days: string[];
  date: string | null;
  today: string;
}) {
  const setRange = usePrepUi((s) => s.setRange);
  const setDate = usePrepUi((s) => s.setDate);
  return (
    <div className="pt-0.5 pb-2.5">
      <div role="group" aria-label="备菜范围" className="grid grid-cols-4 gap-2 px-4">
        {RANGES.map(({ key, label }) => (
          <button
            key={key}
            type="button"
            aria-pressed={range === key}
            onClick={() => {
              if (range === key) return;
              haptic(6);
              setRange(key);
            }}
            className={cn(ui.chip, "px-1", range === key ? ui.chipOn : ui.chipOff)}
          >
            {label}
          </button>
        ))}
      </div>
      {range === "date" && (
        <div
          role="group"
          aria-label="就餐日期"
          className="no-scrollbar mt-2 flex gap-2 overflow-x-auto px-4"
        >
          {days.map((day) => (
            <button
              key={day}
              ref={date === day ? revealDay : undefined}
              type="button"
              aria-pressed={date === day}
              onClick={() => {
                if (date === day) return;
                haptic(6);
                setDate(day);
              }}
              className={cn(ui.chip, date === day ? ui.chipSoft : ui.chipOff)}
            >
              {dayLabel(day, today) ?? shortDate(day, today)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** iOS 分段控件：整宽轨道 + 白色滑块；滑块直接订阅手势进度，跟手平移 */
function PrepSegmented({
  pager,
  index,
  onPick,
  items,
}: {
  pager: Pager;
  index: number;
  onPick: (i: number) => void;
  items: { text: string; Icon: Icon; badge?: string }[];
}) {
  // 手势拖过一半时文字就切到新页的强调态，不必等松手
  const [near, setNear] = useState(index);
  useMotionValueEvent(pager.pos, "change", (v) => setNear(v >= 0.5 ? 1 : 0));
  // 滑块宽度 = 一格宽，平移 pos × 自身宽度
  const thumbX = useTransform(pager.pos, (p) => `${p * 100}%`);

  return (
    <div className="px-4 pt-2 pb-2.5">
      <div
        role="tablist"
        aria-label="备菜视图"
        className="relative grid h-9 grid-cols-2 rounded-[10px] bg-paper-2 p-0.5"
      >
        <motion.div
          aria-hidden
          style={{ x: thumbX }}
          className="pointer-events-none absolute inset-y-0.5 left-0.5 w-[calc(50%-2px)] rounded-lg bg-card shadow-2xs"
        />
        {items.map((it, i) => (
          <button
            key={it.text}
            type="button"
            role="tab"
            aria-selected={i === index}
            onClick={() => onPick(i)}
            className={cn(
              "relative z-10 inline-flex items-center justify-center gap-1.5 text-[13px] transition-colors active:opacity-60",
              i === near ? "font-medium text-ink" : "text-ink-3",
            )}
          >
            <it.Icon size={15} weight={i === near ? "fill" : "regular"} className="shrink-0" />
            {it.text}
            {it.badge && (
              <span className="ml-1 font-normal tabular-nums text-ink-3">{it.badge}</span>
            )}
          </button>
        ))}
      </div>
    </div>
  );
}

/** 菜品视图：一餐一张订单卡，和订单页同一套小票 */
function DishGroups({ meals }: { meals: Meal[] }) {
  return (
    <div className="flex flex-col gap-3">
      {meals.map((meal) => (
        <MealTicket
          key={meal.id}
          meal={meal}
          dishFocus="ingredients"
          onDelete={async () => (await deleteMeal({ mealId: meal.id, date: meal.mealDate })).ok}
        />
      ))}
    </div>
  );
}

const FishIcon = catIcon.seafood;

function Empty({
  rangeLabel,
  onOpenWeeklyPlan,
}: {
  rangeLabel?: string;
  onOpenWeeklyPlan: () => void;
}) {
  // 和点菜单一样忽略已下架的菜，避免把人带到空的点菜单。
  const hasDishes = useCart((s) => s.items.some((i) => i.qty > 0 && !!getDish(i.dishId)));
  const setActiveTab = useTabs((s) => s.setActiveTab);
  const setRange = usePrepUi((s) => s.setRange);
  const PrimaryIcon = hasDishes ? tabIcon.cart : tabIcon.menu;
  const goTo = (tab: TabKey) => {
    haptic(6);
    setActiveTab(tab);
  };
  const hint = hasDishes
    ? "点菜单里已有菜，下单后生成买菜清单。"
    : "去菜单挑几道菜，或随机抽一道试试。";
  const action = cn(ui.chip, "h-10 px-4 text-[13px]");

  return (
    <div className="flex flex-col items-center justify-center px-4 text-center">
      <p className="flex items-center gap-1.5 font-display text-[18px] tracking-wider text-ink">
        {rangeLabel}还没有要做的菜
        {/* 与菜单页「海鲜」分类同一个图标、同一个墨青色 */}
        <FishIcon size={20} weight="fill" color={catTheme.seafood.hex} style={{ opacity: 0.7 }} aria-hidden />
      </p>
      <p className="mt-2 text-[12.5px] leading-relaxed text-ink-3">
        {rangeLabel ? "其他日期还有订单，可以切换日期查看。" : hint}
      </p>
      <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
        {rangeLabel ? (
          <button
            type="button"
            onClick={() => {
              haptic(6);
              setRange("all");
            }}
            className={cn(action, ui.chipOn)}
          >
            查看全部
          </button>
        ) : (
          <button
            type="button"
            onClick={() => goTo(hasDishes ? "cart" : "menu")}
            className={cn(action, ui.chipOn)}
          >
            <PrimaryIcon size={15} aria-hidden />
            {hasDishes ? "去下单" : "去点菜"}
          </button>
        )}
        {!rangeLabel && !hasDishes && (
          <button
            type="button"
            onClick={() => goTo("draw")}
            className={cn(action, ui.chipOff)}
          >
            <tabIcon.draw size={15} aria-hidden />
            抽一道
          </button>
        )}
        <button type="button" onClick={onOpenWeeklyPlan} className={cn(action, ui.chipSoft)}>
          周计划
        </button>
      </div>
    </div>
  );
}
