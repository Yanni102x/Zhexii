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

/** 展示搜索、智能视图与分组清单，承接任务归类及分组、清单拖动排序。 */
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
  useEffect(/* 接收全局搜索快捷键派发的聚焦事件，并在卸载时解除监听。 */ () => {
    /** 聚焦搜索框并选中已有查询，便于直接替换关键词。 */
    const focus = () => {
      searchRef.current?.focus();
      searchRef.current?.select();
    };
    window.addEventListener('pt:focus-search', focus);
    return /* 侧栏卸载时解除搜索框的聚焦监听。 */ () => window.removeEventListener('pt:focus-search', focus);
  }, []);
  const addBtn = useRef<HTMLButtonElement>(null);
  const [addOpen, setAddOpen] = useState(false);

  const ungrouped = state.lists
    .filter(/* 只显示未加入分组的顶层清单。 */ (l) => !l.groupId)
    .sort(/* 按清单保存的顺序排列顶层清单。 */ (a, b) => a.sortOrder - b.sortOrder);
  const groups = [...state.groups].sort(/* 按分组保存的顺序排列侧栏分组。 */ (a, b) => a.sortOrder - b.sortOrder);

  const activeListId = state.view.kind === 'list' ? state.view.listId : null;

  /** 非空分组名提交创建后清空草稿并退出新建状态，空白输入只退出。 */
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
          onChange={/* 更新搜索查询；输入清空时返回我的一天。 */ (e) => {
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
            onClick={/* 清除搜索查询并返回我的一天视图。 */ () => {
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
          onClick={/* 切换到我的一天任务视图。 */ () => setView({ kind: 'myday' })}
          onTaskDrop={/* 将拖入的单个或整组选中任务加入我的一天，并显示反馈。 */ (taskIds) => {
            addToMyDay(taskIds);
            showToast(t("已加入我的一天"));
          }}
        />
        <NavRow
          icon="star"
          label={t("重要")}
          count={counts.important}
          active={state.view.kind === 'important'}
          onClick={/* 切换到重要任务视图。 */ () => setView({ kind: 'important' })}
          onTaskDrop={/* 为拖入任务批量添加重要标记，并显示反馈。 */ (taskIds) => {
            markImportant(taskIds);
            showToast(t("已标记为重要"));
          }}
        />
        <NavRow
          icon="calendar"
          label={t("计划")}
          count={counts.planned}
          active={state.view.kind === 'planned'}
          onClick={/* 切换到按日期分桶的计划视图。 */ () => setView({ kind: 'planned' })}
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
          onClick={/* 切换新建清单或分组的选择菜单。 */ () => setAddOpen(/* 反转新建菜单当前的展开状态。 */ (v) => !v)}
        />
        {addOpen && (
          <Popover anchor={addBtn.current} align="end" onClose={/* 新建浮层关闭时复位菜单状态。 */ () => setAddOpen(false)} width={168}>
            <MenuList
              onDone={/* 选完新建类型后收起菜单。 */ () => setAddOpen(false)}
              items={[
                { key: 'list', label: t("新建清单"), icon: 'list', onSelect: /* 打开新建清单对话框。 */ () => setCreating('list') },
                { key: 'group', label: t("新建分组"), icon: 'folder', onSelect: /* 在侧栏显示分组名称输入框。 */ () => setCreating('group') },
              ]}
            />
          </Popover>
        )}
      </div>

      <div className="lists">
        {ungrouped.map(/* 渲染顶层清单行并传入同层清单，供拖动计算相邻位置。 */ (list) => (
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

        {groups.map(/* 渲染分组标题、操作菜单及展开后的子清单。 */ (group) => {
          const children = state.lists
            .filter(/* 只取属于当前分组的清单。 */ (l) => l.groupId === group.id)
            .sort(/* 按保存顺序排列当前分组的子清单。 */ (a, b) => a.sortOrder - b.sortOrder);
          return (
            <div key={group.id} className={cn('group', groupOver === group.id && 'is-drop-target')}>
              <div
                className="group__head-wrap"
                draggable
                onDragStart={/* 把当前分组标识写入拖动载荷和总线，启动分组排序。 */ (event) => {
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/plain', group.id);
                  dragBus.groupId = group.id;
                }}
                onDragEnd={/* 分组拖动结束时清除总线中的分组源。 */ () => {
                  dragBus.groupId = null;
                }}
                onDragOver={/* 仅接受其他分组拖入，并高亮当前分组作为排序目标。 */ (event) => {
                  if (!dragBus.groupId || dragBus.groupId === group.id) return;
                  event.preventDefault();
                  setGroupOver(group.id);
                }}
                onDragLeave={/* 离开分组标题时尝试移除本分组的放置高亮。 */ () => setGroupOver(/* 仅清除本分组，保留已切换到别处分组的高亮。 */ (prev) => (prev === group.id ? null : prev))}
                onDrop={/* 将拖入分组插到当前分组之前，并清除分组拖动状态。 */ (event) => {
                  event.preventDefault();
                  setGroupOver(null);
                  const moving = dragBus.groupId;
                  if (!moving || moving === group.id) return;
                  const remaining = groups.filter(/* 排除正在移动的分组，计算目标位置的相邻分组。 */ (g) => g.id !== moving).map(/* 提取剩余分组的有序标识。 */ (g) => g.id);
                  const index = remaining.indexOf(group.id);
                  moveGroup(moving, remaining[index - 1] ?? null, remaining[index] ?? null);
                  dragBus.groupId = null;
                }}
              >
                <button
                  type="button"
                  className="group__head"
                  onClick={/* 切换当前分组的折叠状态并保存。 */ () => updateGroup(group.id, { collapsed: !group.collapsed })}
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
                      onSelect: /* 将当前分组交给重命名对话框。 */ () => setRenamingGroup(group),
                    },
                    {
                      key: 'delete',
                      label: t("删除分组"),
                      icon: 'trash',
                      danger: true,
                      onSelect: /* 删除当前分组。 */ () => deleteGroup(group.id),
                    },
                  ]}
                />
              </div>
              {!group.collapsed &&
                children.map(/* 在展开的分组下渲染子清单，并传入同组排序上下文。 */ (list) => (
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
              onChange={/* 更新新建分组的名称草稿。 */ (e) => setDraft(e.target.value)}
              onBlur={submitNewGroup}
              onKeyDown={/* 跳过输入法确认；回车创建分组，Escape 清空并退出创建。 */ (e) => {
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
          onClick={/* 根据当前主题切换到浅色或深色固定主题。 */ () => setTheme(mode === 'dark' ? 'light' : 'dark')}
        />
        <span className="foot-brand" role="img" aria-label={t("褶隙")} title={t("褶隙")}>
          <AppIcon size={24} />
        </span>
      </div>

      {creating === 'list' && <ListDialog onClose={/* 关闭新建清单对话框并退出创建状态。 */ () => setCreating(null)} />}

      {renamingGroup && (
        <GroupRenameDialog
          group={renamingGroup}
          onClose={/* 关闭分组重命名对话框并清除目标分组。 */ () => setRenamingGroup(null)}
        />
      )}
    </aside>
  );
}

/** 编辑分组名称，保存非空名称后关闭对话框。 */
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
            onClick={/* 保存修剪后的非空分组名，然后关闭对话框。 */ () => {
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
          onChange={/* 更新对话框中的分组名称草稿。 */ (e) => setName(e.target.value)}
          onKeyDown={/* 输入法确认期间不保存，回车提交非空分组名并关闭。 */ (e) => {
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

/** 展示智能视图入口，并在提供放置回调时接收单个或整组任务。 */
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
      onDragOver={/* 仅在支持任务放置且存在拖动任务时允许放下并高亮。 */ (event) => {
        if (!onTaskDrop || !dragBus.taskId) return;
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={/* 指针离开智能视图入口时清除放置高亮。 */ () => setOver(false)}
      onDrop={/* 向智能视图提交拖动任务组，阻止冒泡并清除任务拖动总线及高亮。 */ (event) => {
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

/** 展示清单计数及行内改名，支持接收任务和调整清单在分组中的位置。 */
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

  useEffect(/* 进入清单重命名时刷新草稿，等待输入框挂载后选中文本。 */ () => {
    if (editing) {
      setDraft(list.name);
      requestAnimationFrame(/* 输入框渲染后选中清单名称，便于直接替换。 */ () => inputRef.current?.select());
    }
  }, [editing, list.name]);

  /** 保存非空清单名称并结束行内重命名，空白草稿只结束编辑。 */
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
      onClick={/* 切换到该清单的任务视图。 */ () => setView({ kind: 'list', listId: list.id })}
      role="button"
      tabIndex={0}
      onDragStart={/* 将当前清单标识写入载荷和总线，启动清单移动。 */ (event) => {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', list.id);
        dragBus.listId = list.id;
      }}
      onDragEnd={/* 清单拖动结束时清除拖动源、插入边缘及任务放置高亮。 */ () => {
        dragBus.listId = null;
        setEdge(null);
        setOver(false);
      }}
      onDragOver={/* 拖入任务时高亮清单；拖入其他清单时按行中线标记前后插入位置。 */ (event) => {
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
      onDragLeave={/* 离开清单行时清除任务放置高亮及清单插入边缘。 */ () => {
        setOver(false);
        setEdge(null);
      }}
      onDrop={/* 将拖入任务逐个移到清单末尾，或按目标边缘调整拖入清单的分组和顺序。 */ (event) => {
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
        const remaining = siblings.filter(/* 排除正在移动的清单，计算目标同层位置。 */ (item) => item.id !== moving).map(/* 提取同层剩余清单的顺序标识。 */ (item) => item.id);
        const index = remaining.indexOf(list.id);
        const insertAt = edge === 'before' ? index : index + 1;
        const prevId = insertAt > 0 ? remaining[insertAt - 1] : null;
        const nextId = insertAt < remaining.length ? remaining[insertAt] : null;
        moveList(moving, groupId, prevId, nextId);
        dragBus.listId = null;
        setEdge(null);
      }}
      onKeyDown={/* 清单行获得键盘焦点时允许回车打开该清单。 */ (event) => {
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
          onChange={/* 更新清单行内重命名草稿。 */ (e) => setDraft(e.target.value)}
          onBlur={commit}
          onClick={/* 阻止改名输入框的点击触发清单导航。 */ (e) => e.stopPropagation()}
          onKeyDown={/* 避开输入法并阻止行级快捷键；回车保存清单名，Escape 取消改名。 */ (e) => {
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
                  onSelect: /* 激活当前清单的行内重命名输入框。 */ () => startRenameList(list.id),
                },
                {
                  key: 'delete',
                  label: t("删除清单"),
                  icon: 'trash',
                  danger: true,
                  onSelect: /* 删除当前清单。 */ () => deleteList(list.id),
                },
              ]}
            />
          </span>
        </>
      )}
    </div>
  );
}
