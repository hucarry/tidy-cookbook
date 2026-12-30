"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { AnimatePresence, motion } from "motion/react";
import { ArrowCounterClockwise, CaretUp, SpinnerGap } from "@phosphor-icons/react";
import { toast } from "sonner";
import { Drawer } from "vaul";
import { getDish } from "@/data/dishes";
import { canDelete, useAuth } from "@/lib/auth-store";
import { useConfirm } from "@/lib/confirm-store";
import { deleteMeal } from "@/lib/meal-actions";
import { metaIcon } from "@/lib/icons";
import { mealTitle, shortDate, slotName } from "@/lib/meal-time";
import {
  getSinceDate,
  RANGE_OPTIONS,
  useHistory,
  type HistoryRange,
  type Meal,
  type RangeData,
} from "@/lib/history-store";
import { useCart } from "@/lib/store";
import { fetchReviews } from "@/lib/review-actions";
import { useMealsSplit } from "@/lib/use-meals";
import { useTabs } from "@/lib/tab-store";
import { ui } from "@/lib/ui";
import { useBackClose } from "@/lib/use-back-close";
import { cn, haptic } from "@/lib/utils";
import { useGuard } from "@/lib/use-guard";
import { AccountSheet } from "./account-sheet";
import { Avatar } from "./avatar";
import { CookingHeatmap } from "./cooking-heatmap";
import { CookingLogGallery } from "./cooking-log-gallery";
import { CookingLogSheet } from "./cooking-log-sheet";
import { HeatmapDetail } from "./heatmap-detail-view";
import { MealTicket } from "./meal-ticket";

export function HistoryView() {
  const me = useAuth((s) => s.me);
  const doLogout = useAuth((s) => s.logout);
  const [accountOpen, setAccountOpen] = useState(false);
  const [logs, setLogs] = useState<{ meal?: Meal } | null>(null);
  const range = useHistory((s) => s.range);
  const cache = useHistory((s) => s.cache);
  const day = useHistory((s) => s.day);
  const setRange = useHistory((s) => s.setRange);
  const ensureRange = useHistory((s) => s.ensureRange);
  const confirm = useConfirm((s) => s.confirm);
  const { finishedToday } = useMealsSplit();

  const containerRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);

  // 当前激活的 tab 索引
  const activeIndex = RANGE_OPTIONS.findIndex((o) => o.key === range);

  // 跟踪跟手水平拖动的实时像素位移
  const [dragOffset, setDragOffset] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [, startTransition] = useTransition();

  const touchStateRef = useRef<{
    startX: number;
    startY: number;
    startTime: number;
    width: number;
    isHoriz: boolean | null;
    currentOffset: number;
  } | null>(null);

  // 首屏加载激活项
  useEffect(() => {
    void ensureRange(range);
  }, [range, ensureRange]);

  // 今天已吃完的几餐来自实时快照，快照不带点评，单独补拉
  const finishedIds = finishedToday.map((m) => m.id).join(",");
  useEffect(() => {
    if (finishedIds) void fetchReviews(finishedIds.split(","));
  }, [finishedIds]);

  // 下厨日历（全屏子页面）。首次打开前不挂 Portal，避免服务端预渲染时访问 document
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailMounted, setDetailMounted] = useState(false);
  const openDetail = () => {
    setDetailMounted(true);
    setDetailOpen(true);
  };

  // 回到顶部：只看当前这一页的滚动位置
  const [scrolled, setScrolled] = useState<Partial<Record<HistoryRange, boolean>>>({});
  const onPaneScroll = (key: HistoryRange, top: number) => {
    const far = top > 480;
    if (!!scrolled[key] !== far) setScrolled((p) => ({ ...p, [key]: far }));
  };
  const paneOf = (key: HistoryRange) =>
    containerRef.current?.querySelector<HTMLElement>(`[data-pane="${key}"]`) ?? null;
  const scrollToTop = () => {
    haptic(6);
    paneOf(range)?.scrollTo({ top: 0, behavior: "smooth" });
  };

  // 已完整加载的日期直接定位；未加载或跨分页的日期只查当天。
  const jumpToDate = async (date: string) => {
    const today = useCart.getState().today;
    const { range: cur, cache, selectDay } = useHistory.getState();
    const since = getSinceDate(cur);
    const target = since && date < since ? "all" : cur;
    if (target !== cur) setRange(target);

    const bucket = cache[target];
    const cached =
      bucket.initialized && !bucket.loading && !bucket.error &&
      bucket.meals.some((m) => m.mealDate === date) &&
      (!bucket.hasMore || bucket.meals.at(-1)?.mealDate !== date);
    const lookup = date < today && !cached ? date : null;
    await selectDay(lookup);
    if (date >= today && !finishedToday.some((m) => m.mealDate === date)) {
      toast("这天的订单还没吃，在备菜里");
      return;
    }

    // 等新卡片渲染出来。快速连点、退出单日查看或切换范围后不再滚动旧目标。
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const state = useHistory.getState();
    if (state.range !== target || (state.day?.date ?? null) !== lookup || state.day?.loading || state.day?.error) return;
    const pane = paneOf(target);
    const el = pane?.querySelector<HTMLElement>(`[data-meal-date="${date}"]`);
    if (!pane || !el) return;
    const anchor = pane.querySelector("[data-day-heading]") ?? el;
    const top = anchor.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop - 12;
    pane.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
    el.classList.add("ring-2", "ring-accent/60");
    setTimeout(() => el.classList.remove("ring-2", "ring-accent/60"), 1600);
  };

  // 点击胶囊切换
  const handleSelectTab = (newRange: HistoryRange) => {
    if (newRange === range && !day) return;
    haptic(6);
    setRange(newRange);
  };

  // ── 跟手拖动核心事件处理 ──────────────────────────────────────────
  const onTouchStart = (e: React.TouchEvent) => {
    const t = e.touches[0];
    const width = containerRef.current?.offsetWidth || window.innerWidth;
    touchStateRef.current = {
      startX: t.clientX,
      startY: t.clientY,
      startTime: performance.now(),
      width,
      isHoriz: null,
      currentOffset: 0,
    };
  };

  const onTouchMove = (e: React.TouchEvent) => {
    const state = touchStateRef.current;
    if (!state) return;

    const t = e.touches[0];
    const dx = t.clientX - state.startX;
    const dy = t.clientY - state.startY;

    // 1. 初步裁决滑动方向（主方向锁定）
    if (state.isHoriz === null) {
      if (Math.abs(dx) > 8 || Math.abs(dy) > 8) {
        if (Math.abs(dy) >= Math.abs(dx) * 1.15) {
          state.isHoriz = false; // 正常垂直上下翻看小票
          return;
        } else {
          state.isHoriz = true; // 水平跟手翻页
          setIsDragging(true);
        }
      } else {
        return;
      }
    }

    if (!state.isHoriz) return;

    // 2. 边缘阻尼弹性计算（非循环端位移施加阻尼，首尾相通）
    const effectiveDx = dx;

    // 3. 即刻预取：当手指发生有效横拖的第一瞬间，立即拉取目标相邻页数据
    if (dx < -15) {
      const nextKey = RANGE_OPTIONS[(activeIndex + 1) % RANGE_OPTIONS.length].key;
      void ensureRange(nextKey);
    } else if (dx > 15) {
      const prevKey = RANGE_OPTIONS[(activeIndex - 1 + RANGE_OPTIONS.length) % RANGE_OPTIONS.length].key;
      void ensureRange(prevKey);
    }

    state.currentOffset = effectiveDx;
    startTransition(() => {
      setDragOffset(effectiveDx);
    });
  };

  const onTouchEnd = () => {
    const state = touchStateRef.current;
    if (!state) return;

    if (state.isHoriz) {
      const dt = performance.now() - state.startTime;
      const dx = state.currentOffset;
      const vx = dx / Math.max(1, dt); // 瞬时滑动速度
      const width = state.width;

      let targetIndex = activeIndex;

      // 判定切换成立：滑动距离超过视口 20%，或甩动手势速度足够快（支持首尾循环穿梭）
      if (dx < -width * 0.2 || (vx < -0.32 && dx < -20)) {
        targetIndex = (activeIndex + 1) % RANGE_OPTIONS.length;
      } else if (dx > width * 0.2 || (vx > 0.32 && dx > 20)) {
        targetIndex = (activeIndex - 1 + RANGE_OPTIONS.length) % RANGE_OPTIONS.length;
      }

      if (targetIndex !== activeIndex) {
        haptic(8);
        setRange(RANGE_OPTIONS[targetIndex].key);
      }
    }

    setIsDragging(false);
    setDragOffset(0);
    touchStateRef.current = null;
  };

  const onTouchCancel = () => {
    setIsDragging(false);
    setDragOffset(0);
    touchStateRef.current = null;
  };

  const currentBucket = day ?? cache[range];
  const count = currentBucket.meals.length + (day ? 0 : finishedToday.length);

  return (
    <div
      id="history-view"
      className="relative flex h-[calc(100dvh-3.5rem-env(safe-area-inset-bottom))] flex-col overflow-hidden bg-paper select-none"
    >
      {/* ── 固定顶部栏：标题、餐数统计、退出登录、时间跨度筛选 ─────────────── */}
      <header className="z-20 shrink-0 border-b border-line bg-paper/90 px-4 pt-4 pb-3 backdrop-blur-lg">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-3">
              <h1 className="font-display text-[22px] tracking-wider text-ink">订单</h1>
              <HistoryLogsButton onClick={() => setLogs({})} />
            </div>
            <div className="mt-1 min-h-[18px]">
              {currentBucket.loading && currentBucket.meals.length === 0 ? (
                <div className="flex items-center gap-1.5 text-[11px] text-ink-3">
                  <span className="size-1.5 rounded-full bg-accent animate-pulse" />
                  <span>正在加载…</span>
                </div>
              ) : day ? (
                <p className="text-[11px] text-ink-3">
                  {day.date}{!day.error && ` · ${count} 餐`}
                </p>
              ) : count > 0 ? (
                <p className="text-[11px] text-ink-3">
                  {range === "all" ? (
                    <>
                      共 <span className="tabular-nums font-medium text-ink-2">{count}</span> 餐
                    </>
                  ) : (
                    <>
                      {RANGE_OPTIONS.find((o) => o.key === range)?.label} ·{" "}
                      <span className="tabular-nums font-medium text-ink-2">{count}</span> 餐
                    </>
                  )}
                  {currentBucket.hasMore && !currentBucket.moreError && <span className="ml-1 text-ink-3">（下滑加载更多）</span>}
                </p>
              ) : (
                <p className="text-[11px] text-ink-3">暂无记录</p>
              )}
            </div>
          </div>

          {me && (
            <>
              <button
                type="button"
                aria-label={`${me.displayName}，点此修改密码或退出登录`}
                onClick={() => {
                  haptic(6);
                  setAccountOpen(true);
                }}
                className="flex max-w-[38%] shrink-0 items-center gap-2 rounded-full border border-line bg-card py-1 pr-3 pl-1 transition active:scale-95"
              >
                <Avatar name={me.displayName} className="size-[26px] text-[12px]" />
                <span className="min-w-0 text-left leading-tight">
                  <span className="block truncate text-[12px] text-ink">{me.displayName}</span>
                  <span className="block text-[9.5px] text-ink-3">
                    {me.role === "owner" ? "厨神" : "客人"}
                  </span>
                </span>
              </button>
              <AccountSheet
                open={accountOpen}
                me={me}
                onOpenChange={setAccountOpen}
                onLogout={() =>
                  confirm({
                    title: `退出 ${me.displayName}？`,
                    confirmText: "退出",
                    onConfirm: () => void doLogout(),
                  })
                }
              />
            </>
          )}
        </div>

        {/* 顶部时间跨度胶囊 */}
        <div className="no-scrollbar -mx-4 mt-3 flex gap-2 overflow-x-auto px-4">
          {RANGE_OPTIONS.map((opt) => {
            const active = range === opt.key;
            return (
              <button
                key={opt.key}
                type="button"
                onClick={() => handleSelectTab(opt.key)}
                className={cn(
                  ui.chip,
                  active ? ui.chipOn : ui.chipOff,
                )}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </header>

      {/* ── 跟手 ViewPager 轨道：支持拖拽到一半实时露出一半相邻页面 ──────────────── */}
      <div
        ref={containerRef}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchCancel}
        className="relative flex-1 w-full overflow-hidden touch-pan-y"
      >
        <div
          ref={trackRef}
          style={{
            transform: `translate3d(calc(${-activeIndex * (100 / RANGE_OPTIONS.length)}% + ${dragOffset}px), 0, 0)`,
            transition: isDragging ? "none" : "transform 320ms cubic-bezier(0.16, 1, 0.3, 1)",
            width: `${RANGE_OPTIONS.length * 100}%`,
          }}
          className="flex h-full will-change-transform"
        >
          {RANGE_OPTIONS.map((opt) => (
            <div key={opt.key} className="h-full w-full flex-1 overflow-hidden">
              <HistoryTabPane
                rangeKey={opt.key}
                data={opt.key === range ? currentBucket : cache[opt.key]}
                selectedDate={opt.key === range ? day?.date : undefined}
                canDeleteRecord={canDelete(me)}
                onSelectDate={jumpToDate}
                onOpenDetail={openDetail}
                onOpenLogs={(meal) => setLogs({ meal })}
                onScrollTop={onPaneScroll}
              />
            </div>
          ))}
        </div>
      </div>

      {/* 回到顶部：放在横滑轨道外面（轨道有 transform，里面的 fixed 会跟着轨道跑出屏幕） */}
      <AnimatePresence>
        {scrolled[range] && (
          <motion.button
            type="button"
            aria-label="回到顶部"
            onClick={scrollToTop}
            initial={{ opacity: 0, scale: 0.8 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.8 }}
            transition={{ duration: 0.16 }}
            className="absolute right-4 bottom-4 z-20 grid size-10 place-items-center rounded-full border border-line bg-card/95 text-ink-2 shadow-sm backdrop-blur"
          >
            <CaretUp size={17} weight="bold" />
          </motion.button>
        )}
      </AnimatePresence>

      {/* 各时间段和小票共用一个相册，按需加载，抽屉手势不传给横滑轨道。 */}
      {logs && <HistoryLogs meal={logs.meal} onClose={() => setLogs(null)} />}

      {detailMounted &&
        createPortal(
          <AnimatePresence>
            {detailOpen && (
              <HeatmapDetail
                onClose={() => setDetailOpen(false)}
                onJump={(d) => {
                  setDetailOpen(false);
                  void jumpToDate(d);
                }}
              />
            )}
          </AnimatePresence>,
          document.body,
        )}
    </div>
  );
}

function HistoryLogsButton({ meal, onClick }: { meal?: Meal; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      aria-label={meal ? `查看${shortDate(meal.mealDate)}${slotName(meal.slot)}的相册` : "做菜记录"}
      className={cn(ui.chip, ui.chipOff, meal && "px-2.5 max-[379px]:size-8 max-[379px]:p-0")}
      onClick={onClick}
    >
      <metaIcon.album size={16} />
      {meal ? <span className="max-[379px]:hidden">相册</span> : "做菜记录"}
    </button>
  );
}

function HistoryLogs({ meal, onClose }: { meal?: Meal; onClose: () => void }) {
  const today = useCart((s) => s.today);
  const [editing, setEditing] = useState(false);
  useBackClose(true, onClose);
  return (
    <>
      <Drawer.Root open onOpenChange={(open) => { if (!open) onClose(); }} repositionInputs={false}>
        <Drawer.Portal>
          <Drawer.Overlay className="fixed inset-0 z-50 bg-ink/35" />
          <Drawer.Content
            onOpenAutoFocus={(e) => e.preventDefault()}
            className="fixed inset-x-0 bottom-0 z-50 mx-auto flex max-h-[90dvh] max-w-[520px] flex-col rounded-t-2xl border-t border-line bg-paper outline-none"
          >
            <div className="shrink-0 px-5 pt-3 pb-4">
              <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-line-2" />
              <Drawer.Title className="font-display text-[21px] tracking-wider text-ink">
                {meal ? "本餐相册" : "做菜记录"}
              </Drawer.Title>
              <Drawer.Description className="mt-1 text-[12px] text-ink-2">
                {meal ? mealTitle(meal.mealDate, meal.slot, today) : "厨房成员共享的照片、菜谱和封面"}
              </Drawer.Description>
            </div>
            <div className="no-scrollbar min-h-0 overflow-y-auto overscroll-contain px-4 pb-[calc(1rem+env(safe-area-inset-bottom))]">
              <CookingLogGallery mealId={meal?.id} onAdd={() => setEditing(true)} />
            </div>
          </Drawer.Content>
        </Drawer.Portal>
      </Drawer.Root>
      <CookingLogSheet open={editing} onClose={() => setEditing(false)} mealId={meal?.id} />
    </>
  );
}

/** 单个时间段 Tab 的独立滚动页面 */
function HistoryTabPane({
  rangeKey,
  data,
  selectedDate,
  canDeleteRecord,
  onSelectDate,
  onOpenDetail,
  onOpenLogs,
  onScrollTop,
}: {
  rangeKey: HistoryRange;
  data: RangeData;
  selectedDate?: string;
  canDeleteRecord: boolean;
  onSelectDate: (date: string) => void;
  onOpenDetail: () => void;
  onOpenLogs: (meal: Meal) => void;
  onScrollTop: (key: HistoryRange, top: number) => void;
}) {
  const loadMoreForRange = useHistory((s) => s.loadMoreForRange);
  const ensureRange = useHistory((s) => s.ensureRange);
  const selectDay = useHistory((s) => s.selectDay);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const { meals: fetched, loading, loadingMore, hasMore, error, moreError, initialized } = data;
  // 触底流式翻页加载
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasMore || loading || loadingMore || error || moreError) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          void loadMoreForRange(rangeKey);
        }
      },
      { rootMargin: "300px" },
    );

    observer.observe(el);
    return () => observer.disconnect();
  }, [hasMore, loading, loadingMore, error, moreError, rangeKey, loadMoreForRange]);

  // 今天已经过了饭点的那几顿（还在实时快照里），排在最上面
  const { finishedToday } = useMealsSplit();
  const meals = !selectedDate && finishedToday.length ? [...finishedToday, ...fetched] : fetched;
  const emptyText = rangeKey === "all" ? "还没有记录" : `${RANGE_OPTIONS.find((o) => o.key === rangeKey)?.label}暂无记录`;

  return (
    <div
      data-pane={rangeKey}
      onScroll={(e) => onScrollTop(rangeKey, e.currentTarget.scrollTop)}
      className="no-scrollbar h-full overflow-y-auto overscroll-contain px-4 pt-3 pb-24"
    >
      {/* 仅在「全部」Tab 列表顶部展示下厨记录热力图，其余时间段不占屏幕 */}
      {rangeKey === "all" && (
        <div className="mb-3">
          <CookingHeatmap onSelectDate={onSelectDate} onOpenDetail={onOpenDetail} />
        </div>
      )}

      {selectedDate && (
        <div data-day-heading className="mb-3 flex items-center justify-between">
          <h2 className="font-display text-[15px] text-ink">{shortDate(selectedDate)} 的订单</h2>
          <button type="button" className={cn(ui.chip, ui.chipOff)} onClick={() => void selectDay(null)}>
            返回列表
          </button>
        </div>
      )}

      {/* 正在加载骨架屏 */}
      {loading && meals.length === 0 && (
        <div className="flex flex-col gap-3 pb-4">
          <MealCardSkeleton />
          <MealCardSkeleton />
        </div>
      )}

      {error && !loading && (
        <Placeholder
          text={error}
          retry={() => void (selectedDate ? selectDay(selectedDate) : ensureRange(rangeKey, true))}
        />
      )}

      {initialized && !loading && !error && meals.length === 0 && (
        <Placeholder
          text={selectedDate ? "这天没有订单" : emptyText}
          hint={!selectedDate && rangeKey === "all" ? "吃过的订单会出现在这里" : undefined}
        />
      )}

      <div className="flex flex-col gap-3 pb-4">
        {meals.map((m) => (
          <div key={m.id} data-meal-date={m.mealDate} className="rounded-card">
            <MealCard meal={m} canDelete={canDeleteRecord} onOpenLogs={onOpenLogs} />
          </div>
        ))}
      </div>

      {/* 底部触底指示器 */}
      {moreError && (
        <div role="alert" className="flex items-center justify-center gap-3 py-4 text-[12px] text-ink-2">
          <span className="text-chili">{moreError}</span>
          <button type="button" className={cn(ui.chip, ui.chipOff)} onClick={() => void loadMoreForRange(rangeKey)}>
            重试
          </button>
        </div>
      )}
      {hasMore && !moreError && (
        <div ref={sentinelRef} className="flex items-center justify-center py-4">
          {loadingMore ? (
            <div className="flex items-center gap-2 text-[11.5px] text-ink-3">
              <SpinnerGap size={14} className="animate-spin text-accent" />
              <span>加载更多订单…</span>
            </div>
          ) : (
            <span className="h-4 w-full" aria-hidden="true" />
          )}
        </div>
      )}

      {!selectedDate && !hasMore && meals.length >= 15 && (
        <p className="py-6 text-center text-[10.5px] tracking-wider text-ink-3">
          — 没有更早的订单了 —
        </p>
      )}

    </div>
  );
}

function MealCard({ meal, canDelete: allowed, onOpenLogs }: {
  meal: Meal;
  canDelete: boolean;
  onOpenLogs: (meal: Meal) => void;
}) {
  const add = useCart((s) => s.add);

  const again = useGuard(() => {
    haptic();
    const rows = meal.items.filter((i) => getDish(i.dishId));
    for (const i of rows) add(i.dishId, i.qty);
    toast(`已把这 ${rows.length} 道菜加回点菜单`);
  }, 1500);

  return (
    <MealTicket
      meal={meal}
      enableReview={true}
      onDelete={allowed ? async () => (await deleteMeal(meal)).ok : undefined}
      footerAction={<HistoryLogsButton meal={meal} onClick={() => onOpenLogs(meal)} />}
      againAction={
        <button type="button" onClick={again} className={cn(ui.chip, ui.chipSoft, "max-[359px]:px-2")}>
          <ArrowCounterClockwise size={12} weight="bold" />
          再点一次
        </button>
      }
    />
  );
}

/**
 * 历史小票骨架屏：首屏或切 Tab 加载时 1:1 模拟真实小票的物理排版
 * 带有纸墨微光（Shimmer）动画
 */
function MealCardSkeleton() {
  return (
    <div className="relative overflow-hidden rounded-card border border-line bg-card px-4 pt-4 pb-3">
      <span aria-hidden className="shimmer absolute inset-0 opacity-70" />

      {/* 小票抬头骨架 */}
      <div className="flex items-start justify-between">
        <div className="space-y-1.5">
          <div className="flex items-baseline gap-2">
            <div className="h-4 w-28 rounded-md bg-paper-2" />
            <div className="h-3 w-12 rounded bg-paper-2/60" />
          </div>
          <div className="h-2.5 w-16 rounded bg-paper-2/50" />
        </div>
      </div>

      <div className="mt-3.5 border-t border-dashed border-line-2" />

      {/* 菜品条目骨架：模拟 2 道菜 */}
      <div className="space-y-3 py-2.5">
        {[1, 2].map((i) => (
          <div key={i} className="flex items-center gap-3">
            <div className="size-10 shrink-0 rounded-md bg-paper-2" />
            <div className="flex-1 space-y-1.5">
              <div className="h-3.5 w-32 rounded bg-paper-2" />
              <div className="h-2.5 w-14 rounded bg-paper-2/60" />
            </div>
            <div className="h-3 w-6 rounded bg-paper-2/50" />
          </div>
        ))}
      </div>

      {/* 小票底部合计与按钮骨架 */}
      <div className="mt-1 flex items-center justify-between border-t border-dashed border-line-2 pt-3">
        <div className="h-3 w-24 rounded bg-paper-2/60" />
        <div className="h-7 w-20 rounded-full bg-paper-2/80" />
      </div>
    </div>
  );
}

function Placeholder({
  text,
  hint,
  retry,
}: {
  text: string;
  hint?: string;
  retry?: () => void;
}) {
  const setActiveTab = useTabs((s) => s.setActiveTab);
  return (
    <div className="flex flex-col items-center justify-center py-20 text-center">
      <p className="font-display text-[16px] tracking-wider text-ink">{text}</p>
      {hint && <p className="mt-2 px-10 text-[12.5px] leading-relaxed text-ink-3">{hint}</p>}
      {retry && (
        <button
          type="button"
          onClick={retry}
          className="mt-4 rounded-full border border-line bg-card px-4 py-1.5 text-[11.5px] text-ink-2"
        >
          重试
        </button>
      )}
      {!retry && (
        <Link
          href="/menu/"
          onClick={(e) => {
            e.preventDefault();
            setActiveTab("menu");
          }}
          className="mt-5 rounded-full bg-accent px-5 py-2 text-[12.5px] font-medium text-white transition active:scale-95"
        >
          去点菜
        </Link>
      )}
    </div>
  );
}
