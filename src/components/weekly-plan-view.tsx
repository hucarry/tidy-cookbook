"use client";

import { useMemo, useRef, useState } from "react";
import { CaretDown, Plus } from "@phosphor-icons/react";
import { toast } from "sonner";
import { Drawer } from "vaul";
import { getDish } from "@/data/dishes";
import { useConfirm } from "@/lib/confirm-store";
import { prepTabIcon } from "@/lib/icons";
import { newReqId } from "@/lib/meal-actions";
import { addDays, isMealOver, mealKey, shortDate, slotName, SLOTS, weekdayOf, type Slot } from "@/lib/meal-time";
import type { confirmPlanSlot, savePlanSlot } from "@/lib/plan-actions";
import type { Meal, PlanSlot } from "@/lib/protocol";
import { buildShoppingList } from "@/lib/shopping";
import { ui } from "@/lib/ui";
import { useBackClose } from "@/lib/use-back-close";
import { useMinuteClock } from "@/lib/use-meals";
import { cn, haptic } from "@/lib/utils";
import { DishPickerSheet, QtyStepper, type DraftItem } from "./dish-picker-sheet";
import { DishThumb } from "./dish-thumb";
import { GroupCard, GroupRow, GroupSection } from "./grouped-list";

type SlotDraft = Omit<Parameters<typeof savePlanSlot>[0], "reqId">;

export type WeeklyPlanViewProps = {
  /** 快照里的餐饮日，按北京时间凌晨 4 点切日。 */
  today: string;
  planSlots: readonly PlanSlot[];
  existingMeals: readonly Meal[];
  /** 新建时 rev 为 0，清空时 items 为空数组。 */
  onSaveSlot: typeof savePlanSlot;
  onConfirmSlot: typeof confirmPlanSlot;
};

const FILTERS = [{ id: "usual", name: "常用" }, ...SLOTS, { id: "all", name: "全部" }] as const;
const Basket = prepTabIcon.shopping;

export function WeeklyPlanView({
  today,
  planSlots,
  existingMeals,
  onSaveSlot,
  onConfirmSlot,
}: WeeklyPlanViewProps) {
  const [week, setWeek] = useState(0);
  const [filter, setFilter] = useState<(typeof FILTERS)[number]["id"]>("usual");
  // 抽屉收起时保留内容做退场动画，每次打开（包括同一餐）重新取快照。
  const [editor, setEditor] = useState<{ seq: number; base: SlotDraft } | null>(null);
  const [placing, setPlacing] = useState<string | null>(null);
  const confirmIds = useRef(new Map<string, string>());
  const now = useMinuteClock();
  const monday = addDays(today, week * 7 - ((weekdayOf(today) + 6) % 7));
  const days = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  const plans = new Map(planSlots.map((p) => [mealKey(p.date, p.slot), p]));
  // 快照按下单时间、id 排序。同餐多单时和服务端一样，只合入最早的一单。
  const ordered = new Map<string, Meal>();
  for (const meal of existingMeals) {
    const key = mealKey(meal.mealDate, meal.slot);
    if (!ordered.has(key)) ordered.set(key, meal);
  }

  const edit = (date: string, slot: Slot, plan?: PlanSlot) => {
    setEditor((last) => ({
      seq: (last?.seq ?? 0) + 1,
      base: { date, slot, slotId: plan?.id, rev: plan?.rev ?? 0, items: plan?.items ?? [] },
    }));
  };

  const place = (plan: PlanSlot, existing?: Meal) => {
    if (placing) return;
    const title = `${shortDate(plan.date, today)} · ${slotName(plan.slot)}`;
    // 确认框打开后即使收到新快照，也只提交当时看到的两个版本。
    const mergeTarget = existing && { id: existing.id, rev: existing.rev };
    const target = { slotId: plan.id, rev: plan.rev, mergeTarget };
    const submit = async () => {
      setPlacing(mealKey(plan.date, plan.slot));
      try {
        const key = JSON.stringify(target);
        const reqId = confirmIds.current.get(key) ?? newReqId();
        confirmIds.current.set(key, reqId);
        const result = await onConfirmSlot({ ...target, reqId });
        if (result.ok || result.code) confirmIds.current.delete(key);
        if (!result.ok) {
          toast(result.reason ?? "下单失败，请重试");
          return;
        }
        haptic(20);
        toast(`${title} · ${mergeTarget ? "已合入已有订单" : "已下单"}`);
      } catch {
        toast("下单失败，请重试");
      } finally {
        setPlacing(null);
      }
    };
    if (!mergeTarget) return void submit();
    useConfirm.getState().confirm({
      title: `${title}\n已有正式订单`,
      desc: "合入后会保留原订单，同一道菜的份数相加。跳过会保留草稿。",
      cancelText: "跳过",
      confirmText: "合入已有订单",
      danger: false,
      onConfirm: () => void submit(),
    });
  };

  return (
    <section aria-label="周计划" className="space-y-4 px-4 pt-3 pb-8">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="group" aria-label="选择周" className="flex rounded-[10px] bg-paper-2 p-0.5">
          {["本周", "下周"].map((label, i) => (
            <button
              key={label}
              type="button"
              aria-pressed={week === i}
              onClick={() => setWeek(i)}
              className={cn(
                "h-8 rounded-lg px-4 text-[13px] transition",
                week === i ? "bg-card font-medium text-ink shadow-2xs" : "text-ink-2",
              )}
            >
              {label}
            </button>
          ))}
        </div>
        <p aria-live="polite" className="text-[12px] text-ink-2 tabular-nums">
          {shortDate(monday, today)} – {shortDate(days[6], today)}
        </p>
      </div>

      <Estimate key={monday} plans={planSlots} start={monday} end={days[6]} />

      <div role="group" aria-label="筛选餐次" className="grid grid-cols-6 gap-1">
        {FILTERS.map(({ id, name }) => (
          <button
            type="button"
            key={id}
            aria-pressed={id === filter}
            onClick={() => setFilter(id)}
            className={cn(ui.chip, "px-0", id === filter ? ui.chipOn : ui.chipOff)}
          >
            {name}
          </button>
        ))}
      </div>

      {days.map((date, day) => {
        const label = shortDate(date, today);
        // 常用餐次以外已有的安排也要露出，避免切回默认视图后找不到草稿。
        const slots = SLOTS.filter(({ id }) => {
          if (filter !== "usual") return filter === "all" || id === filter;
          const key = mealKey(date, id);
          return id === 3 || (day >= 5 && id === 2) || plans.has(key) || ordered.has(key);
        });
        return (
          <GroupSection
            key={date}
            title={
              <time dateTime={date} className={date === today ? "text-accent" : undefined}>
                {label}
                {date === today && " · 今天"}
              </time>
            }
          >
            <GroupCard>
              {slots.map(({ id, name }, i) => {
                const key = mealKey(date, id);
                const plan = plans.get(key);
                const items = plan?.items ?? [];
                const existing = ordered.get(key);
                const past = isMealOver(date, id, now, today);
                const hasDraft = items.length > 0;
                const missing = items.some((item) => !getDish(item.dishId));
                return (
                  <GroupRow key={key} inset={14} last={i === slots.length - 1}>
                    <article
                      aria-label={`${label} · ${name}`}
                      aria-busy={placing === key}
                      className="px-3.5 py-3"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="font-display text-[15px] tracking-wide text-ink">{name}</h3>
                        {existing && <span className="text-[11px] text-brine">已有订单</span>}
                        {past ? (
                          <span className="ml-auto text-[12px] text-ink-3">已过饭点</span>
                        ) : (
                          <>
                            <button
                              type="button"
                              disabled={!!placing}
                              className={cn(ui.chip, ui.chipSoft, "ml-auto px-3")}
                              onClick={() => edit(date, id, plan)}
                            >
                              {!hasDraft && <Plus size={13} weight="bold" />}
                              {hasDraft ? "编辑" : "选菜"}
                            </button>
                            <button
                              type="button"
                              disabled={!hasDraft || !!placing || missing}
                              onClick={() => plan && place(plan, existing)}
                              className={cn(ui.chip, hasDraft ? ui.chipOn : ui.chipOff, "px-3")}
                            >
                              {placing === key ? "下单中…" : "确认下单"}
                            </button>
                          </>
                        )}
                      </div>
                      {items.length > 0 && (
                        <p className="mt-2 text-[13px] leading-relaxed text-ink-2">
                          {hasDraft && <span className="mr-2 text-[11px] text-caramel">草稿</span>}
                          {items
                            .map(({ dishId, qty }) => `${getDish(dishId)?.name ?? "已下架"} ×${qty}`)
                            .join("、")}
                        </p>
                      )}
                      {hasDraft && missing && (
                        <p className="mt-1 text-[12px] text-chili">请先换掉已下架的菜</p>
                      )}
                    </article>
                  </GroupRow>
                );
              })}
            </GroupCard>
          </GroupSection>
        );
      })}

      {editor && (
        <SlotEditor
          key={editor.seq}
          base={editor.base}
          live={plans.get(mealKey(editor.base.date, editor.base.slot))}
          today={today}
          onSave={onSaveSlot}
        />
      )}
    </section>
  );
}

/** 只估算所选整周的草稿，切换餐次筛选不改变采购量。 */
function Estimate({
  plans,
  start,
  end,
}: {
  plans: readonly PlanSlot[];
  start: string;
  end: string;
}) {
  const { groups, meals, missing } = useMemo(() => {
    const drafts = plans.filter(
      (p) => p.date >= start && p.date <= end && p.items.length > 0,
    );
    const items = drafts.flatMap((p) => p.items);
    const rows = items.flatMap(({ dishId, qty }) => {
      const dish = getDish(dishId);
      return dish ? [{ dish, qty }] : [];
    });
    return {
      groups: buildShoppingList(rows),
      meals: drafts.length,
      missing: rows.length < items.length,
    };
  }, [plans, start, end]);

  return (
    <details className="group rounded-card border border-line bg-card">
      <summary className="flex min-h-12 cursor-pointer list-none items-center gap-2 px-3.5 [&::-webkit-details-marker]:hidden">
        <Basket size={17} className="shrink-0 text-accent" />
        <span className="font-display text-[15px] text-ink">预估买菜清单</span>
        <span className="ml-auto text-[12px] text-ink-2 tabular-nums">
          {meals} 餐 · {groups.reduce((n, g) => n + g.items.length, 0)} 项
        </span>
        <CaretDown size={13} className="text-ink-3 transition-transform group-open:rotate-180" />
      </summary>
      <div className="border-t border-line px-3.5 py-3">
        <p className="text-[12px] leading-relaxed text-ink-2">
          {meals
            ? "仅汇总整周草稿。确认下单后，可在备菜清单中勾选。"
            : "选菜并保存草稿后，这里会汇总这一周需要的食材。"}
          {missing && "已下架的菜未计入。"}
        </p>
        {groups.map(({ group, items }) => (
          <section key={group} className="mt-3">
            <h3 className="font-display text-[14px] tracking-wider text-accent">{group}</h3>
            <dl className="divide-y divide-line text-[13px]">
              {items.map(({ name, amount, from }) => (
                <div key={name} className="flex items-center justify-between gap-3 py-2">
                  <dt className="min-w-0">
                    {name}
                    <span className="block truncate text-[11px] text-ink-3">{from.join("、")}</span>
                  </dt>
                  <dd className="max-w-1/2 text-right text-ink-2 tabular-nums">{amount}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </details>
  );
}

/** 打开时冻结版本和菜品。选菜器里的操作只写本地，保存时一次提交整餐。 */
function SlotEditor({
  base,
  live,
  today,
  onSave,
}: {
  base: SlotDraft;
  live?: PlanSlot;
  today: string;
  onSave: WeeklyPlanViewProps["onSaveSlot"];
}) {
  const [open, setOpen] = useState(true);
  const [items, setItems] = useState(base.items);
  const [reqId, setReqId] = useState(newReqId);
  const [picker, setPicker] = useState<"add" | DraftItem | null>(items.length ? null : "add");
  const [saving, setSaving] = useState(false);
  const maxDrag = useRef(0);
  const confirming = useConfirm((s) => !!s.opts);
  const title = `${shortDate(base.date, today)} · ${slotName(base.slot)}`;
  const replace = picker === "add" ? null : picker;
  const stale = live?.id !== base.slotId || (live?.rev ?? 0) !== base.rev;
  const dirty =
    items.length !== base.items.length ||
    items.some((it, i) => it.dishId !== base.items[i].dishId || it.qty !== base.items[i].qty);

  const close = () => {
    if (saving || useConfirm.getState().opts) return;
    if (picker) {
      setPicker(null);
      return;
    }
    if (!dirty) return setOpen(false);
    useConfirm.getState().confirm({
      title: "放弃这餐的修改？",
      desc: "未保存的菜品和份数会丢失。",
      confirmText: "放弃修改",
      cancelText: "继续编辑",
      onConfirm: () => setOpen(false),
    });
  };
  useBackClose(open, close);

  const setQty = (dishId: string, qty: number) => {
    setReqId(newReqId());
    setItems((rows) => {
      if (qty <= 0) return rows.filter((i) => i.dishId !== dishId);
      if (!rows.some((i) => i.dishId === dishId)) return [...rows, { dishId, qty }];
      return rows.map((i) => (i.dishId === dishId ? { ...i, qty } : i));
    });
  };

  // 换菜保留份数；选到这餐已有的菜时合并，避免重复的 dishId。
  const swap = (dishId: string) => {
    if (!replace) return;
    if (dishId !== replace.dishId) {
      const other = items.find((i) => i.dishId === dishId);
      const qty = (other?.qty ?? 0) + replace.qty;
      if (qty > 99) {
        toast("合并后超过 99 份，请先减少份数");
        return;
      }
      setReqId(newReqId());
      setItems(
        items.filter((i) => i.dishId !== dishId)
          .map((i) => (i.dishId === replace.dishId ? { ...other, dishId, qty } : i)),
      );
    }
    setPicker(null);
  };

  const save = async () => {
    if (saving || stale || !dirty) return;
    setSaving(true);
    try {
      const result = await onSave({ ...base, reqId, items });
      if (!result.ok) {
        toast(result.reason ?? "草稿保存失败，请重试");
        return;
      }
      toast(items.length ? "已保存草稿" : "已清空这餐草稿");
      setOpen(false);
    } catch {
      toast("草稿保存失败，请重试");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Drawer.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
      dismissible={!saving && !confirming && !picker && !dirty}
      onDrag={(_, progress) => {
        maxDrag.current = Math.max(maxDrag.current, progress);
      }}
      onRelease={() => {
        if (dirty && maxDrag.current > 0.25) close();
        maxDrag.current = 0;
      }}
      repositionInputs={false}
      scrollLockTimeout={0}
    >
      <Drawer.Portal>
        <Drawer.Overlay
          className="fixed inset-0 z-50 bg-ink/35"
          onClick={picker || dirty ? close : undefined}
        />
        <Drawer.Content
          onEscapeKeyDown={(e) => {
            e.preventDefault();
            close();
          }}
          className={cn(
            "fixed inset-x-0 bottom-0 z-50 mx-auto flex max-h-[92dvh] max-w-[520px] flex-col rounded-t-2xl border-t border-line bg-paper outline-none",
            picker && "h-[92dvh]",
          )}
        >
          <div inert={!!picker} className="flex min-h-0 flex-1 flex-col">
            <div className="shrink-0 px-5 pt-3 pb-4">
              <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-line-2" />
              <Drawer.Title className="font-display text-[18px] tracking-wide text-ink">
                {title}
              </Drawer.Title>
              <Drawer.Description className="mt-1 text-[12px] text-ink-2">
                保存草稿后，可在周计划里确认下单。
              </Drawer.Description>
            </div>
            <div className="no-scrollbar min-h-0 overflow-y-auto overscroll-contain px-4 pb-4">
              {items.length > 0 && (
                <GroupCard>
                  {items.map((item, i) => {
                    const dish = getDish(item.dishId);
                    const name = dish?.name ?? "这道菜已下架";
                    return (
                      <GroupRow key={item.dishId} inset={12} last={i === items.length - 1}>
                        <div className="flex items-center gap-2 p-2.5">
                          {dish && (
                            <DishThumb dish={dish} className="size-10 shrink-0 rounded-lg" sizes="40px" />
                          )}
                          <p className="min-w-0 flex-1 truncate font-display text-[14px]">{name}</p>
                          <button
                            type="button"
                            disabled={saving}
                            aria-label={`替换${name}`}
                            onClick={() => setPicker(item)}
                            className="h-9 shrink-0 px-1 text-[12px] text-accent"
                          >
                            换菜
                          </button>
                          <QtyStepper
                            qty={item.qty}
                            name={name}
                            disabled={saving}
                            onChange={(qty) => setQty(item.dishId, qty)}
                          />
                        </div>
                      </GroupRow>
                    );
                  })}
                </GroupCard>
              )}
              <button
                type="button"
                disabled={saving}
                onClick={() => setPicker("add")}
                className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-card border border-dashed border-line-2 py-3 text-[13px] text-ink-2"
              >
                <Plus size={14} weight="bold" />
                添加菜品
              </button>
            </div>
            <div className="shrink-0 border-t border-line bg-card px-4 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
              {open && stale && !saving && (
                <p role="alert" className="mb-2 text-center text-[12px] text-chili">
                  这餐已被修改，请关闭后重新打开。
                </p>
              )}
              <div className="flex gap-3">
                <button
                  type="button"
                  disabled={saving}
                  onClick={close}
                  className="h-12 shrink-0 rounded-full border border-line px-5 text-[14px] text-ink-2"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={!dirty || saving || stale}
                  onClick={() => void save()}
                  className={cn(ui.primary, !items.length && dirty && "bg-chili")}
                >
                  {saving ? "保存中…" : !items.length && dirty ? "清空草稿" : "保存草稿"}
                </button>
              </div>
            </div>
          </div>
          <DishPickerSheet
            open={!!picker}
            onClose={() => setPicker(null)}
            title={
              replace ? `替换${getDish(replace.dishId)?.name ?? "已下架的菜"} ×${replace.qty}` : title
            }
            items={replace ? [] : items}
            onSetQty={replace ? swap : setQty}
          />
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}
