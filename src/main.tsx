import { BrowserGate } from './pwa/BrowserGate';
import { isNative } from './lib/platform';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { App } from './app/App';
import { CaptureApp } from './capture/CaptureApp';
import './styles/tokens.css';
import './styles/base.css';
import './styles/app.css';
import './styles/capture.css';
import './styles/mobile.css';
import './styles/pwa.css';
import { startPwa } from './pwa/client';

const container = document.getElementById('root');
if (!container) throw new Error('缺少 #root');

/** 桌面端有多个窗口，靠 label 区分主界面与快速捕获窗 */
function windowLabel(): string {
  try {
    if ('__TAURI_INTERNALS__' in window) return getCurrentWindow().label;
  } catch {
    /* 浏览器里没有窗口概念 */
  }
  return 'main';
}

const label = windowLabel();
document.documentElement.dataset.window = label;

createRoot(container).render(
  <StrictMode>{label === 'capture' ? <CaptureApp /> : isNative() ? <App /> : <BrowserGate><App /></BrowserGate>}</StrictMode>,
);

startPwa();
