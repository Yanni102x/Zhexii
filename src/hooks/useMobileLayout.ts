import { useEffect, useLayoutEffect, useState } from "react";
import { isMobileNative } from "@/lib/platform";

/** 根据原生平台或窄屏媒体查询选择移动布局，并维护移动端可见视口高度。 */
export function useMobileLayout() {
  const [mobile, setMobile] = useState(
    /* 原生移动端始终使用移动布局，其他平台按初始窗口宽度判断。 */ () => isMobileNative() || window.matchMedia("(max-width: 760px)").matches,
  );
  useEffect(/* 监听宽度媒体查询变化，并在卸载时移除监听。 */ () => {
    const media = window.matchMedia("(max-width: 760px)");
    /** 重新结合平台标记和媒体查询结果计算布局模式。 */
    const update = () => setMobile(isMobileNative() || media.matches);
    media.addEventListener("change", update);
    return /* 移除媒体查询变化监听。 */ () => media.removeEventListener("change", update);
  }, []);
  useLayoutEffect(/* 在布局绘制前同步根元素的布局标记。 */ () => {
    document.documentElement.dataset.layout = mobile ? "mobile" : "desktop";
  }, [mobile]);
  useEffect(/* 移动布局下更新可见高度变量，并监听软键盘等导致的可视视口尺寸变化。 */ () => {
    if (!mobile) return;
    const viewport = window.visualViewport;
    /** 使用可视视口高度或窗口高度更新移动布局 CSS 变量。 */
    const update = () => {
      document.documentElement.style.setProperty(
        "--visible-height",
        `${viewport?.height ?? window.innerHeight}px`,
      );
    };
    update();
    viewport?.addEventListener("resize", update);
    return /* 移除视口尺寸监听并清除可见高度变量。 */ () => {
      viewport?.removeEventListener("resize", update);
      document.documentElement.style.removeProperty("--visible-height");
    };
  }, [mobile]);
  return mobile;
}
