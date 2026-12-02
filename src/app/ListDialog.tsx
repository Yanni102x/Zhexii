import { t } from '@/lib/i18n';
import { useState, type KeyboardEvent } from 'react';
import { Icon } from '@/components/Icon';
import { Button, Dialog, Field } from '@/components/ui';
import { LIST_EMOJI_GROUPS } from '@/data/listEmojis';
import { createList, setView, updateList } from '@/data/store';
import { LIST_COLORS, LIST_COLOR_HEX, type TaskList } from '@/data/types';
import { cn } from '@/lib/cn';

/** 新建和编辑清单共用同一套名称、图标和颜色选项。 */
export function ListDialog({ list, onClose, onSaved }: { list?: TaskList; onClose: () => void; onSaved?: (list: TaskList) => void }) {
  const [name, setName] = useState(list?.name ?? '');
  const [emoji, setEmoji] = useState(list?.emoji ?? '');
  const [color, setColor] = useState(list?.color ?? 'slate');

  function save() {
    const nextName = name.trim() || list?.name;
    if (!nextName) return;
    const values = { name: nextName, emoji: emoji.trim(), color };
    let saved: TaskList;
    if (list) {
      updateList(list.id, values);
      saved = { ...list, ...values };
    } else {
      const created = createList(nextName, values);
      setView({ kind: 'list', listId: created.id });
      saved = created;
    }
    onClose();
    onSaved?.(saved);
  }

  function handleInputKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      save();
    }
  }

  return (
    <Dialog
      open
      title={list ? t("清单设置") : t("新建清单")}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" onClick={save} disabled={!list && !name.trim()}>
            {list ? t("保存") : t("创建")}
          </Button>
        </>
      }
    >
      <div className="stack">
        <Field label={t("名称")}>
          <input
            className="input"
            aria-label={t("清单名称")}
            placeholder={t("清单名称")}
            value={name}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={handleInputKeyDown}
            autoFocus
          />
        </Field>
        <Field label={t("图标")} hint={t("可选择下方 emoji 或自定义输入，留空则使用默认列表图标")}>
          <input
            className="input"
            aria-label={t("自定义清单图标")}
            value={emoji}
            onChange={(event) => setEmoji(event.target.value)}
            onKeyDown={handleInputKeyDown}
            maxLength={16}
          />
          <div className="list-emoji-groups" role="group" aria-label={t("备选清单图标")}>
            {LIST_EMOJI_GROUPS.map((group) => (
              <div key={group.label} role="group" aria-label={t(group.label)}>
                <div className="list-emoji-groups__label">{t(group.label)}</div>
                <div className="list-emoji-picker">
                  {group.items.map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      className={cn('list-emoji-picker__option', emoji.trim() === value && 'is-active')}
                      aria-label={t("{0}图标", [t(label)])}
                      aria-pressed={emoji.trim() === value}
                      title={t(label)}
                      onClick={() => setEmoji(value)}
                    >
                      {value}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
          <Button
            variant="ghost"
            size="sm"
            icon="list"
            className="list-emoji-picker__default"
            aria-pressed={!emoji.trim()}
            onClick={() => setEmoji('')}
          >{t("使用默认图标")}</Button>
        </Field>
        <Field label={t("颜色")}>
          <div className="swatches">
            {LIST_COLORS.map((value) => (
              <button
                key={value}
                type="button"
                className={cn('swatch', color === value && 'is-active')}
                style={{ background: LIST_COLOR_HEX[value] }}
                aria-label={value}
                aria-pressed={color === value}
                onClick={() => setColor(value)}
              >
                {color === value && <Icon name="check" size={13} weight={2.4} />}
              </button>
            ))}
          </div>
        </Field>
      </div>
    </Dialog>
  );
}
