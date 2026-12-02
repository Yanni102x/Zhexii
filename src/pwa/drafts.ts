/** Inputs that are not saved by pt:flush-fields must survive lock/update attempts. */
export function hasBrowserDrafts(): boolean {
  return !!document.querySelector('[data-pwa-dirty="true"]')
    || Array.from(document.querySelectorAll('[role="dialog"]')).some(dialog => !dialog.querySelector('.settings'))
    || Array.from(document.querySelectorAll<HTMLInputElement>('.quickadd__input, .step--adding input')).some(input => !!input.value.trim());
}
