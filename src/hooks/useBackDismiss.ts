import { useEffect, useRef } from "react";

let pendingDismiss: { key: string; timer: number } | undefined;

/** Give each mobile sheet one history entry so Android Back dismisses it first. */
/** 为打开的移动端弹层管理历史项，使返回键优先关闭弹层，并允许同次提交中新弹层复用待退出项。 */
export function useBackDismiss(open: boolean, onClose: () => void) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(/* 仅在移动布局且弹层打开时注册返回监听，延迟写入历史以避开 StrictMode 的探测清理。 */ () => {
    if (!open || document.documentElement.dataset.layout !== "mobile") return;
    const key = crypto.randomUUID();
    const replacement = pendingDismiss?.key && pendingDismiss.key === history.state?.ptSheet
      ? pendingDismiss : undefined;
    if (replacement) window.clearTimeout(replacement.timer);
    // Deferring prevents StrictMode's setup/cleanup probe from leaving a stale entry.
    const timer = window.setTimeout(
      /* 延迟新增或替换弹层历史项，并清除已复用的待退出标记。 */ () => {
        const state = { ...history.state, ptSheet: key };
        if (replacement && history.state?.ptSheet === replacement.key) history.replaceState(state, "");
        else history.pushState(state, "");
        if (pendingDismiss === replacement) pendingDismiss = undefined;
      },
      0,
    );
    let popped = false;
    /** 离开本弹层历史项时标记已返回，并调用最新的关闭回调。 */
    const onPop = () => {
      if (history.state?.ptSheet === key) return;
      popped = true;
      close.current();
    };
    window.addEventListener("popstate", onPop);
    return /* 取消定时器并移除监听；未通过返回关闭的弹层安排延迟退出历史项。 */ () => {
      window.clearTimeout(timer);
      window.removeEventListener("popstate", onPop);
      if (!popped && history.state?.ptSheet === key) {
        // A menu can close and open an editor in the same React commit. Let the
        // next layer reuse this entry instead of sending Back into that editor.
        pendingDismiss = { key, timer: window.setTimeout(/* 在历史项仍属于已关闭弹层时返回上一项，并清除对应待退出标记。 */ () => {
          if (history.state?.ptSheet === key) history.back();
          if (pendingDismiss?.key === key) pendingDismiss = undefined;
        }, 0) };
      }
    };
  }, [open]);
}
