/** Inputs that are not saved by pt:flush-fields must survive lock/update attempts. */
/** 检查显式脏标记、非设置弹窗及未提交的快速添加或步骤输入，以阻止锁定或更新时丢失草稿。 */
export function hasBrowserDrafts(): boolean {
  return !!document.querySelector('[data-pwa-dirty="true"]')
    || Array.from(document.querySelectorAll('[role="dialog"]')).some(/* 把不含设置区域的对话框视为尚待处理的编辑草稿。 */ dialog => !dialog.querySelector('.settings'))
    || Array.from(document.querySelectorAll<HTMLInputElement>('.quickadd__input, .step--adding input')).some(/* 判断快速添加或新增步骤输入框是否仍有非空内容。 */ input => !!input.value.trim());
}
