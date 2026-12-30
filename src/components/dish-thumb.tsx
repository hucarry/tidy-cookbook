"use client";

import { useState } from "react";
import Image from "next/image";
import type { Dish, DishImages } from "@/data/types";
import { isDecoded, markDecoded } from "@/lib/images";
import { subIcon } from "@/lib/icons";
import { catTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";

export function DishThumb({
  dish,
  className,
  sizes = "112px",
  priority,
  variant = "thumb",
}: {
  dish: Dish;
  className?: string;
  sizes?: string;
  priority?: boolean;
  variant?: keyof DishImages;
}) {
  const t = catTheme[dish.category];
  const Icon = subIcon[dish.sub];
  const src = dish.images?.[variant];
  // 加载、解码和失败状态都按实际 URL 区分，缩略图不会影响详情图。
  const [errorSrc, setErrorSrc] = useState<string>();
  const [loadedSrc, setLoadedSrc] = useState<string>();

  if (src && errorSrc !== src) {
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
          src={src}
          alt={dish.name}
          fill
          sizes={sizes}
          preload={priority}
          onLoad={() => {
            markDecoded(src);
            setLoadedSrc(src);
          }}
          onError={() => setErrorSrc(src)}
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
