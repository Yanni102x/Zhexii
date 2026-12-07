import { invoke } from '@tauri-apps/api/core';
import type { Task } from './types';

export const DEFAULT_COMBO = 'Ctrl+Alt+N';

/** 请求原生层隐藏快速捕获窗；只改变窗口可见性，不丢弃或保存输入内容。 */
export async function captureHide(): Promise<void> {
  await invoke('capture_hide');
}

/** 提交带幂等 ID 的捕获请求，等待后端事务返回已保存任务后再由调用方关闭窗口。 */
export async function createCapturedTask(input: { id: string; listId: string; text: string; myDay: boolean }): Promise<Task> {
  return invoke<Task>('capture_create', input);
}

export interface CaptureInfo {
  combo: string;
  enabled: boolean;
  registered: boolean;
  error: string;
  notice: string;
  otherInstances: number;
}

/** 保存并应用全局捕获快捷键配置，返回原生注册结果供界面如实提示。 */
export async function applyCaptureConfig(combo: string, enabled: boolean): Promise<CaptureInfo> {
  return invoke<CaptureInfo>('capture_config', { combo, enabled });
}

/** 读取快捷键偏好及当前进程的注册状态，不触发重新注册。 */
export async function readCaptureConfig(): Promise<CaptureInfo> {
  return invoke<CaptureInfo>('capture_info');
}
