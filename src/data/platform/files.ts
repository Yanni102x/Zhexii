import { emit } from '@tauri-apps/api/event';

/** Platform effects only; persistence, encryption and user feedback stay in actions. */
/** 调用允许多选的系统文件选择器，将路径数组、单路径或取消结果统一为数组。 */
export async function pickAttachmentPaths(title: string): Promise<string[]> {
  const { open } = await import('@tauri-apps/plugin-dialog');
  const picked = await open({ multiple: true, title, directory: false });
  return Array.isArray(picked) ? picked : picked ? [picked] : [];
}

/** 创建临时 JSON 下载链接并在触发下载后延迟释放 URL。 */
export function downloadJson(json: string, filename: string) {
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  try {
    anchor.href = url;
    anchor.download = filename;
    document.body.append(anchor);
    anchor.click();
  } finally {
    anchor.remove();
    setTimeout(/* 延迟释放下载用的对象 URL。 */ () => URL.revokeObjectURL(url), 60_000);
  }
}

/** 通知界面提交当前尚未刷新的字段。 */
export function flushFields() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('pt:flush-fields'));
}

/** 在浏览器环境中移除当前 HTML 字段焦点。 */
export function blurActiveField() {
  if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
}

/** 向 Tauri 发送语言变更事件。 */
export function notifyLanguageChanged(language: string): Promise<void> {
  return emit('pt:language-changed', language);
}
