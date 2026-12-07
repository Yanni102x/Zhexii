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

  /** 未提交时读取清单和语言，保留有效的原清单选择，重置捕获输入和请求状态并安排聚焦。 */
  async function load() {
    if (submitting.current) return;
    try {
      const data = await backend.bootstrap();
      setLanguage(data.settings.language);
      setLists(data.lists);
      setListId(/* 保留仍存在的清单选择，否则选择默认或首个清单。 */ (prev) => data.lists.some(/* 检查上次选择的清单是否仍在新读取的清单中。 */ (list) => list.id === prev) ? prev : defaultListId(data.lists));
      setText('');
      setMyDay(false);
      setError(null);
      setSuccess(null);
      saved.current = false;
      request.current = null;
      requestAnimationFrame(/* 在下一帧将焦点移到捕获输入框。 */ () => area.current?.focus());
    } catch (e) {
      setError(String(e));
    }
  }

  useEffect(/* 首次挂载时读取捕获窗口所需数据。 */ () => {
    void load();
  }, []);

  useEffect(/* 订阅捕获窗口唤起事件，处理异步监听就绪与卸载的竞态。 */ () => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen('pt:capture-show', /* 捕获窗口再次显示时重新加载清单和输入状态。 */ () => void load())
      .then(/* 若已卸载则立即取消新监听，否则保存取消函数。 */ (fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(/* 忽略捕获显示事件订阅失败。 */ () => undefined);
    return /* 标记已卸载并取消捕获显示事件监听。 */ () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const lines = text.split('\n');
  const title = (lines[0] ?? '').trim();
  const multi = lines.length > 1 && lines.slice(1).some(/* 判断标题之后的行是否包含非空备注内容。 */ (l) => l.trim());

  /** 校验输入并防止并发或已成功后的重复提交；相同草稿复用请求标识，保存成功后尝试隐藏窗口。 */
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
      const listName = displayListName(lists.find(/* 查找本次保存的目标清单以显示成功提示。 */ (list) => list.id === listId));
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
        onChange={/* 输入变化时清除已保存标记与成功提示，并保留新的捕获文本。 */ (e) => { saved.current = false; setSuccess(null); setText(e.target.value); }}
        disabled={busy}
        onKeyDown={/* 忽略输入法组合按键；普通回车提交，Shift 回车保留换行，Esc 请求隐藏窗口。 */ (e) => {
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
          onChange={/* 更新捕获任务的目标清单。 */ (e) => setListId(e.target.value)}
          disabled={busy}
          aria-label={t("清单")}
        >
          {lists.map(/* 为每个清单生成带可选表情的本地化选项。 */ (list) => (
            <option key={list.id} value={list.id}>
              {list.emoji ? `${list.emoji} ${displayListName(list)}` : displayListName(list)}
            </option>
          ))}
        </select>

        <label className="capture__check">
          <input type="checkbox" checked={myDay} disabled={busy} onChange={/* 更新捕获任务是否加入我的一天。 */ (e) => setMyDay(e.target.checked)} />{t("加到「我的一天」")}</label>

        <span className="capture__meta">{multi ? t("{0} 行 · 第一行作标题", [lines.length]) : ''}</span>

        <button
          type="button"
          className="btn btn--primary btn--sm"
          onClick={/* 点击保存按钮时启动捕获任务提交流程。 */ () => void submit()}
          disabled={!title || busy || !listId}
        >
          {busy ? t("保存中…") : t("保存")}
        </button>
      </div>
    </div>
  );
}

/** 优先返回默认清单标识，否则使用首个清单，无清单时返回空串。 */
function defaultListId(lists: TaskList[]): string {
  return lists.find(/* 查找标记为默认的清单。 */ (l) => l.isDefault)?.id ?? lists[0]?.id ?? '';
}
