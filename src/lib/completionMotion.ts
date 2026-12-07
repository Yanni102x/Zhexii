/** Animate only the presentation of a completion that has already been saved. */
/** 对仍连接且支持动画的任务行播放淡出收起效果，尊重减少动态偏好，并在完成或超时后清理动画。 */
export async function fadeCompletedTask(element: HTMLElement | null): Promise<void> {
  if (!element?.isConnected || typeof element.animate !== 'function') return;
  if (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const height = element.getBoundingClientRect().height;
  const animation = element.animate([
    { opacity: 1, height: `${height}px`, overflow: 'hidden' },
    { opacity: 0, height: '0px', minHeight: '0px', paddingTop: '0px', paddingBottom: '0px', marginTop: '0px', marginBottom: '0px', overflow: 'hidden', transform: 'translateX(8px)' },
  ], { duration: 220, easing: 'cubic-bezier(.2, 0, 0, 1)', fill: 'forwards' });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([animation.finished.catch(/* 忽略动画完成 Promise 的拒绝，使取消动画也能进入清理流程。 */ () => undefined), new Promise<void>(/* 安排三百毫秒兜底，避免动画完成信号迟迟未到而阻塞流程。 */ resolve => { timer = setTimeout(resolve, 300); })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    animation.cancel();
  }
}
