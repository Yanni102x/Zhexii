import { t } from '@/lib/i18n';
import { ShortcutRecorder } from '@/components/ShortcutRecorder';
import { setSetting, useAppState } from '@/data/store';
import { FIXED_KEYS, KEY_LABELS, parseKeys, type KeyAction } from '@/lib/keys';

/** 设置 → 快捷键：三条可改的走存储，其余只展示 */
export function ShortcutSettings() {
  const state = useAppState();
  const keys = parseKeys(state.settings['keys']);

  /** 合并指定动作的新快捷键并写入应用内快捷键设置。 */
  function update(action: KeyAction, combo: string) {
    void setSetting('keys', JSON.stringify({ ...keys, [action]: combo }));
  }

  return (
    <div className="keyset">
      {KEY_LABELS.map(/* 展示可修改的快捷键及录制入口 */ (item) => (
        <div className="setting-row" key={item.action}>
          <div>
            <div className="setting-row__label">{item.label}</div>
            <div className="setting-row__hint">{item.hint}</div>
          </div>
          <ShortcutRecorder
            value={keys[item.action]}
            onChange={/* 保存此动作录制得到的快捷键 */ (combo) => update(item.action, combo)}
            allowBare={item.action === 'deleteTask'}
          />
        </div>
      ))}

      <div className="keyset__fixed-title">{t("固定快捷键")}</div>
      <ul className="keys">
        {FIXED_KEYS.map(/* 展示不可修改的固定快捷键及用途 */ ([key, label]) => (
          <li key={key} className="keys__row">
            <kbd className="kbd">{t(key)}</kbd>
            <span>{t(label)}</span>
          </li>
        ))}
      </ul>
      <p className="sync__hint">{t("改完之后立刻生效。如果某个组合按下去没反应，多半是它被系统或别的程序先截走了（比如 Alt+Tab、Win 开头的那批）。")}</p>
    </div>
  );
}
