"use client";

import { useRef, useState } from "react";
import { Check } from "@phosphor-icons/react";
import { toast } from "sonner";
import { Drawer } from "vaul";
import type { Dish } from "@/data/types";
import { newReqId } from "@/lib/meal-actions";
import {
  dayLabel,
  defaultPick,
  isMealDate,
  isMealOver,
  mealKey,
  mealTitle,
  pickableDays,
  planDays,
  shortDate,
  SLOTS,
  type Slot,
} from "@/lib/meal-time";
import { savePlanSlot } from "@/lib/plan-actions";
import { useCart } from "@/lib/store";
import { useSyncStatus } from "@/lib/sync";
import { ui } from "@/lib/ui";
import { useBackClose } from "@/lib/use-back-close";
import { useGuard } from "@/lib/use-guard";
import { useMinuteClock } from "@/lib/use-meals";
import { cn, haptic } from "@/lib/utils";

export type MealPick = { date: string; slot: Slot };

/** 切回今天时，若原来选的餐次已过，顺延到尚可安排的第一餐。 */
function pickPlanDay(date: string, slot: Slot, now: number, today: string): MealPick {
  if (!isMealOver(date, slot, now, today)) return { date, slot };
  return { date, slot: SLOTS.find((s) => !isMealOver(date, s.id, now, today))?.id ?? 4 };
}

/**
 * 「选择用餐时间」两列选择器（参考外卖 App 的送达时间）：
 * 左列日期，右列时段，一次点选完成。受控组件。
 * - 左列灰底，选中项与右列同色，视觉上连成一片。
 * - 右列只有选中行用强调色 + 对勾；该时段已有订单时在名字下写一行小字。
 * - taken：已有订单的 mealKey → 该订单的菜数。
 */
export function MealPicker({
  today,
  value,
  onChange,
  days,
  taken,
  drafts,
  planNow,
  minDate,
  disabled,
  className,
}: {
  today: string;
  value: MealPick;
  onChange: (v: MealPick) => void;
  /** 快捷日期，默认 今天~后天；其他日期通过原生日期选择器选择 */
  days?: string[];
  taken?: Map<string, number>;
  drafts?: Map<string, number>;
  /** 排餐时只开放本周或下周给定的日期，禁用已过饭点的餐次。 */
  planNow?: number;
  /** 普通用户不早于今天，管理员可补录过去的日期 */
  minDate?: string;
  disabled?: boolean;
  className?: string;
}) {
  const dayList = days ?? pickableDays(today);
  const custom = !dayList.includes(value.date);
  const planning = planNow !== undefined;

  return (
    <div
      className={cn(
        "flex overflow-hidden rounded-card border border-line bg-card",
        className,
      )}
    >
      {/* 日期列 */}
      <div
        role="radiogroup"
        aria-label="日期"
        className="w-[104px] shrink-0 bg-paper-2"
      >
        {dayList.map((date) => {
          const on = date === value.date;
          const label = dayLabel(date, today);
          const dateText = shortDate(date);
          const [monthDay, weekday] = dateText.split(" ");
          return (
            <button
              key={date}
              type="button"
              role="radio"
              aria-checked={on}
              disabled={disabled}
              onClick={() => {
                if (on) return;
                haptic(6);
                onChange(planning ? pickPlanDay(date, value.slot, planNow, today) : { ...value, date });
              }}
              className={cn(
                "relative flex w-full flex-col justify-center px-4 text-left transition-colors",
                planning ? "min-h-12" : "min-h-14",
                on ? "bg-card" : "active:bg-line/60",
              )}
            >
              {on && (
                <span
                  aria-hidden
                  className="absolute top-1/2 left-0 h-[18px] w-[3px] -translate-y-1/2 rounded-r-full bg-accent"
                />
              )}
              <span
                className={cn(
                  "text-[15px] leading-tight",
                  on ? "font-medium text-ink" : "text-ink-2",
                )}
              >
                {label ?? weekday}
              </span>
              <span className="mt-0.5 text-[10.5px] leading-tight text-ink-3">
                {label ? dateText : monthDay}
              </span>
            </button>
          );
        })}
        {!planning && (
          <label
            className={cn(
              "relative flex min-h-14 w-full flex-col justify-center px-4 text-left transition-colors focus-within:ring-2 focus-within:ring-inset focus-within:ring-accent",
              custom ? "bg-card" : "active:bg-line/60",
            )}
          >
            {custom && (
              <span
                aria-hidden
                className="absolute top-1/2 left-0 h-[18px] w-[3px] -translate-y-1/2 rounded-r-full bg-accent"
              />
            )}
            <span className={cn("text-[15px] leading-tight", custom ? "font-medium text-ink" : "text-ink-2")}>
              自定义
            </span>
            <span className="mt-0.5 text-[10.5px] leading-tight text-ink-3">
              {custom ? value.date.replaceAll("-", "/") : "选择日期"}
            </span>
            <input
              type="date"
              aria-label="自定义日期"
              value={value.date}
              min={minDate}
              max="9999-12-31"
              disabled={disabled}
              onChange={(e) => {
                const date = e.target.value;
                if (!isMealDate(date) || (minDate && date < minDate) || date === value.date) return;
                haptic(6);
                onChange({ ...value, date });
              }}
              onClick={(e) => {
                try {
                  e.currentTarget.showPicker?.();
                } catch {
                  /* iOS 等环境由原生点击打开 */
                }
              }}
              className="absolute inset-0 size-full cursor-pointer opacity-0 disabled:cursor-default"
            />
          </label>
        )}
      </div>

      {/* 时段列 */}
      <div role="radiogroup" aria-label="用餐" className="flex min-w-0 flex-1 flex-col bg-card">
        {SLOTS.map(({ id, name }) => {
          const past = planning && isMealOver(value.date, id, planNow, today);
          const on = !past && id === value.slot;
          const key = mealKey(value.date, id);
          const exist = taken?.get(key);
          const draft = drafts?.get(key);
          return (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={on}
              disabled={disabled || past}
              onClick={() => {
                if (on) return;
                haptic(6);
                onChange({ ...value, slot: id });
              }}
              className="flex min-h-12 w-full grow items-center gap-2 px-4 py-2 text-left transition-colors enabled:active:bg-paper disabled:opacity-50"
            >
              <span className="min-w-0 flex-1">
                <span
                  className={cn(
                    "block text-[15px] leading-tight transition-colors",
                    on ? "font-medium text-accent" : "text-ink",
                  )}
                >
                  {name}
                </span>
                {past && <span className="text-[11px] text-ink-2">已过饭点</span>}
                {!past && exist !== undefined && (
                  <span className="mt-0.5 block text-[11px] leading-tight text-ink-3">
                    {planning ? `已有订单 · ${exist} 道菜` : `已有 ${exist} 道菜，下单后合并`}
                  </span>
                )}
                {!past && draft !== undefined && (
                  <span className="mt-0.5 block text-[11px] leading-tight text-caramel">
                    周计划草稿 · {draft} 道菜
                  </span>
                )}
              </span>
              {on && <Check size={17} weight="bold" className="shrink-0 text-accent" />}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** 抽菜页独立打开，菜品详情中叠在原抽屉上，取消后仍保留已选份数。 */
export function PlanDishButton({
  dish,
  qty = 1,
  closeDetail,
}: {
  dish: Dish;
  qty?: number;
  closeDetail?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  useBackClose(open, () => cancel.current?.click());
  const Root = closeDetail ? Drawer.NestedRoot : Drawer.Root;

  return (
    <Root
      open={open}
      onOpenChange={setOpen}
      dismissible={!saving}
      repositionInputs={false}
      scrollLockTimeout={0}
      closeThreshold={0.2}
    >
      <Drawer.Trigger asChild>
        <button
          type="button"
          onClick={() => haptic(6)}
          className="h-12 shrink-0 rounded-full border border-accent/30 bg-accent-soft px-3 text-[13px] font-medium whitespace-nowrap text-accent transition active:scale-[0.98]"
        >
          排入周计划
        </button>
      </Drawer.Trigger>
      <Drawer.Portal>
        <Drawer.Overlay className="fixed inset-0 z-50 bg-ink/35" />
        <Drawer.Content className="fixed inset-x-0 bottom-0 z-50 mx-auto flex max-h-[90dvh] max-w-[520px] flex-col rounded-t-2xl border-t border-line bg-paper outline-none">
          <PlanDishForm
            dish={dish}
            qty={qty}
            saving={saving}
            setSaving={setSaving}
            cancel={cancel}
            onSaved={() => {
              setOpen(false);
              closeDetail?.();
            }}
          />
        </Drawer.Content>
      </Drawer.Portal>
    </Root>
  );
}

type PlanSave = Parameters<typeof savePlanSlot>[0];

function PlanDishForm({
  dish,
  qty,
  saving,
  setSaving,
  cancel,
  onSaved,
}: {
  dish: Dish;
  qty: number;
  saving: boolean;
  setSaving: (v: boolean) => void;
  cancel: React.Ref<HTMLButtonElement>;
  onSaved: () => void;
}) {
  const today = useCart((s) => s.today);
  const meals = useCart((s) => s.meals);
  const plans = useCart((s) => s.planSlots);
  const online = useSyncStatus() === "online";
  const now = useMinuteClock();
  const taken = new Map(meals.map((m) => [mealKey(m.mealDate, m.slot), m.items.length]));
  const drafts = new Map(plans.map((p) => [mealKey(p.date, p.slot), p.items.length]));
  const [pick, setPick] = useState(() => defaultPick(now, today, new Set(taken.keys())));
  const weeks = [planDays(today, 0), planDays(today, 1)];
  const week = weeks[1].includes(pick.date) ? 1 : 0;
  const days = weeks[week];
  const key = mealKey(pick.date, pick.slot);
  const plan = plans.find((p) => p.date === pick.date && p.slot === pick.slot);
  const items = plan?.items ?? [];
  const existing = items.find((item) => item.dishId === dish.id);
  const total = (existing?.qty ?? 0) + qty;
  const past = !days.includes(pick.date) || isMealOver(pick.date, pick.slot, now, today);
  const title = mealTitle(pick.date, pick.slot, today);

  // 快照可能先于回执到达。结果未明时按餐保存完整请求，重试不能在新快照上再加一遍。
  const [pending, setPending] = useState<Partial<Record<string, PlanSave>>>({});
  const retry = pending[key];
  const save = useGuard(async () => {
    if (saving || !online || past) return;
    if (isMealOver(pick.date, pick.slot, Date.now(), useCart.getState().today)) {
      toast("已过饭点，请选择其他餐次");
      return;
    }
    if (!retry && total > 99) {
      toast("合并后超过 99 份，请先减少份数");
      return;
    }

    const request = retry ?? {
      ...pick,
      reqId: newReqId(),
      slotId: plan?.id,
      rev: plan?.rev ?? 0,
      items: existing
        ? items.map((item) => (item.dishId === dish.id ? { ...item, qty: total } : item))
        : [...items, { dishId: dish.id, qty }],
    };
    setPending((prev) => ({ ...prev, [key]: request }));
    setSaving(true);
    try {
      const ack = await savePlanSlot(request);
      if (!ack.ok) {
        if (ack.code) setPending((prev) => ({ ...prev, [key]: undefined }));
        toast(ack.reason ?? "草稿保存失败，请重试");
        return;
      }
      haptic(20);
      toast(`已排入周计划 · ${title}`);
      onSaved();
    } catch {
      toast("草稿保存失败，请重试");
    } finally {
      setSaving(false);
    }
  });

  return (
    <>
      <div className="shrink-0 px-5 pt-3 pb-4">
        <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-line-2" />
        <Drawer.Title className="font-display text-[18px] tracking-wide text-ink">
          排入周计划
        </Drawer.Title>
        <Drawer.Description className="mt-1 text-[12px] text-ink-2">
          只保存草稿，点菜单保持不变。可在备菜页确认下单。
        </Drawer.Description>
      </div>
      <div className="no-scrollbar min-h-0 overflow-y-auto overscroll-contain px-5 pb-4">
        <div role="group" aria-label="选择周" className="mb-3 flex gap-2">
          {["本周", "下周"].map((label, i) => (
            <button
              key={label}
              type="button"
              aria-pressed={week === i}
              disabled={saving}
              onClick={() => {
                if (i === week && days.includes(pick.date)) return;
                haptic(6);
                setPick(pickPlanDay(weeks[i][0], pick.slot, now, today));
              }}
              className={cn(ui.chip, week === i ? ui.chipOn : ui.chipOff)}
            >
              {label}
            </button>
          ))}
        </div>
        <MealPicker
          today={today}
          value={pick}
          onChange={setPick}
          days={days}
          taken={taken}
          drafts={drafts}
          planNow={now}
          disabled={saving}
        />
        <p role="status" className="mt-3 text-[13px] leading-relaxed text-ink-2">
          {dish.name} ×{qty}
          {!past && retry && !saving && " · 保存结果待确认，重试不会重复添加"}
          {!past && !retry && existing && ` · 草稿已有 ${existing.qty} 份，合计 ${total} 份`}
        </p>
      </div>
      <div className="flex shrink-0 gap-3 border-t border-line px-5 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
        <Drawer.Close
          ref={cancel}
          disabled={saving}
          className="h-12 shrink-0 rounded-full border border-line px-5 text-[14px] text-ink-2"
        >
          取消
        </Drawer.Close>
        <button type="button" disabled={!online || saving || past} onClick={save} className={ui.primary}>
          {saving ? "保存中…" : !online ? "离线中" : past ? "已过饭点，请重新选择" : retry ? "重试保存" : `排入${title}`}
        </button>
      </div>
    </>
  );
}
