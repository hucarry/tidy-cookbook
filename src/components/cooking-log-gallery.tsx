"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import Image from "next/image";
import { BookOpen, Camera, ImageBroken, ImagesSquare, Trash } from "@phosphor-icons/react";
import { toast } from "sonner";
import { Drawer } from "vaul";
import { getDish } from "@/data/dishes";
import { canDelete, useAuth } from "@/lib/auth-store";
import {
  cookingMediaUrl, logKey, useCookingLogs,
  type CookingLog, type CustomRecipe, type DishCover, type LogFilter,
} from "@/lib/cooking-log-store";
import { ui } from "@/lib/ui";
import { useBackClose } from "@/lib/use-back-close";
import { cn, haptic } from "@/lib/utils";
import { CookingLogSheet } from "./cooking-log-sheet";

type Entry = CookingLog | CustomRecipe;
type View = "logs" | "recipes" | "covers";

const dateTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "numeric", day: "numeric",
});

function describe(entry: Entry) {
  if ("title" in entry) {
    return { title: entry.title, note: entry.note, mediaId: entry.mediaId, date: dateTime.format(entry.createdAt) };
  }
  const [first, ...rest] = entry.note.split("\n");
  return {
    title: entry.dishId ? getDish(entry.dishId)?.name ?? "家常菜" : first || "随手记",
    note: entry.dishId ? entry.note : rest.join("\n"),
    mediaId: entry.media[0]?.id,
    date: dateTime.format(entry.cookedAt),
  };
}

function Photo({ id, alt, size = 224 }: { id?: string | null; alt: string; size?: 224 | 512 | 800 }) {
  const [failed, setFailed] = useState<string>();
  const src = id ? cookingMediaUrl(id, size) : undefined;
  return src && failed !== src ? (
    <Image
      src={src} alt={alt} fill unoptimized onError={() => setFailed(src)}
      className={size === 800 ? "object-contain" : "object-cover"}
    />
  ) : (
    <span className="absolute inset-0 grid place-items-center bg-paper-2 text-ink-3">
      {src ? <ImageBroken size={26} aria-label="照片加载失败" /> : <BookOpen size={26} />}
    </span>
  );
}

function EntryCard({ onOpen, className, children }: {
  onOpen: () => void;
  className: string;
  children: ReactNode;
}) {
  return (
    <div
      role="button" tabIndex={0} className={cn("cursor-pointer", className)} onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        if (e.target !== e.currentTarget || e.nativeEvent.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) onOpen();
      }}
    >
      {children}
    </div>
  );
}

type GalleryProps = LogFilter & { onAdd?: () => void };

/** 有快捷入口时和宿主共用一个表单。切换厨房时不保留打开的详情。 */
export function CookingLogGallery(props: GalleryProps = {}) {
  const me = useAuth((s) => s.me);
  return <Gallery key={JSON.stringify([me?.kitchenId, me?.id, logKey(props)])} {...props} />;
}

function Gallery({ dishId, mealId, onAdd }: GalleryProps) {
  const [view, setView] = useState<View>("logs");
  const [editing, setEditing] = useState(false);
  const [selected, setSelected] = useState<Entry | null>(null);
  const key = logKey({ dishId, mealId });
  const page = useCookingLogs((s) => s.pages[key]);
  const recipes = useCookingLogs((s) => s.recipes);
  const recipesLoading = useCookingLogs((s) => s.recipesLoading);
  const recipesError = useCookingLogs((s) => s.recipesError);
  const covers = useCookingLogs((s) => s.covers);
  const coversLoading = useCookingLogs((s) => s.coversLoading);
  const coversError = useCookingLogs((s) => s.coversError);
  const refresh = useCallback(() => {
    if (document.visibilityState === "hidden") return;
    const store = useCookingLogs.getState();
    if (view === "logs") void store.loadLogs({ dishId, mealId });
    if (view === "recipes") void store.loadRecipes();
    if (view !== "recipes") void store.refreshCovers();
  }, [view, dishId, mealId]);

  // Activity 切回时会重新启动 effect，手机从后台回来则只触发 visibilitychange。
  useEffect(() => {
    refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => document.removeEventListener("visibilitychange", refresh);
  }, [refresh]);

  const logs = page?.logs ?? [];
  const shared = Object.values(covers).filter((c) => !dishId || c.dishId === dishId);
  const loading = view === "logs" ? page?.loading ?? true : view === "recipes" ? recipesLoading : coversLoading;
  const error = view === "logs" ? page?.error : view === "recipes" ? recipesError : coversError;
  const count = view === "logs" ? logs.length : view === "recipes" ? recipes.length : shared.length;
  const tabs = [
    { id: "logs", label: "相册", show: true },
    { id: "recipes", label: "图文菜谱", show: !key },
    { id: "covers", label: "封面", show: !mealId },
  ] as const;

  return (
    <section aria-label="做菜记录" className="space-y-3 text-[13px] text-ink">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-0.5 rounded-full bg-paper-2 p-1" aria-label="查看内容" role="group">
          {tabs.filter((t) => t.show).map((t) => (
            <button
              key={t.id} type="button" aria-pressed={view === t.id}
              onClick={() => setView(t.id)}
              className={cn("h-8 rounded-full px-3 text-[12px] transition",
                view === t.id ? "bg-card font-medium text-accent" : "text-ink-2")}
            >
              {t.label}
            </button>
          ))}
        </div>
        <button type="button" className={cn(ui.chip, ui.chipOn)} onClick={onAdd ?? (() => setEditing(true))}>
          <Camera size={16} />记一菜
        </button>
      </div>

      {error && (
        <p role="alert" className="flex items-center justify-between gap-2 text-chili">
          {error}<button type="button" className={cn(ui.chip, ui.chipOff)} onClick={refresh}>重试</button>
        </p>
      )}
      {!count && !error && (
        <div role="status" className="flex flex-col items-center gap-2 rounded-card border border-dashed border-line-2 px-4 py-10 text-center text-ink-2">
          <ImagesSquare size={30} weight="light" className="text-ink-3" />
          {loading ? "正在加载…" : view === "recipes" ? "记一菜时选好照片，就能另存为图文菜谱" :
            view === "covers" ? "选一张做菜照片，为这道菜换上厨房共享封面" : "还没有记录，拍下第一道菜吧"}
        </div>
      )}

      {view === "logs" && (
        <>
          <div className="grid grid-cols-2 gap-3">
            {logs.map((log) => {
              const { title, note, mediaId, date } = describe(log);
              const cover = log.dishId && covers[log.dishId];
              const active = cover && log.media.some((m) => m.id === cover.mediaId);
              return (
                <EntryCard
                  key={log.id} onOpen={() => setSelected(log)}
                  className="min-w-0 overflow-hidden rounded-card border border-line bg-card text-left transition active:scale-[0.98]"
                >
                  <span className="relative block aspect-square bg-paper-2">
                    <Photo id={mediaId} alt="" size={512} />
                    {active && <span className="absolute bottom-2 left-2 rounded-full bg-accent px-2 py-0.5 text-[11px] text-paper">共享封面</span>}
                  </span>
                  <span className="block p-2.5">
                    <span className="block truncate font-display text-[16px]">{title}</span>
                    {note && <span className="mt-1 line-clamp-2 text-[12px] break-words text-ink-2">{note}</span>}
                    <span className="mt-1.5 block truncate text-[11px] text-ink-3">{date} · {log.authorName || "厨房成员"}</span>
                  </span>
                </EntryCard>
              );
            })}
          </div>
          {page?.nextCursor && (
            <button
              type="button" disabled={page.loading || page.loadingMore}
              onClick={() => void useCookingLogs.getState().loadLogs({ dishId, mealId }, true)}
              className={cn(ui.chip, ui.chipOff, "w-full")}
            >
              {page.loadingMore ? "正在加载…" : page.moreError ? "加载更多失败，点此重试" : "查看更多记录"}
            </button>
          )}
        </>
      )}

      {view === "recipes" && recipes.map((recipe) => (
        <EntryCard
          key={recipe.id} onOpen={() => setSelected(recipe)}
          className="flex w-full items-center gap-3 rounded-card border border-line bg-card p-2.5 text-left"
        >
          <span className="relative size-20 shrink-0 overflow-hidden rounded-xl bg-paper-2">
            <Photo id={recipe.mediaId} alt="" />
          </span>
          <span className="min-w-0">
            <span className="block truncate font-display text-[17px]">{recipe.title}</span>
            <span className="mt-1 line-clamp-2 break-words text-ink-2">{recipe.note}</span>
            <span className="mt-1 block truncate text-[11px] text-ink-3">
              {recipe.ingredients.length} 种食材 · {recipe.steps.length} 步 · {recipe.authorName || "厨房成员"}
            </span>
          </span>
        </EntryCard>
      ))}

      {view === "covers" && shared.map((cover) => <CoverRow key={cover.dishId} cover={cover} />)}
      {!onAdd && <CookingLogSheet open={editing} onClose={() => setEditing(false)} dishId={dishId} mealId={mealId} />}
      {selected && <EntrySheet entry={selected} onClose={() => setSelected(null)} />}
    </section>
  );
}

/** 即使原记录已删除，仍可从此处恢复静态配图。 */
function CoverRow({ cover }: { cover: DishCover }) {
  const [busy, setBusy] = useState(false);
  const clear = async () => {
    setBusy(true);
    try {
      await useCookingLogs.getState().clearCover(cover.dishId);
      toast("已恢复原封面");
    } catch {
      toast("撤销封面失败，请重试");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex items-center gap-3 rounded-card border border-line bg-card p-2.5">
      <span className="relative size-14 shrink-0 overflow-hidden rounded-lg">
        <Photo id={cover.mediaId} alt="" />
      </span>
      <h3 className="min-w-0 flex-1 truncate font-display text-[16px]">{getDish(cover.dishId)?.name ?? "家常菜"}</h3>
      <button type="button" disabled={busy} onClick={clear} className={cn(ui.chip, ui.chipOff)}>撤销封面</button>
    </div>
  );
}

function EntrySheet({ entry, onClose }: { entry: Entry; onClose: () => void }) {
  const me = useAuth((s) => s.me);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { title, note, mediaId, date } = describe(entry);
  const [image, setImage] = useState(mediaId);
  const recipe = "title" in entry;
  const dishId = !recipe && entry.dishId;
  const active = useCookingLogs((s) => !!dishId && !!image && s.covers[dishId]?.mediaId === image);
  const close = () => {
    if (busy) return;
    if (confirming) setConfirming(false);
    else onClose();
  };
  useBackClose(true, close);

  const act = async (action: "delete" | "cover") => {
    const store = useCookingLogs.getState();
    setBusy(true);
    setError("");
    try {
      if (action === "delete") {
        if (recipe) await store.deleteRecipe(entry.id);
        else await store.deleteLog(entry.id);
        toast(recipe ? "菜谱已删除" : "记录已删除");
        onClose();
      } else if (dishId && image) {
        if (active) await store.clearCover(dishId);
        else await store.setCover(dishId, image);
        toast(active ? "已恢复原封面" : "已设为厨房共享封面");
      }
      haptic(8);
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败，请重试");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Drawer.Root open dismissible={!busy} onOpenChange={(open) => { if (!open) close(); }} repositionInputs={false}>
      <Drawer.Portal>
        <Drawer.Overlay className="fixed inset-0 z-[60] bg-ink/35" />
        <Drawer.Content
          onOpenAutoFocus={(e) => e.preventDefault()}
          className="fixed inset-x-0 bottom-0 z-[60] mx-auto flex max-h-[90dvh] max-w-[520px] flex-col rounded-t-2xl border-t border-line bg-paper outline-none"
        >
          <div className="mx-auto my-3 h-1 w-10 shrink-0 rounded-full bg-line-2" />
          <div className="no-scrollbar min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-5 pb-5 text-[14px] leading-relaxed text-ink-2">
            {image && (
              <div className="relative aspect-[4/3] overflow-hidden rounded-card bg-paper-2">
                <Photo id={image} alt={title} size={800} />
              </div>
            )}
            {!recipe && entry.media.length > 1 && (
              <div className="flex flex-wrap gap-2">
                {entry.media.map((m, i) => (
                  <button
                    type="button" key={m.id} aria-label={`查看第 ${i + 1} 张照片`} aria-pressed={image === m.id}
                    className={cn("relative size-12 overflow-hidden rounded-lg", image === m.id && "ring-2 ring-accent")}
                    disabled={busy} onClick={() => setImage(m.id)}
                  >
                    <Photo id={m.id} alt="" />
                  </button>
                ))}
              </div>
            )}
            <div>
              <Drawer.Title className="font-display text-[22px] break-words text-ink">{title}</Drawer.Title>
              <Drawer.Description className="text-[12px] text-ink-3">{date} · {entry.authorName || "厨房成员"}</Drawer.Description>
            </div>
            {note && <p className="break-words whitespace-pre-wrap">{note}</p>}
            {recipe && entry.ingredients.length > 0 && (
              <div>
                <h3 className="font-display text-[17px] text-ink">食材</h3>
                <ul className="mt-1 list-disc space-y-1 pl-5 break-words">{entry.ingredients.map((line, i) => <li key={i}>{line}</li>)}</ul>
              </div>
            )}
            {recipe && entry.steps.length > 0 && (
              <div>
                <h3 className="font-display text-[17px] text-ink">做法</h3>
                <ol className="mt-1 list-decimal space-y-2 pl-5 break-words">{entry.steps.map((line, i) => <li key={i}>{line}</li>)}</ol>
              </div>
            )}
          </div>
          <div className="shrink-0 border-t border-line bg-card px-5 pt-3 pb-[calc(1rem+env(safe-area-inset-bottom))]">
            {error && <p role="alert" className="mb-2 text-[13px] text-chili">{error}</p>}
            {confirming && <p className="mb-3 text-[13px] text-ink-2">
              {recipe ? "删除后无法恢复，原做菜记录会保留。" : "删除后无法恢复，已设的封面和另存的菜谱会保留。"}
            </p>}
            <div className="flex items-center justify-between gap-2">
              {confirming ? (
                <>
                  <button type="button" className={cn(ui.chip, ui.chipOff)} disabled={busy} onClick={() => setConfirming(false)}>取消</button>
                  <button type="button" className={cn(ui.chip, "bg-chili text-paper")} disabled={busy} onClick={() => void act("delete")}>确认删除</button>
                </>
              ) : (
                <>
                  {(canDelete(me) || me?.id === entry.authorId) && (
                    <button type="button" className={cn(ui.chip, "text-chili")} disabled={busy} onClick={() => setConfirming(true)}>
                      <Trash size={16} />{recipe ? "删除菜谱" : "删除记录"}
                    </button>
                  )}
                  {dishId && image ? (
                    <button type="button" className={cn(ui.chip, ui.chipOn, "ml-auto")} disabled={busy} onClick={() => void act("cover")}>
                      {active ? "撤销封面" : "设为共享封面"}
                    </button>
                  ) : (
                    <button type="button" className={cn(ui.chip, ui.chipOff, "ml-auto")} onClick={close}>完成</button>
                  )}
                </>
              )}
            </div>
          </div>
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}
