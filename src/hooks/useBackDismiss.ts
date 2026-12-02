import { useEffect, useRef } from "react";

let pendingDismiss: { key: string; timer: number } | undefined;

/** Give each mobile sheet one history entry so Android Back dismisses it first. */
export function useBackDismiss(open: boolean, onClose: () => void) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!open || document.documentElement.dataset.layout !== "mobile") return;
    const key = crypto.randomUUID();
    const replacement = pendingDismiss?.key && pendingDismiss.key === history.state?.ptSheet
      ? pendingDismiss : undefined;
    if (replacement) window.clearTimeout(replacement.timer);
    // Deferring prevents StrictMode's setup/cleanup probe from leaving a stale entry.
    const timer = window.setTimeout(
      () => {
        const state = { ...history.state, ptSheet: key };
        if (replacement && history.state?.ptSheet === replacement.key) history.replaceState(state, "");
        else history.pushState(state, "");
        if (pendingDismiss === replacement) pendingDismiss = undefined;
      },
      0,
    );
    let popped = false;
    const onPop = () => {
      if (history.state?.ptSheet === key) return;
      popped = true;
      close.current();
    };
    window.addEventListener("popstate", onPop);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("popstate", onPop);
      if (!popped && history.state?.ptSheet === key) {
        // A menu can close and open an editor in the same React commit. Let the
        // next layer reuse this entry instead of sending Back into that editor.
        pendingDismiss = { key, timer: window.setTimeout(() => {
          if (history.state?.ptSheet === key) history.back();
          if (pendingDismiss?.key === key) pendingDismiss = undefined;
        }, 0) };
      }
    };
  }, [open]);
}
