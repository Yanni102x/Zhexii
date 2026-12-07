/** Native storage is shared by desktop and Android; window integrations are desktop-only. */
/** 通过窗口中的 Tauri 内部标记识别原生容器，不区分桌面与 Android。 */
export function isNative(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** 通过用户代理中的 Android 标记判断平台；没有 navigator 时返回假。 */
export function isAndroid(): boolean {
  return typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);
}

/** 仅将运行于 Android 的原生容器识别为移动原生端。 */
export function isMobileNative(): boolean {
  return isNative() && isAndroid();
}

/** 将非 Android 的原生容器识别为桌面端。 */
export function isDesktop(): boolean {
  return isNative() && !isAndroid();
}

/** Windows-only desktop integrations: direct notifications and the system tray. */
/** 在桌面原生容器中进一步检查 Windows 用户代理标记。 */
export function isWindowsDesktop(): boolean {
  return isDesktop() && typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent);
}
