import { invoke } from '@tauri-apps/api/core';
import type { Task } from './types';

export const DEFAULT_COMBO = 'Ctrl+Alt+N';

export async function captureOpen(): Promise<void> {
  await invoke('capture_open');
}

export async function captureHide(): Promise<void> {
  await invoke('capture_hide');
}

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

export async function applyCaptureConfig(combo: string, enabled: boolean): Promise<CaptureInfo> {
  return invoke<CaptureInfo>('capture_config', { combo, enabled });
}

export async function readCaptureConfig(): Promise<CaptureInfo> {
  return invoke<CaptureInfo>('capture_info');
}
