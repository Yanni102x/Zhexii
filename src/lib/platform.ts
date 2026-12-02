/** Native storage is shared by desktop and Android; window integrations are desktop-only. */
export function isNative(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function isAndroid(): boolean {
  return typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);
}

export function isMobileNative(): boolean {
  return isNative() && isAndroid();
}

export function isDesktop(): boolean {
  return isNative() && !isAndroid();
}
