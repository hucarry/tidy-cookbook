"use client";

import { create } from "zustand";
import type { DishImages } from "@/data/types";

type DishCoverMap = Readonly<Record<string, string | DishImages | undefined>>;

const useCovers = create<DishCoverMap>(() => ({}));

/** 只订阅当前菜品、当前尺寸的 URL，图片鉴权和刷新由做菜记录负责。 */
export function useDishCoverUrl(dishId: string, variant: keyof DishImages) {
  return useCovers((covers) => {
    const cover = covers[dishId];
    return (typeof cover === "string" ? cover : cover?.[variant])?.trim() || undefined;
  });
}

/** 用合并后的完整快照替换，已撤销的封面也会同步消失。 */
export function setDishCoverMap(covers: DishCoverMap) {
  useCovers.setState({ ...covers }, true);
}

export function clearDishCoverMap() {
  useCovers.setState({}, true);
}
