"use client";

import { Activity, Suspense, useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import { connectCookingLogs } from "@/lib/cooking-log-store";
import { useCustomModal } from "@/lib/custom-modal-store";
import { clearDishCoverMap, setDishCoverMap } from "@/lib/dish-cover-map";
import { getTabFromPath, useTabs, type TabKey } from "@/lib/tab-store";
import { useDishSheet } from "@/lib/ui-store";

const views = {
  draw: dynamic(() => import("./draw-view").then((m) => m.DrawView)),
  menu: dynamic(() => import("./menu-view").then((m) => m.MenuView)),
  cart: dynamic(() => import("./cart-view").then((m) => m.CartView)),
  prep: dynamic(() => import("./prep-view").then((m) => m.PrepView)),
  history: dynamic(() => import("./history-view").then((m) => m.HistoryView)),
};
const tabKeys = Object.keys(views) as TabKey[];

const DishSheet = dynamic(() => import("./dish-sheet").then((m) => m.DishSheet), {
  ssr: false,
});
const CustomOptionDrawer = dynamic(
  () => import("./custom-option-drawer").then((m) => m.CustomOptionDrawer),
  { ssr: false },
);
const MealEditSheet = dynamic(() => import("./meal-edit-sheet").then((m) => m.MealEditSheet), {
  ssr: false,
});

function DishDrawers() {
  const dishOpen = useDishSheet((s) => s.dishId !== null);
  const customMounted = useCustomModal((s) => s.dishId !== null);
  // 详情关闭时立即清空 dishId，首次打开后保留单例，让抽屉自行完成退场动画。
  const [dishMounted, setDishMounted] = useState(dishOpen);
  if (dishOpen && !dishMounted) setDishMounted(true);

  return (
    <>
      {dishMounted && <DishSheet />}
      {customMounted && <CustomOptionDrawer />}
    </>
  );
}

export function TabsHost() {
  const pathname = usePathname();
  const storedTab = useTabs((s) => s.activeTab);
  const mountedTabs = useTabs((s) => s.mountedTabs);
  const setActiveTab = useTabs((s) => s.setActiveTab);
  const initFromPath = useTabs((s) => s.initFromPath);

  // store 初始化前直接按地址渲染，深链进入时不挂载默认的抽菜页。
  const [initialPath] = useState(pathname);
  const activeTab = mountedTabs[storedTab] ? storedTab : getTabFromPath(initialPath);

  useEffect(() => {
    initFromPath(initialPath);
  }, [initFromPath, initialPath]);

  useEffect(() => connectCookingLogs({ setDishCoverMap, clearDishCoverMap }), []);

  // 监听浏览器前进、后退（popstate）
  useEffect(() => {
    const onPopState = () => {
      const tab = getTabFromPath(window.location.pathname);
      setActiveTab(tab, false);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [setActiveTab]);

  return (
    <>
      {/* 首次进入才加载，切走后保留状态并清理页面的监听和副作用。 */}
      {tabKeys.map((key) => {
        const active = key === activeTab;
        if (!active && !mountedTabs[key]) return null;
        const View = views[key];
        return (
          <Activity key={key} mode={active ? "visible" : "hidden"}>
            <Suspense
              fallback={
                <p role="status" className="py-16 text-center text-sm text-ink-3">
                  加载中
                </p>
              }
            >
              <View />
            </Suspense>
          </Activity>
        );
      })}
      <DishDrawers />
      {/* 备菜和订单共用一个编辑面板，只有这两个入口需要它。 */}
      {(mountedTabs.prep || mountedTabs.history) && <MealEditSheet />}
    </>
  );
}
