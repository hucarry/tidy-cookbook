"use client";

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { CaretDown, Plus } from "@phosphor-icons/react";
import { toast } from "sonner";
import { Drawer } from "vaul";
import { getDish } from "@/data/dishes";
import { useConfirm } from "@/lib/confirm-store";
import { prepTabIcon } from "@/lib/icons";
import { newReqId } from "@/lib/meal-actions";
import { addDays, isMealOver, mealKey, planDays, shortDate, slotName, SLOTS, weekdayOf, type Slot } from "@/lib/meal-time";
import type { confirmPlanSlot, savePlanSlot } from "@/lib/plan-actions";
import { buildPlanBatch, runPlanBatch, type PlanBatchMode, type PlanBatchRow } from "@/lib/plan-batch";
import type { Meal, PlanItem, PlanSlot } from "@/lib/protocol";
import { buildShoppingList } from "@/lib/shopping";
import { getSyncStatus, useSyncStatus, wakeUp } from "@/lib/sync";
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
  onConfirmed: (date: string) => void;
};

const FILTERS = [{ id: "usual", name: "常用" }, ...SLOTS, { id: "all", name: "全部" }] as const;
const Basket = prepTabIcon.shopping;

function slotDraft(date: string, slot: Slot, plan?: PlanSlot): SlotDraft {
  return { date, slot, slotId: plan?.id, rev: plan?.rev ?? 0, items: plan?.items ?? [] };
}

const dishName = (id: string) => getDish(id)?.name ?? "已下架";

function itemSummary(items: readonly DraftItem[]) {
  return items.map(({ dishId, qty }) => `${dishName(dishId)} ×${qty}`).join("、");
}

/** 只列有增量的菜，已有订单的其他菜保持不变。 */
function mergeChanges(meal: Meal, items: readonly DraftItem[]) {
  const previous = new Map(meal.items.map((item) => [item.dishId, item.qty]));
  return items.map(({ dishId, qty }) =>
    `${dishName(dishId)} ×${(previous.get(dishId) ?? 0) + qty}（+${qty}）`,
  );
}

function checkOnline() {
  // 浏览器已经断网时，WebSocket 的断开事件可能还没到。
  if (getSyncStatus() !== "online" || (typeof navigator !== "undefined" && navigator.onLine === false)) {
    toast("离线中，请联网后重试");
    return false;
  }
  return true;
}

// 确认框可以跨过断线或饭点，发送前再检查一次。
function canSubmit(date: string, slot: Slot, today: string) {
  if (!checkOnline()) return false;
  if (isMealOver(date, slot, Date.now(), today)) {
    toast("已过饭点，只能查看这餐");
    return false;
  }
  return true;
}

export function WeeklyPlanView({
  today,
  planSlots,
  existingMeals,
  onSaveSlot,
  onConfirmSlot,
  onConfirmed,
}: WeeklyPlanViewProps) {
  const [week, setWeek] = useState(0);
  const [filter, setFilter] = useState<(typeof FILTERS)[number]["id"]>("usual");
  // 抽屉收起时保留内容做退场动画，每次打开（包括同一餐）重新取快照。
  const [editor, setEditor] = useState<{ seq: number; base: SlotDraft } | null>(null);
  const [batch, setBatch] = useState<{ seq: number; mode: PlanBatchMode; rows: PlanBatchRow[] } | null>(null);
  const [placing, setPlacing] = useState<string | null>(null);
  const confirmIds = useRef(new Map<string, string>());
  const now = useMinuteClock();
  const online = useSyncStatus() === "online";
  const monday = addDays(today, week * 7 - ((weekdayOf(today) + 6) % 7));
  const days = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  const plans = new Map(planSlots.map((p) => [mealKey(p.date, p.slot), p]));
  // 快照按下单时间、id 排序。同餐多单时和服务端一样，只合入最早的一单。
  const ordered = new Map<string, Meal[]>();
  for (const meal of existingMeals) {
    const key = mealKey(meal.mealDate, meal.slot);
    const orders = ordered.get(key);
    if (orders) orders.push(meal);
    else ordered.set(key, [meal]);
  }

  const edit = (date: string, slot: Slot, plan?: PlanSlot) => {
    setEditor((last) => ({
      seq: (last?.seq ?? 0) + 1,
      base: slotDraft(date, slot, plan),
    }));
  };

  const openBatch = (mode: PlanBatchMode, at: number) => {
    if (placing) return;
    const rows = buildPlanBatch({
      mode, monday, today, planSlots, existingMeals, now: at, newReqId,
      hasDish: (id) => !!getDish(id),
    });
    setBatch((last) => ({ seq: (last?.seq ?? 0) + 1, mode, rows }));
  };

  const place = (plan: PlanSlot, orders: Meal[]) => {
    if (placing || !online) return;
    const existing = orders[0];
    const title = `${shortDate(plan.date, today)} · ${slotName(plan.slot)}`;
    // 确认框打开后即使收到新快照，也只提交当时看到的两个版本。
    const mergeTarget = existing && { id: existing.id, rev: existing.rev };
    const target = { slotId: plan.id, rev: plan.rev, mergeTarget };
    const submit = async () => {
      if (!canSubmit(plan.date, plan.slot, today)) return;
      setPlacing(mealKey(plan.date, plan.slot));
      try {
        const key = JSON.stringify(target);
        const reqId = confirmIds.current.get(key) ?? newReqId();
        confirmIds.current.set(key, reqId);
        const result = await onConfirmSlot({ ...target, reqId });
        if (result.ok || result.code) confirmIds.current.delete(key);
        if (!result.ok) {
          if (result.code === "conflict" || result.code === "occupied" || result.code === "not_found") {
            wakeUp();
          }
          toast(result.reason ?? "下单失败，请重试");
          return;
        }
      } catch {
        toast("下单失败，请重试");
        return;
      } finally {
        setPlacing(null);
      }
      haptic(20);
      toast(`${title} · ${mergeTarget ? "已合入已有订单" : "已下单"}`);
      onConfirmed(plan.date);
    };
    if (!mergeTarget) return void submit();
    const changes = mergeChanges(existing, plan.items);
    const portions = plan.items.reduce((sum, item) => sum + item.qty, 0);
    const preview = changes.slice(0, 2).join("、") + (changes.length > 2 ? `等 ${changes.length} 道菜` : "");
    useConfirm.getState().confirm({
      title: `${title}\n${orders.length > 1 ? "合入最早的订单？" : "已有正式订单"}`,
      desc: `本次增加 ${portions} 份。合入后，${preview}。跳过会保留草稿。`,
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

      {!online && (
        <p role="status" className="text-[12px] text-caramel">
          离线中，仍可选菜，联网后才能保存草稿或确认下单。
        </p>
      )}
      <Estimate key={monday} plans={planSlots} start={monday} end={days[6]} now={now} today={today} />

      <div role="group" aria-label="整周操作" className="flex gap-2">
        {week === 0 && (
          <button
            type="button"
            disabled={!!placing}
            onClick={() => openBatch("copy", Date.now())}
            className={cn(ui.chip, ui.chipOff, "flex-1 px-2")}
          >
            复制本周到下周
          </button>
        )}
        <button
          type="button"
          disabled={!!placing}
          onClick={() => openBatch("confirm", Date.now())}
          className={cn(ui.chip, ui.chipSoft, "flex-1 px-2")}
        >
          整周预览确认
        </button>
      </div>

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
                const orders = ordered.get(key) ?? [];
                const existing = orders[0];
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
                              disabled={!online || !hasDraft || !!placing || missing}
                              onClick={() => plan && place(plan, orders)}
                              className={cn(ui.chip, hasDraft ? ui.chipOn : ui.chipOff, "px-3")}
                            >
                              {placing === key ? "下单中…" : "确认下单"}
                            </button>
                          </>
                        )}
                      </div>
                      {orders.map((meal, index) => (
                        <p key={meal.id} className="mt-2 text-[13px] leading-relaxed text-ink-2">
                          <span className="mr-2 text-[11px] text-brine">
                            正式单{orders.length > 1 && ` ${index + 1}`}
                          </span>
                          {itemSummary(meal.items)}
                        </p>
                      ))}
                      {hasDraft && (
                        <p className="mt-2 text-[13px] leading-relaxed text-ink-2">
                          <span className="mr-2 text-[11px] text-caramel">草稿</span>
                          {itemSummary(items)}
                        </p>
                      )}
                      {!past && existing && hasDraft && !missing && (
                        <p className="mt-1 text-[12px] leading-relaxed text-accent tabular-nums">
                          <span className="mr-2">{orders.length > 1 ? "合入第 1 单后" : "合入后"}</span>
                          {mergeChanges(existing, items).join("、")}
                        </p>
                      )}
                      {!past && missing && (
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

      {batch && (
        <BatchSheet
          key={batch.seq}
          mode={batch.mode}
          initial={batch.rows}
          today={today}
          planSlots={planSlots}
          existingMeals={existingMeals}
          online={online}
          onSaveSlot={onSaveSlot}
          onConfirmSlot={onConfirmSlot}
          onShowNextWeek={() => {
            setWeek(1);
            setFilter("usual");
          }}
        />
      )}
      {editor && (
        <SlotEditor
          key={editor.seq}
          base={editor.base}
          live={plans.get(mealKey(editor.base.date, editor.base.slot))}
          today={today}
          past={isMealOver(editor.base.date, editor.base.slot, now, today)}
          online={online}
          onSave={onSaveSlot}
        />
      )}
    </section>
  );
}

type BatchSnapshot = Pick<WeeklyPlanViewProps, "today" | "planSlots" | "existingMeals">;

function BatchSheet({
  mode, initial, today, planSlots, existingMeals, online, onSaveSlot, onConfirmSlot, onShowNextWeek,
}: Omit<WeeklyPlanViewProps, "onConfirmed"> & {
  mode: PlanBatchMode;
  initial: PlanBatchRow[];
  online: boolean;
  onShowNextWeek: () => void;
}) {
  const [open, setOpen] = useState(true);
  const [rows, setRows] = useState(initial);
  const locked = useRef(false);
  const live = useRef<BatchSnapshot | null>(null);
  // 队列等待回执时其他设备仍可写入。只用最新快照拦截冲突，不替换已预览的请求。
  useLayoutEffect(() => {
    live.current = { today, planSlots, existingMeals };
    return () => { live.current = null; };
  }, [today, planSlots, existingMeals]);

  const close = () => {
    if (!locked.current) setOpen(false);
  };
  useBackClose(open, close);

  const run = async (retryIndex?: number) => {
    if (!open || !online || locked.current) return;
    locked.current = true;
    try {
      await runPlanBatch(rows, {
        current: () => live.current && checkOnline() ? { ...live.current, now: Date.now() } : null,
        onSaveSlot,
        onConfirmSlot,
        onStale: wakeUp,
        onChange: (index, next) => {
          setRows((prev) => prev.map((row, i) => i === index ? next : row));
        },
      }, retryIndex);
    } finally {
      locked.current = false;
    }
  };

  const copy = mode === "copy";
  const busy = rows.some((row) => row.status === "sending");
  const count = (status: PlanBatchRow["status"]) => rows.filter((row) => row.status === status).length;
  const ready = count("ready");
  const success = count("success");
  const failed = count("failed");
  const skipped = count("skipped");
  const done = copy ? "已复制" : "已下单";
  const showNext = copy && success > 0 && !busy && !ready && !failed
    && rows[0].date >= planDays(today, 1)[0];

  return (
    <Drawer.Root open={open} onOpenChange={(next) => { if (!next) close(); }} dismissible={!busy}>
      <Drawer.Portal>
        <Drawer.Overlay className="fixed inset-0 z-50 bg-ink/35" />
        <Drawer.Content className="fixed inset-x-0 bottom-0 z-50 mx-auto flex max-h-[92dvh] max-w-[520px] flex-col rounded-t-2xl border-t border-line bg-paper outline-none">
          <div className="shrink-0 px-5 pt-3 pb-4">
            <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-line-2" />
            <Drawer.Title className="font-display text-[18px] tracking-wide text-ink">
              {copy ? "复制本周到下周" : "整周预览确认"}
            </Drawer.Title>
            <Drawer.Description className="mt-1 text-[12px] leading-relaxed text-ink-2">
              {copy
                ? "按下周日期列出，只填没有草稿和订单的餐次。本周草稿保留。"
                : "包含所选周的全部草稿。已有订单的餐次会跳过，可回到单餐核对后合入。"}
              逐餐提交，失败不影响其他餐，已成功的餐不会撤销。
            </Drawer.Description>
          </div>
          <div className="no-scrollbar min-h-0 overflow-y-auto overscroll-contain px-4 pb-4">
            {rows.length ? (
              <GroupCard>
                {rows.map((row, index) => {
                  const label = `${shortDate(row.date, today)} · ${slotName(row.slot)}`;
                  return (
                    <GroupRow key={mealKey(row.date, row.slot)} inset={14} last={index === rows.length - 1}>
                      <div className="px-3.5 py-3" aria-busy={row.status === "sending"}>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <h3 className="font-display text-[14px] text-ink">{label}</h3>
                          {row.status === "failed" ? (
                            <button
                              type="button"
                              aria-label={`重试这餐 · ${label}`}
                              disabled={busy || !online}
                              className={cn(ui.chip, ui.chipSoft)}
                              onClick={() => void run(index)}
                            >
                              重试这餐
                            </button>
                          ) : (
                            <span className={cn("text-[12px]", row.status === "skipped" ? "text-ink-3" : "text-accent")}>
                              {row.status === "skipped" ? `跳过 · ${row.reason}`
                                : row.status === "success" ? done
                                : row.status === "sending" ? "提交中…"
                                : copy ? "待复制" : "待下单"}
                            </span>
                          )}
                        </div>
                        <p className="mt-1 text-[13px] leading-relaxed text-ink-2">{itemSummary(row.items)}</p>
                        {row.status === "failed" && <p className="mt-1 text-[12px] text-chili">{row.reason}</p>}
                      </div>
                    </GroupRow>
                  );
                })}
              </GroupCard>
            ) : (
              <p className="py-6 text-center text-[14px] text-ink-2">这一周还没有草稿</p>
            )}
          </div>
          <div className="shrink-0 border-t border-line bg-card px-4 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
            {rows.length > 0 && (
              <p role="status" className="mb-2 text-center text-[12px] text-ink-2 tabular-nums">
                {ready && !busy && !success && !failed
                  ? `${copy ? "待复制" : "待下单"} ${ready} 餐`
                  : `${done} ${success} 餐`}
                {` · 跳过 ${skipped} 餐`}
                {failed > 0 && ` · 待重试 ${failed} 餐`}
                {busy && " · 提交中…"}
                {!online && (ready > 0 || failed > 0) && " · 联网后可继续"}
              </p>
            )}
            <div className="flex gap-3">
              <button
                type="button"
                disabled={busy}
                onClick={close}
                className="h-12 grow rounded-full border border-line px-5 text-[14px] whitespace-nowrap text-ink-2 disabled:opacity-50"
              >
                {ready || busy ? "取消" : "完成"}
              </button>
              {(ready > 0 || busy) && (
                <button
                  type="button"
                  disabled={busy || !online}
                  className={ui.primary}
                  onClick={() => void run()}
                >
                  {busy ? "提交中…" : `${copy ? "确认复制" : "确认下单"} ${ready} 餐`}
                </button>
              )}
              {showNext && (
                <button type="button" className={ui.primary} onClick={() => { close(); onShowNextWeek(); }}>
                  查看下周
                </button>
              )}
            </div>
          </div>
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}

/** 默认只估算所选周未过饭点的草稿，切换餐次筛选不改变采购量。 */
function Estimate({
  plans,
  start,
  end,
  now,
  today,
}: {
  plans: readonly PlanSlot[];
  start: string;
  end: string;
  now: number;
  today: string;
}) {
  const [includePast, setIncludePast] = useState(false);
  const { groups, meals, pastCount, missing } = useMemo(() => {
    const week = plans.filter(
      (p) => p.date >= start && p.date <= end && p.items.length > 0,
    );
    const upcoming = week.filter((p) => !isMealOver(p.date, p.slot, now, today));
    const drafts = includePast ? week : upcoming;
    const items = drafts.flatMap((p) => p.items);
    const rows = items.flatMap(({ dishId, qty }) => {
      const dish = getDish(dishId);
      return dish ? [{ dish, qty }] : [];
    });
    return {
      groups: buildShoppingList(rows),
      meals: drafts.length,
      pastCount: week.length - upcoming.length,
      missing: rows.length < items.length,
    };
  }, [plans, start, end, now, today, includePast]);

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
          {meals || pastCount
            ? "只汇总所选周的草稿。正式订单请到备菜查看。"
            : "选菜并保存草稿后，这里会汇总这一周需要的食材。"}
          {missing && "已下架的菜未计入。"}
        </p>
        {pastCount > 0 && (
          <label className="mt-1 flex min-h-8 items-center gap-2 text-[12px] text-ink-2">
            <input
              type="checkbox"
              checked={includePast}
              onChange={(e) => setIncludePast(e.target.checked)}
              className="size-4 accent-accent"
            />
            计入已过饭点的 {pastCount} 餐（只读）
          </label>
        )}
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

/** 用打开时的份数识别本地增删和改量，不把未动过的菜覆盖到新版上。 */
function draftChanges(base: PlanItem[], items: PlanItem[]) {
  const before = new Map(base.map((item) => [item.dishId, item.qty]));
  const after = new Map(items.map((item) => [item.dishId, item]));
  const ids = new Set([...before.keys(), ...after.keys()]);
  return [...ids]
    .map((dishId) => ({ dishId, from: before.get(dishId) ?? 0, item: after.get(dishId) }))
    .filter(({ from, item }) => from !== (item?.qty ?? 0));
}

/** 打开时冻结版本和菜品。选菜器里的操作只写本地，保存时一次提交整餐。 */
function SlotEditor({
  base: initial,
  live,
  today,
  past,
  online,
  onSave,
}: {
  base: SlotDraft;
  live?: PlanSlot;
  today: string;
  past: boolean;
  online: boolean;
  onSave: WeeklyPlanViewProps["onSaveSlot"];
}) {
  const [open, setOpen] = useState(true);
  const [base, setBase] = useState(initial);
  const [items, setItems] = useState(base.items);
  const [reqId, setReqId] = useState(newReqId);
  const [picker, setPicker] = useState<"add" | DraftItem | null>(items.length ? null : "add");
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const maxDrag = useRef(0);
  const confirming = useConfirm((s) => !!s.opts);
  const title = `${shortDate(base.date, today)} · ${slotName(base.slot)}`;
  const replace = picker === "add" ? null : picker;
  const stale = live?.id !== base.slotId || (live?.rev ?? 0) !== base.rev;
  const changes = draftChanges(base.items, items);
  const dirty = changes.length > 0;
  const needsReview = stale || conflict;
  const readOnly = saving || past;

  // 先在本地合并，用户核对后再保存。新版中同一道菜的备注和选项仍沿用新版。
  const rebase = () => {
    if (!stale || readOnly) return;
    const latest = slotDraft(base.date, base.slot, live);
    const merged = new Map(latest.items.map((item) => [item.dishId, item]));
    for (const { dishId, item } of changes) {
      if (!item) merged.delete(dishId);
      else merged.set(dishId, { ...(merged.get(dishId) ?? item), qty: item.qty });
    }
    setBase(latest);
    setItems([...merged.values()]);
    setConflict(false);
    setReqId(newReqId());
  };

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
    if (readOnly) return;
    setReqId(newReqId());
    setItems((rows) => {
      if (qty <= 0) return rows.filter((i) => i.dishId !== dishId);
      if (!rows.some((i) => i.dishId === dishId)) return [...rows, { dishId, qty }];
      return rows.map((i) => (i.dishId === dishId ? { ...i, qty } : i));
    });
  };

  // 换菜保留份数；选到这餐已有的菜时合并，避免重复的 dishId。
  const swap = (dishId: string) => {
    if (readOnly || !replace) return;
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
    if (readOnly || !online || needsReview || !dirty || !canSubmit(base.date, base.slot, today)) return;
    setSaving(true);
    try {
      const result = await onSave({ ...base, reqId, items });
      if (!result.ok) {
        // 冲突回执可能先于快照到达，禁止拿旧版本再次提交。
        if (result.code === "conflict" || result.code === "not_found") {
          setConflict(true);
          wakeUp();
          return;
        }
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
              {open && needsReview && !readOnly && (
                <div role="alert" className="mb-3 space-y-1 rounded-card bg-caramel-soft px-3 py-2.5 text-[12px] leading-relaxed text-ink-2">
                  <p className="font-medium text-caramel">
                    {stale ? "这餐的草稿有变化" : "正在获取最新草稿…"}
                  </p>
                  {stale && <p>最新草稿　{live ? itemSummary(live.items) : "已清空或已下单"}</p>}
                  {dirty && (
                    <p>
                      我的改动　{changes.map(({ dishId, from, item }) =>
                        `${dishName(dishId)} ${from} → ${item?.qty ?? 0} 份`,
                      ).join("、")}
                    </p>
                  )}
                  {stale && dirty && (
                    <p>改过的菜按你的份数，其他菜以最新草稿为准。请核对后再保存。</p>
                  )}
                  <button
                    type="button"
                    disabled={!stale && !online}
                    onClick={stale ? rebase : wakeUp}
                    className={cn(ui.chip, ui.chipOff, "mt-1 text-accent")}
                  >
                    {stale ? (dirty ? "保留我的改动" : "载入最新草稿") : "重新获取"}
                  </button>
                </div>
              )}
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
                            disabled={readOnly}
                            aria-label={`替换${name}`}
                            onClick={() => setPicker(item)}
                            className="h-9 shrink-0 px-1 text-[12px] text-accent"
                          >
                            换菜
                          </button>
                          <QtyStepper
                            qty={item.qty}
                            name={name}
                            disabled={readOnly}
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
                disabled={readOnly}
                onClick={() => setPicker("add")}
                className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-card border border-dashed border-line-2 py-3 text-[13px] text-ink-2"
              >
                <Plus size={14} weight="bold" />
                添加菜品
              </button>
            </div>
            <div className="shrink-0 border-t border-line bg-card px-4 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
              {open && !saving && (past || !online || needsReview) && (
                <p role="status" className="mb-2 text-center text-[12px] text-chili">
                  {past ? "已过饭点，只能查看这餐" : !online ? "离线中，联网后才能保存" : "请先核对上方的草稿变化"}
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
                  disabled={!dirty || readOnly || needsReview || !online}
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
