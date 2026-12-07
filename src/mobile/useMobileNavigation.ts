import { useEffect, useRef, useState } from "react";
import { getState, setView } from "@/data/store";
import type { View } from "@/data/types";
import { useBackDismiss } from "@/hooks/useBackDismiss";

export type MobileTab = "today" | "planned" | "lists";
type Route = { tab: MobileTab; view: View };
const initialRoute: Route = { tab: "today", view: { kind: "myday" } };

/** 协调移动端页签、搜索和筛选内存状态，通过浏览器历史保存路由并在返回时恢复有效视图。 */
export function useMobileNavigation() {
  const [tab, setTab] = useState<MobileTab>("today");
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [completedOpen, setCompletedOpen] = useState(false);
  const [planDate, setPlanDate] = useState<string | null>(null);
  useBackDismiss(searching, /* 在返回键关闭搜索时同时清空查询。 */ () => { setSearching(false); setQuery(''); });
  const scroll = useRef<HTMLDivElement>(null);
  const routeRef = useRef(initialRoute);

  useEffect(/* 将初始路由写入当前历史项，订阅返回事件，并在卸载时移除监听。 */ () => {
    history.replaceState({ ptRoute: initialRoute }, "");
    setView(initialRoute.view);
    /** 忽略弹层历史项；恢复路由时将已删除清单回退到总览，并仅在路由变化时清空搜索。 */
    const onPop = (event: PopStateEvent) => {
      if (event.state?.ptSheet) return;
      let route = (event.state?.ptRoute ?? initialRoute) as Route;
      if (route.view.kind === 'list') {
        const id = route.view.listId;
        if (!getState().lists.some(/* 检查历史路由引用的清单是否仍存在。 */ (list) => list.id === id)) route = { tab: 'lists', view: { kind: 'myday' } };
      }
      if (JSON.stringify(route) === JSON.stringify(routeRef.current)) return;
      routeRef.current = route;
      setTab(route.tab);
      setView(route.view);
      setQuery("");
      setSearching(false);
    };
    window.addEventListener("popstate", onPop);
    return /* 移除浏览器历史返回事件监听。 */ () => window.removeEventListener("popstate", onPop);
  }, []);

  /** 更新当前路由并清空搜索、展开和日期筛选；替换弹层历史项或按需压入新路由后滚动到顶部。 */
  function navigate(nextTab: MobileTab, nextView?: View) {
    const route: Route = {
      tab: nextTab,
      view: nextView ?? { kind: nextTab === "planned" ? "planned" : "myday" },
    };
    routeRef.current = route;
    setTab(nextTab);
    setView(route.view);
    setQuery("");
    setSearching(false);
    setCompletedOpen(false);
    setPlanDate(null);
    if (history.state?.ptSheet) history.replaceState({ ptRoute: route }, "");
    else if (JSON.stringify(history.state?.ptRoute) !== JSON.stringify(route))
      history.pushState({ ptRoute: route }, "");
    scroll.current?.scrollTo({ top: 0 });
  }

  return {
    tab, query, setQuery, searching, setSearching,
    completedOpen, setCompletedOpen, planDate, setPlanDate,
    scroll, navigate,
  };
}
