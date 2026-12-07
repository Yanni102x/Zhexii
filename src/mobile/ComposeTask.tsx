import { useState } from "react";
import { displayListName, t } from "@/lib/i18n";
import { Icon } from "@/components/Icon";
import { Button, Dialog } from "@/components/ui";
import { defaultList } from "@/data/selectors";
import { addTask, openDetail, setNote, showToast, useAppState } from "@/data/store";
import { cn } from "@/lib/cn";

/** 维护移动端新任务草稿，提交标题、清单、日期和标记，并可补写备注。 */
export function ComposeTask({
  defaultDue,
  onClose,
}: {
  defaultDue: string | null;
  onClose: () => void;
}) {
  const state = useAppState();
  const [title, setTitle] = useState("");
  const [note, setDraftNote] = useState("");
  const [listId, setListId] = useState(
    state.view.kind === "list"
      ? state.view.listId
      : (defaultList(state)?.id ?? ""),
  );
  const [myDay, setMyDay] = useState(state.view.kind === "myday");
  const [important, setImportant] = useState(state.view.kind === "important");
  const [due, setDue] = useState(defaultDue ?? "");
  /** 仅在标题非空且目标清单仍存在时创建任务，补写非空备注后关闭并显示查看入口。 */
  function save() {
    if (!title.trim() || !state.lists.some(/* 确认草稿选定的清单仍存在于当前状态。 */ (list) => list.id === listId))
      return;
    const task = addTask({
      title,
      listId,
      myDay,
      important,
      dueDate: due || null,
    });
    if (!task) return;
    if (note.trim()) setNote(task.id, note.trim());
    onClose();
    showToast(t("已添加任务"), { label: t("查看"), /** 打开刚创建任务的详情。 */ run: () => openDetail(task.id) });
  }
  return (
    <Dialog
      open
      title={t("新的待办")}
      className="m-compose-dialog"
      onClose={onClose}
      footer={
        <Button
          variant="primary"
          block
          disabled={
            !title.trim() || !state.lists.some(/* 在目标清单不存在时禁用添加按钮。 */ (list) => list.id === listId)
          }
          onClick={save}
        >{t("添加任务")}<Icon name="arrowRight" size={19} />
        </Button>
      }
    >
      <div className="m-compose">
        <input
          className="m-compose__title"
          aria-label={t("任务标题")}
          placeholder={t("接下来，想做什么？")}
          value={title}
          onChange={/* 更新尚未提交的任务标题。 */ (event) => setTitle(event.target.value)}
          autoFocus
          enterKeyHint="done"
          onKeyDown={/* 在非输入法组合状态的回车事件中阻止默认行为并提交草稿。 */ (event) => {
            if (
              event.key === "Enter" &&
              !event.nativeEvent.isComposing &&
              event.keyCode !== 229
            ) {
              event.preventDefault();
              save();
            }
          }}
        />
        <textarea
          aria-label={t("任务备注")}
          placeholder={t("添加一点备注…")}
          rows={3}
          value={note}
          onChange={/* 更新尚未提交的任务备注。 */ (event) => setDraftNote(event.target.value)}
        />
        <div className="m-compose__options">
          <label>
            <span>
              <Icon name="list" size={20} />{t("所属清单")}</span>
            <select
              aria-label={t("所属清单")}
              value={listId}
              onChange={/* 更新新任务的目标清单标识。 */ (event) => setListId(event.target.value)}
            >
              {state.lists.map(/* 为每个可选清单生成使用本地化名称的选项。 */ (list) => (
                <option key={list.id} value={list.id}>
                  {displayListName(list)}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>
              <Icon name="calendar" size={20} />{t("截止日期")}</span>
            <input
              type="date"
              aria-label={t("截止日期")}
              value={due}
              onChange={/* 更新草稿截止日期，空值在提交时转换为无日期。 */ (event) => setDue(event.target.value)}
            />
          </label>
        </div>
        <div className="m-compose__chips">
          <button
            aria-pressed={myDay}
            className={cn(myDay && "is-active")}
            onClick={/* 切换草稿是否加入我的一天。 */ () => setMyDay(!myDay)}
          >
            <Icon name="sun" size={18} />{t("我的一天")}{myDay && <Icon name="check" size={14} />}
          </button>
          <button
            aria-pressed={important}
            className={cn(important && "is-active")}
            onClick={/* 切换草稿的重要标记。 */ () => setImportant(!important)}
          >
            <Icon name="star" size={18} />{t("重要")}{important && <Icon name="check" size={14} />}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
