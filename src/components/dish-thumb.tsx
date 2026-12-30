"use client";

import { useState } from "react";
import Image from "next/image";
import type { Dish, DishImages } from "@/data/types";
import { useDishCoverUrl } from "@/lib/dish-cover-map";
import { isDecoded, markDecoded } from "@/lib/images";
import { subIcon } from "@/lib/icons";
import { catTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";

type DishThumbProps = {
  dish: Dish;
  className?: string;
  sizes?: string;
  priority?: boolean;
  variant?: keyof DishImages;
  coverUrl?: string;
};

export function DishThumb(props: DishThumbProps) {
  const sharedCover = useDishCoverUrl(props.dish.id, props.variant ?? "thumb");
  const coverUrl = props.coverUrl?.trim() || sharedCover;
  // 换图或撤销封面时清除失败记录，之后可以重新选择同一张照片。
  return <DishThumbContent key={coverUrl || props.dish.id} {...props} coverUrl={coverUrl} />;
}

function DishThumbContent({
  dish,
  className,
  sizes = "112px",
  priority,
  variant = "thumb",
  coverUrl,
}: DishThumbProps) {
  const t = catTheme[dish.category];
  const Icon = subIcon[dish.sub];
  // 封面和原图都失败时回落到分类图标，避免两个地址之间反复重试。
  const [failed, setFailed] = useState<string[]>([]);
  const src = [coverUrl, dish.images?.[variant]].find((url) => url && !failed.includes(url));
  const [loadedSrc, setLoadedSrc] = useState<string>();

  if (src) {
    const loaded = loadedSrc === src || isDecoded(src);
    return (
      <div className={cn("relative overflow-hidden bg-paper-2", className)}>
        {/* 未加载完成时的优雅骨架态与微动效 */}
        {!loaded && (
          <div className="absolute inset-0 flex items-center justify-center bg-paper-2">
            <span aria-hidden className="shimmer absolute inset-0" />
            {variant !== "thumb" && (
              <div className="relative flex flex-col items-center justify-center gap-2 text-ink-3/40 animate-pulse">
                <Icon size={32} weight="light" color={t.hex} style={{ opacity: 0.3 }} />
              </div>
            )}
          </div>
        )}
        <Image
          key={src}
          src={src}
          alt={dish.name}
          fill
          sizes={sizes}
          preload={priority}
          onLoad={() => {
            markDecoded(src);
            setLoadedSrc(src);
          }}
          onError={() => setFailed([...failed, src])}
          className={cn(
            "object-cover transition-opacity duration-300",
            loaded ? "opacity-100" : "opacity-0",
          )}
        />
      </div>
    );
  }

  if (variant === "thumb") {
    return (
      <div
        className={cn(
          "relative flex items-center justify-center overflow-hidden",
          t.bg,
          className,
        )}
      >
        <Icon size={24} weight="light" color={t.hex} style={{ opacity: 0.55 }} />
      </div>
    );
  }

  return (
    <div
      className={cn(
        "relative flex flex-col items-center justify-center gap-3.5 overflow-hidden",
        t.bg,
        className,
      )}
    >
      <span
        className="pointer-events-none absolute inset-0"
        style={{
          backgroundImage:
            "radial-gradient(110% 80% at 50% 8%, rgba(255,255,255,0.7), rgba(255,255,255,0) 68%)",
        }}
      />
      <div
        className="relative grid size-[88px] place-items-center rounded-full"
        style={{ border: `1px solid ${t.hex}22`, background: "rgba(255,255,255,0.42)" }}
      >
        <Icon size={36} weight="light" color={t.hex} style={{ opacity: 0.6 }} />
      </div>
      <span
        className="relative text-[9.5px] tracking-[0.36em]"
        style={{ color: t.hex, opacity: 0.45 }}
      >
        暂无配图
      </span>
    </div>
  );
}
