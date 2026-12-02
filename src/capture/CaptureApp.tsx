import { displayListName, setLanguage, systemMessage, t } from '@/lib/i18n';
import { useLanguage } from '@/hooks/useLanguage';
import { useEffect, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { AppIcon } from '@/components/AppIcon';
import { backend } from '@/data/store';
import { captureHide, createCapturedTask } from '@/data/capture';
import type { TaskList } from '@/data/types';
import { uid } from '@/lib/id';

/**
 * 快速捕获窗：全局快捷键唤起，粘一段文本回车变任务。
 * 第一行当标题，其余行进备注 —— 所以「复制一封邮件 → 粘贴 → 回车」就行。
 */
export function CaptureApp() {
  useLanguage(true);
  const [text, setText] = useState('');
  const [lists, setLists] = useState<TaskList[]>([]);
  const [listId, setListId] = useState('');
  const [myDay, setMyDay] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const submitting = useRef(false);
  const request = useRef<{ key: string; id: string } | null>(null);
  const saved = useRef(false);
  const [success, setSuccess] = useState<string | null>(null);

  async function load() {
    if (submitting.current) return;
    try {
      const data = await backend.bootstrap();
      setLanguage(data.settings.language);
      setLists(data.lists);
      setListId((prev) => data.lists.some((list) => list.id === prev) ? prev : defaultListId(data.lists));
      setText('');
      setMyDay(false);
      setError(null);
      setSuccess(null);
      saved.current = false;
      request.current = null;
      requestAnimationFrame(() => area.current?.focus());
    } catch (e) {
      setError(String(e));
    }
  }

  useEffect(() => {
    void load();
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen('pt:capture-show', () => void load())
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const lines = text.split('\n');
  const title = (lines[0] ?? '').trim();
  const multi = lines.length > 1 && lines.slice(1).some((l) => l.trim());

  async function submit() {
    if (submitting.current || saved.current || !title || !listId) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    const key = JSON.stringify([text, listId, myDay]);
    if (request.current?.key !== key) request.current = { key, id: uid() };
    try {
      await createCapturedTask({ id: request.current.id, listId, text, myDay });
      saved.current = true;
      const listName = displayListName(lists.find((list) => list.id === listId));
      setSuccess(t("已保存到「{0}」", [listName]));
      setText('');
      try {
        await captureHide();
      } catch {
        setError(t("任务已保存，窗口未能自动关闭；按 Esc 关闭即可，请勿重复提交。"));
      }
    } catch (e) {
      setError(t("未能保存任务：{0}。内容已保留，可以重试。", [systemMessage(e)]));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="capture">
      <div className="capture__head" data-tauri-drag-region>
        <AppIcon className="capture__mark" size={20} />
        <span className="capture__title">{t("快速捕获")}</span>
        <span className="capture__hint">{t("Enter 保存 · Shift+Enter 换行 · Esc 关闭")}</span>
      </div>

      <textarea
        ref={area}
        className="capture__input"
        rows={3}
        placeholder={t("要做什么？也可以直接粘一段文字：第一行当标题，其余进备注")}
        value={text}
        onChange={(e) => { saved.current = false; setSuccess(null); setText(e.target.value); }}
        disabled={busy}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            void submit();
          }
          if (e.key === 'Escape') {
            e.preventDefault();
            void captureHide();
          }
        }}
      />

      {success && <p className="capture__success" role="status">{success}</p>}
      {error && <p className="capture__error" role="alert">{systemMessage(error)}</p>}

      <div className="capture__bar">
        <select
          className="capture__select"
          value={listId}
          onChange={(e) => setListId(e.target.value)}
          disabled={busy}
          aria-label={t("清单")}
        >
          {lists.map((list) => (
            <option key={list.id} value={list.id}>
              {list.emoji ? `${list.emoji} ${displayListName(list)}` : displayListName(list)}
            </option>
          ))}
        </select>

        <label className="capture__check">
          <input type="checkbox" checked={myDay} disabled={busy} onChange={(e) => setMyDay(e.target.checked)} />{t("加到「我的一天」")}</label>

        <span className="capture__meta">{multi ? t("{0} 行 · 第一行作标题", [lines.length]) : ''}</span>

        <button
          type="button"
          className="btn btn--primary btn--sm"
          onClick={() => void submit()}
          disabled={!title || busy || !listId}
        >
          {busy ? t("保存中…") : t("保存")}
        </button>
      </div>
    </div>
  );
}

function defaultListId(lists: TaskList[]): string {
  return lists.find((l) => l.isDefault)?.id ?? lists[0]?.id ?? '';
}
