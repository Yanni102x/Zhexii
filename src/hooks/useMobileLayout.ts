import { useEffect, useLayoutEffect, useState } from "react";
import { isMobileNative } from "@/lib/platform";

export function useMobileLayout() {
  const [mobile, setMobile] = useState(
    () => isMobileNative() || window.matchMedia("(max-width: 760px)").matches,
  );
  useEffect(() => {
    const media = window.matchMedia("(max-width: 760px)");
    const update = () => setMobile(isMobileNative() || media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  useLayoutEffect(() => {
    document.documentElement.dataset.layout = mobile ? "mobile" : "desktop";
  }, [mobile]);
  useEffect(() => {
    if (!mobile) return;
    const viewport = window.visualViewport;
    const update = () => {
      document.documentElement.style.setProperty(
        "--visible-height",
        `${viewport?.height ?? window.innerHeight}px`,
      );
    };
    update();
    viewport?.addEventListener("resize", update);
    return () => {
      viewport?.removeEventListener("resize", update);
      document.documentElement.style.removeProperty("--visible-height");
    };
  }, [mobile]);
  return mobile;
}
