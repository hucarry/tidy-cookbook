"use client";

import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import Image from "next/image";
import { BookOpen, Camera, ImageSquare, ImagesSquare, Trash } from "@phosphor-icons/react";
import { toast } from "sonner";
import { Drawer } from "vaul";
import { dishes, getDish } from "@/data/dishes";
import { useAuth } from "@/lib/auth-store";
import { useCookingLogs, type LogFilter } from "@/lib/cooking-log-store";
import { compressCookingImage, type CookingPhoto } from "@/lib/image-compress";
import { searchDishes } from "@/lib/search";
import { ui } from "@/lib/ui";
import { useBackClose } from "@/lib/use-back-close";
import { cn, haptic } from "@/lib/utils";
import { DishThumb } from "./dish-thumb";

type SheetProps = LogFilter & { open: boolean; onClose: () => void };

const inputClass = "mt-1.5 block w-full rounded-xl border border-line bg-card px-3 py-2.5 text-[14px] text-ink outline-none placeholder:text-ink-3 focus:border-accent";
const optionClass = "flex cursor-pointer items-center gap-2 py-3 text-[14px] text-ink";

export function CookingLogSheet({ open, onClose, dishId, mealId }: SheetProps) {
  const me = useAuth((s) => s.me);
  const [busy, setBusy] = useState(false);
  const close = () => {
    if (!busy) onClose();
  };
  useBackClose(open, close);

  return (
    <Drawer.Root
      open={open}
      dismissible={!busy}
      onOpenChange={(next) => { if (!next) close(); }}
      repositionInputs={false}
      scrollLockTimeout={0}
      closeThreshold={0.2}
    >
      <Drawer.Portal>
        <Drawer.Overlay className="fixed inset-0 z-[60] bg-ink/35" />
        <Drawer.Content
          onOpenAutoFocus={(event) => event.preventDefault()}
          className="fixed inset-x-0 bottom-0 z-[60] mx-auto flex max-h-[92dvh] max-w-[520px] flex-col rounded-t-2xl border-t border-line bg-paper outline-none"
        >
          <div className="shrink-0 px-5 pt-3 pb-4">
            <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-line-2" />
            <Drawer.Title className="font-display text-[21px] tracking-wider text-ink">记一菜</Drawer.Title>
            <Drawer.Description className="mt-1 text-[12px] text-ink-2">
              {mealId ? "记录会关联这笔订单" : "不用下单也能记录"}，厨房成员都能看到
            </Drawer.Description>
          </div>
          {open && (
            <LogForm
              key={JSON.stringify([me?.kitchenId, me?.id, dishId, mealId])}
              dishId={dishId} mealId={mealId} busy={busy} setBusy={setBusy} onDone={onClose}
            />
          )}
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}

function PhotoPicker({ photo, onChange, processing, setProcessing }: {
  photo: CookingPhoto | null;
  onChange: (photo: CookingPhoto | null) => void;
  processing: boolean;
  setProcessing: (value: boolean) => void;
}) {
  const camera = useRef<HTMLInputElement>(null);
  const album = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState("");
  const [error, setError] = useState("");
  useEffect(() => () => {
    if (preview) URL.revokeObjectURL(preview);
  }, [preview]);

  const choose = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = ""; // 同一文件也可重新选择
    if (!file) return;
    setProcessing(true);
    setError("");
    try {
      const compressed = await compressCookingImage(file);
      if (!album.current) return;
      setPreview(URL.createObjectURL(compressed[512]));
      onChange(compressed);
    } catch (e) {
      setError(e instanceof Error ? e.message : "照片处理失败，请重新选择");
    } finally {
      setProcessing(false);
    }
  };

  return (
    <fieldset disabled={processing} className="min-w-0">
      <input ref={camera} type="file" hidden accept="image/*" capture="environment" onChange={choose} />
      <input ref={album} type="file" hidden accept="image/*" onChange={choose} />
      {photo && preview && (
        <div className="relative mb-2 aspect-[16/9] overflow-hidden rounded-card bg-paper-2">
          <Image src={preview} unoptimized fill alt="本次做菜照片预览" className="object-contain" />
          <button
            type="button"
            aria-label="移除照片"
            className="absolute right-2 bottom-2 grid size-9 place-items-center rounded-full bg-card text-chili"
            onClick={() => { onChange(null); setPreview(""); setError(""); }}
          >
            <Trash size={18} />
          </button>
        </div>
      )}
      <div className="grid grid-cols-2 gap-2">
        <button type="button" onClick={() => camera.current?.click()} className="flex items-center justify-center gap-2 rounded-xl border border-accent/25 bg-accent-soft py-3 font-medium text-accent">
          <Camera size={20} />{photo ? "重拍" : "拍照"}
        </button>
        <button type="button" onClick={() => album.current?.click()} className="flex items-center justify-center gap-2 rounded-xl border border-line bg-card py-3 text-ink-2">
          <ImagesSquare size={20} />从相册选
        </button>
      </div>
      <p role="status" className="mt-2 text-[12px] text-ink-3">
        {processing ? "正在处理照片…" : "照片会在本机压缩并移除定位信息"}
      </p>
      {error && <p role="alert" className="mt-1 text-[13px] text-chili">{error}</p>}
    </fieldset>
  );
}

function recipeLines(text: string) {
  return text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

function LogForm({ dishId, mealId, busy, setBusy, onDone }: LogFilter & {
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onDone: () => void;
}) {
  const [selected, setSelected] = useState(dishId);
  const [name, setName] = useState("");
  const [note, setNote] = useState("");
  const [photo, setPhoto] = useState<CookingPhoto | null>(null);
  const [processing, setProcessing] = useState(false);
  const [cover, setCover] = useState(false);
  const [asRecipe, setAsRecipe] = useState(false);
  const [title, setTitle] = useState("");
  const [ingredients, setIngredients] = useState("");
  const [steps, setSteps] = useState("");
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  // 分步请求只有在得到服务端确认后才锁定对应字段。重试从中断处继续。
  const [logId, setLogId] = useState("");
  const [mediaId, setMediaId] = useState("");
  const [covered, setCovered] = useState(false);
  const dish = selected ? getDish(selected) : undefined;
  const matches = useMemo(() => name.trim() ? searchDishes(dishes, name).slice(0, 6) : [], [name]);
  const label = dish?.name ?? name.trim();
  const noteLimit = dish ? 2000 : 2000 - label.length - 1;
  const valid = (label || mealId) && note.trim().length <= noteLimit && (!asRecipe || title.trim());

  const save = async () => {
    if (busy || processing || !valid) return;
    const items = recipeLines(ingredients);
    const instructions = recipeLines(steps);
    if (asRecipe && [items, instructions].some((lines) => lines.length > 100 || lines.some((line) => line.length > 500))) {
      setError("食材和步骤各最多 100 行，每行最多 500 字");
      return;
    }
    setBusy(true);
    setError("");
    const store = useCookingLogs.getState();
    try {
      setStatus("正在保存记录…");
      let id = logId;
      if (!id) {
        // 没有关联菜品时，第一行留给自由填写的菜名，不向静态菜库分配 ID。
        const text = dish ? note.trim() : [label, note.trim()].filter(Boolean).join("\n");
        const log = await store.createLog({ dishId: dish?.id, mealId, note: text });
        id = log.id;
        setLogId(id);
      }
      let imageId = mediaId;
      if (photo && !imageId) {
        setStatus("正在上传照片…");
        const media = await store.uploadPhoto(id, photo);
        imageId = media.id;
        setMediaId(imageId);
      }
      if (dish && cover && imageId && !covered) {
        setStatus("正在设置共享封面…");
        await store.setCover(dish.id, imageId);
        setCovered(true);
      }
      if (asRecipe && imageId) {
        setStatus("正在另存菜谱…");
        await store.createRecipe({
          title: title.trim(), note: note.trim(), ingredients: items, steps: instructions,
          mediaId: imageId, sourceLogId: id,
        });
      }
      haptic(10);
      toast(asRecipe ? "记录和图文菜谱已保存" : "做菜记录已保存");
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存失败，请重试");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <fieldset disabled={busy} className="no-scrollbar min-h-0 min-w-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-5 pb-4 text-[13px] text-ink-2">
        <fieldset disabled={!!mediaId} className="min-w-0">
          <PhotoPicker
            photo={photo}
            processing={processing}
            setProcessing={setProcessing}
            onChange={(next) => {
              setPhoto(next);
              if (!next) { setCover(false); setAsRecipe(false); }
            }}
          />
        </fieldset>
        <fieldset disabled={!!logId} className="min-w-0 space-y-4">
          {dish ? (
            <div className="flex items-center gap-3 rounded-xl border border-line bg-card p-2.5">
              <DishThumb dish={dish} sizes="40px" className="size-10 shrink-0 rounded-lg" />
              <span className="flex-1 truncate font-display text-[17px] text-ink">{dish.name}</span>
              {!dishId && <button type="button" className={cn(ui.chip, ui.chipSoft)} onClick={() => { setSelected(undefined); setCover(false); }}>换一道</button>}
            </div>
          ) : (
            <div>
              <label>
                做了什么菜
                <input
                  className={inputClass} value={name} maxLength={80} placeholder="搜索已有菜，或直接写菜名"
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
              {matches.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {matches.map((d) => (
                    <button key={d.id} type="button" className={cn(ui.chip, ui.chipOff, "max-w-full")} onClick={() => { setSelected(d.id); setName(""); }}>
                      <span className="truncate">{d.name}</span>
                    </button>
                  ))}
                </div>
              )}
              <p className="mt-1.5 text-[12px] text-ink-3">选中已有菜就能设封面，也可以只记下自己取的名字</p>
            </div>
          )}
          <label className="block">
            下厨心得
            <textarea
              data-vaul-no-drag rows={3} maxLength={noteLimit} value={note}
              placeholder="这次的火候、调味，下次想试试…"
              className={inputClass} onChange={(event) => setNote(event.target.value)}
            />
            {note.length > noteLimit && <span className="text-chili">请将心得缩短到 {noteLimit} 字以内</span>}
          </label>
        </fieldset>
        {photo && (
          <div className="divide-y divide-line border-y border-line">
            {dish && (
              <label className={optionClass}>
                <ImageSquare size={18} className="text-accent" />
                设为这道菜的共享封面
                <input type="checkbox" className="ml-auto size-4 accent-accent" checked={cover} disabled={covered} onChange={(e) => setCover(e.target.checked)} />
              </label>
            )}
            <label className={optionClass}>
              <BookOpen size={18} className="text-accent" />
              另存为图文菜谱
              <input type="checkbox" className="ml-auto size-4 accent-accent" checked={asRecipe} onChange={(e) => {
                setAsRecipe(e.target.checked);
                if (!title.trim()) setTitle(label);
              }} />
            </label>
          </div>
        )}
        {asRecipe && (
          <div className="space-y-3">
            <label className="block">
              菜谱名
              <input className={inputClass} maxLength={80} placeholder="给这份菜谱取个名字" value={title} onChange={(e) => setTitle(e.target.value)} />
            </label>
            <label className="block">
              食材与用量
              <textarea data-vaul-no-drag className={inputClass} rows={3} placeholder="每行一种食材，可选" value={ingredients} onChange={(e) => setIngredients(e.target.value)} />
            </label>
            <label className="block">
              做法
              <textarea data-vaul-no-drag className={inputClass} rows={4} placeholder="每行一步，可选" value={steps} onChange={(e) => setSteps(e.target.value)} />
            </label>
          </div>
        )}
      </fieldset>
      <div className="shrink-0 border-t border-line bg-card px-5 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
        {error && (
          <p role="alert" className="mb-2 text-[13px] text-chili">
            {logId && (mediaId ? "记录和照片已保存。" : "文字记录已保存。")}{error}
          </p>
        )}
        <button type="button" className={ui.primary} disabled={!valid || busy || processing} onClick={save}>
          {busy ? status : logId ? "继续保存" : "保存记录"}
        </button>
      </div>
    </>
  );
}
