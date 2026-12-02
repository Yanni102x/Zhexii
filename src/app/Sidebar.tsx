import { displayListName, t } from '@/lib/i18n';
import { useEffect, useRef, useState } from 'react';
import { Icon, type IconName } from '@/components/Icon';
import { AppIcon } from '@/components/AppIcon';
import { Button, Dialog, Field, IconButton, MenuButton, MenuList, Popover } from '@/components/ui';
import { cn } from '@/lib/cn';
import { countsOf } from '@/data/selectors';
import { useToday } from '@/hooks/useToday';
import type { ListGroup, TaskList } from '@/data/types';
import { dragBus } from './dragBus';
import { ListDialog } from './ListDialog';
import {
  createGroup,
  deleteGroup,
  deleteList,
  addToMyDay,
  markImportant,
  moveGroup,
  openSearch,
  showToast,
  setView,
  startRenameList,
  themeMode,
  setTheme,
  moveList,
  moveTaskToListEnd,
  updateGroup,
  updateList,
  useAppState,
} from '@/data/store';

export function Sidebar({ onOpenSettings }: { onOpenSettings: () => void }) {
  const state = useAppState();
  useToday();
  const counts = countsOf(state);
  const [creating, setCreating] = useState<null | 'list' | 'group'>(null);
  const [draft, setDraft] = useState('');
  const [renamingGroup, setRenamingGroup] = useState<ListGroup | null>(null);
  const [groupOver, setGroupOver] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  // Ctrl+F / 「/」由 App 派发过来，这里真正把它聚焦
  useEffect(() => {
    const focus = () => {
      searchRef.current?.focus();
      searchRef.current?.select();
    };
    window.addEventListener('pt:focus-search', focus);
    return () => window.removeEventListener('pt:focus-search', focus);
  }, []);
  const addBtn = useRef<HTMLButtonElement>(null);
  const [addOpen, setAddOpen] = useState(false);

  const ungrouped = state.lists
    .filter((l) => !l.groupId)
    .sort((a, b) => a.sortOrder - b.sortOrder);
  const groups = [...state.groups].sort((a, b) => a.sortOrder - b.sortOrder);

  const activeListId = state.view.kind === 'list' ? state.view.listId : null;

  function submitNewGroup() {
    const name = draft.trim();
    if (name) createGroup(name);
    setDraft('');
    setCreating(null);
  }

  const mode = themeMode();

  return (
    <aside className="sidebar">
      <div className="search">
        <Icon name="search" size={15} className="search__icon" />
        <input
          ref={searchRef}
          className="search__input"
          placeholder={t("搜索")}
          value={state.searchQuery}
          onChange={(e) => {
            const q = e.target.value;
            openSearch(q);
            if (!q.trim()) setView({ kind: 'myday' });
          }}
        />
        {state.searchQuery && (
          <IconButton
            icon="close"
            size={12}
            label={t("清除搜索")}
            className="search__clear"
            onClick={() => {
              openSearch('');
              setView({ kind: 'myday' });
            }}
          />
        )}
      </div>

      <nav className="nav">
        <NavRow
          icon="sun"
          label={t("我的一天")}
          count={counts.myday}
          active={state.view.kind === 'myday'}
          onClick={() => setView({ kind: 'myday' })}
          onTaskDrop={(taskIds) => {
            addToMyDay(taskIds);
            showToast(t("已加入我的一天"));
          }}
        />
        <NavRow
          icon="star"
          label={t("重要")}
          count={counts.important}
          active={state.view.kind === 'important'}
          onClick={() => setView({ kind: 'important' })}
          onTaskDrop={(taskIds) => {
            markImportant(taskIds);
            showToast(t("已标记为重要"));
          }}
        />
        <NavRow
          icon="calendar"
          label={t("计划")}
          count={counts.planned}
          active={state.view.kind === 'planned'}
          onClick={() => setView({ kind: 'planned' })}
        />
      </nav>

      <div className="lists-head">
        <span className="lists-head__label">{t("清单")}</span>
        <IconButton
          ref={addBtn}
          icon="plus"
          size={16}
          label={t("新建")}
          active={addOpen}
          onClick={() => setAddOpen((v) => !v)}
        />
        {addOpen && (
          <Popover anchor={addBtn.current} align="end" onClose={() => setAddOpen(false)} width={168}>
            <MenuList
              onDone={() => setAddOpen(false)}
              items={[
                { key: 'list', label: t("新建清单"), icon: 'list', onSelect: () => setCreating('list') },
                { key: 'group', label: t("新建分组"), icon: 'folder', onSelect: () => setCreating('group') },
              ]}
            />
          </Popover>
        )}
      </div>

      <div className="lists">
        {ungrouped.map((list) => (
          <ListRow
            key={list.id}
            list={list}
            count={counts.byList[list.id] ?? 0}
            active={activeListId === list.id}
            editing={state.editingListId === list.id}
            siblings={ungrouped}
            groupId={null}
          />
        ))}

        {groups.map((group) => {
          const children = state.lists
            .filter((l) => l.groupId === group.id)
            .sort((a, b) => a.sortOrder - b.sortOrder);
          return (
            <div key={group.id} className={cn('group', groupOver === group.id && 'is-drop-target')}>
              <div
                className="group__head-wrap"
                draggable
                onDragStart={(event) => {
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/plain', group.id);
                  dragBus.groupId = group.id;
                }}
                onDragEnd={() => {
                  dragBus.groupId = null;
                }}
                onDragOver={(event) => {
                  if (!dragBus.groupId || dragBus.groupId === group.id) return;
                  event.preventDefault();
                  setGroupOver(group.id);
                }}
                onDragLeave={() => setGroupOver((prev) => (prev === group.id ? null : prev))}
                onDrop={(event) => {
                  event.preventDefault();
                  setGroupOver(null);
                  const moving = dragBus.groupId;
                  if (!moving || moving === group.id) return;
                  const remaining = groups.filter((g) => g.id !== moving).map((g) => g.id);
                  const index = remaining.indexOf(group.id);
                  moveGroup(moving, remaining[index - 1] ?? null, remaining[index] ?? null);
                  dragBus.groupId = null;
                }}
              >
                <button
                  type="button"
                  className="group__head"
                  onClick={() => updateGroup(group.id, { collapsed: !group.collapsed })}
                >
                  <Icon name={group.collapsed ? 'chevronRight' : 'chevronDown'} size={13} />
                  <span className="group__name">{group.name}</span>
                  <span className="group__count">{children.length}</span>
                </button>
                <MenuButton
                  label={t("分组操作")}
                  size={15}
                  buttonClassName="group__menu"
                  items={[
                    {
                      key: 'rename',
                      label: t("重命名分组"),
                      icon: 'pencil',
                      onSelect: () => setRenamingGroup(group),
                    },
                    {
                      key: 'delete',
                      label: t("删除分组"),
                      icon: 'trash',
                      danger: true,
                      onSelect: () => deleteGroup(group.id),
                    },
                  ]}
                />
              </div>
              {!group.collapsed &&
                children.map((list) => (
                  <ListRow
                    key={list.id}
                    list={list}
                    count={counts.byList[list.id] ?? 0}
                    active={activeListId === list.id}
                    editing={state.editingListId === list.id}
                    nested
                    siblings={children}
                    groupId={group.id}
                  />
                ))}
            </div>
          );
        })}

        {creating === 'group' && (
          <div className="list-row list-row--creating">
            <span className="list-row__emoji">
              <Icon name="folder" size={16} />
            </span>
            <input
              className="list-row__input"
              autoFocus
              placeholder={t("分组名称")}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={submitNewGroup}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter') {
                  submitNewGroup();
                }
                if (e.key === 'Escape') {
                  setDraft('');
                  setCreating(null);
                }
              }}
            />
          </div>
        )}
      </div>

      <div className="sidebar__foot">
        <button type="button" className="foot-btn" onClick={onOpenSettings}>
          <Icon name="sliders" size={16} />{t("设置")}</button>
        <IconButton
          icon={mode === 'dark' ? 'sun' : 'moon'}
          size={16}
          label={mode === 'dark' ? t("切换到浅色") : t("切换到深色")}
          onClick={() => setTheme(mode === 'dark' ? 'light' : 'dark')}
        />
        <span className="foot-brand" role="img" aria-label={t("褶隙")} title={t("褶隙")}>
          <AppIcon size={24} />
        </span>
      </div>

      {creating === 'list' && <ListDialog onClose={() => setCreating(null)} />}

      {renamingGroup && (
        <GroupRenameDialog
          group={renamingGroup}
          onClose={() => setRenamingGroup(null)}
        />
      )}
    </aside>
  );
}

function GroupRenameDialog({ group, onClose }: { group: ListGroup; onClose: () => void }) {
  const [name, setName] = useState(group.name);
  return (
    <Dialog
      open
      title={t("重命名分组")}
      width={360}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>{t("取消")}</Button>
          <Button
            variant="primary"
            onClick={() => {
              if (name.trim()) updateGroup(group.id, { name: name.trim() });
              onClose();
            }}
          >{t("保存")}</Button>
        </>
      }
    >
      <Field label={t("分组名称")}>
        <input
          className="input"
          value={name}
          autoFocus
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter' && name.trim()) {
              updateGroup(group.id, { name: name.trim() });
              onClose();
            }
          }}
        />
      </Field>
    </Dialog>
  );
}

function NavRow({
  icon,
  label,
  count,
  active,
  onClick,
  onTaskDrop,
}: {
  icon: IconName;
  label: string;
  count: number;
  active: boolean;
  onClick: () => void;
  /** 传入后这一行就变成任务的放置目标 */
  onTaskDrop?: (taskIds: string[]) => void;
}) {
  const [over, setOver] = useState(false);
  return (
    <button
      type="button"
      className={cn('nav-row', active && 'is-active', over && 'is-drop-target')}
      onClick={onClick}
      onDragOver={(event) => {
        if (!onTaskDrop || !dragBus.taskId) return;
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(event) => {
        if (!onTaskDrop || !dragBus.taskId) return;
        event.preventDefault();
        event.stopPropagation();
        onTaskDrop(dragBus.taskIds.length ? [...dragBus.taskIds] : [dragBus.taskId]);
        dragBus.taskId = null;
        dragBus.taskIds = [];
        setOver(false);
      }}
    >
      <Icon name={icon} size={17} solid={icon === 'star' && active} />
      <span className="nav-row__label">{label}</span>
      {count > 0 && <span className="nav-row__count tnum">{count}</span>}
    </button>
  );
}

function ListRow({
  list,
  count,
  active,
  editing,
  nested,
  siblings,
  groupId,
}: {
  list: TaskList;
  count: number;
  active: boolean;
  editing: boolean;
  nested?: boolean;
  siblings: TaskList[];
  groupId: string | null;
}) {
  const [draft, setDraft] = useState(list.name);
  const [over, setOver] = useState(false);
  const [edge, setEdge] = useState<'before' | 'after' | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) {
      setDraft(list.name);
      requestAnimationFrame(() => inputRef.current?.select());
    }
  }, [editing, list.name]);

  function commit() {
    const name = draft.trim();
    if (name) updateList(list.id, { name });
    startRenameList(null);
  }

  return (
    <div
      className={cn(
        'list-row',
        active && 'is-active',
        nested && 'list-row--nested',
        over && 'is-drop-target',
        edge === 'before' && 'drop-before',
        edge === 'after' && 'drop-after',
      )}
      data-list-id={list.id}
      draggable={!editing}
      onClick={() => setView({ kind: 'list', listId: list.id })}
      role="button"
      tabIndex={0}
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', list.id);
        dragBus.listId = list.id;
      }}
      onDragEnd={() => {
        dragBus.listId = null;
        setEdge(null);
        setOver(false);
      }}
      onDragOver={(event) => {
        if (dragBus.taskId) {
          event.preventDefault();
          setOver(true);
          return;
        }
        if (!dragBus.listId || dragBus.listId === list.id) return;
        event.preventDefault();
        const rect = event.currentTarget.getBoundingClientRect();
        setEdge(event.clientY > rect.top + rect.height / 2 ? 'after' : 'before');
      }}
      onDragLeave={() => {
        setOver(false);
        setEdge(null);
      }}
      onDrop={(event) => {
        event.preventDefault();
        if (dragBus.taskId) {
          event.stopPropagation();
          const ids = dragBus.taskIds.length ? [...dragBus.taskIds] : [dragBus.taskId];
          for (const id of ids) moveTaskToListEnd(id, list.id);
          dragBus.taskId = null;
          dragBus.taskIds = [];
          setOver(false);
          return;
        }
        const moving = dragBus.listId;
        if (!moving || moving === list.id || !edge) return;
        const remaining = siblings.filter((item) => item.id !== moving).map((item) => item.id);
        const index = remaining.indexOf(list.id);
        const insertAt = edge === 'before' ? index : index + 1;
        const prevId = insertAt > 0 ? remaining[insertAt - 1] : null;
        const nextId = insertAt < remaining.length ? remaining[insertAt] : null;
        moveList(moving, groupId, prevId, nextId);
        dragBus.listId = null;
        setEdge(null);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') setView({ kind: 'list', listId: list.id });
      }}
    >
      <span className="list-row__emoji">
        {list.emoji ? (
          <span className="list-row__emoji-glyph">{list.emoji}</span>
        ) : (
          <Icon name="list" size={16} />
        )}
        <span className="list-row__dot" style={{ background: `var(--list-${list.color})` }} />
      </span>

      {editing ? (
        <input
          ref={inputRef}
          className="list-row__input"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            e.stopPropagation();
            if (e.key === 'Enter') commit();
            if (e.key === 'Escape') startRenameList(null);
          }}
        />
      ) : (
        <>
          <span className="list-row__name">{displayListName(list)}</span>
          <span className="list-row__count tnum">{count > 0 ? count : ''}</span>
          <span className="list-row__actions">
            <MenuButton
              label={t("清单操作")}
              size={16}
              buttonClassName="list-row__menu"
              items={[
                {
                  key: 'rename',
                  label: t("重命名清单"),
                  icon: 'pencil',
                  onSelect: () => startRenameList(list.id),
                },
                {
                  key: 'delete',
                  label: t("删除清单"),
                  icon: 'trash',
                  danger: true,
                  disabled: list.isDefault,
                  onSelect: () => deleteList(list.id),
                },
              ]}
            />
          </span>
        </>
      )}
    </div>
  );
}
