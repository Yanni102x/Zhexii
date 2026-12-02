/** 生成 id。桌面端由后端提供 uuid；浏览器里用 crypto.randomUUID 兜底。 */
export function uid(): string {
  const c = globalThis.crypto;
  if (c && 'randomUUID' in c) return c.randomUUID();
  // 极老环境兜底
  return 'id-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
}

/** 排序键：在 a、b 之间取一个值，只改动被拖动的那一行 */
export function between(a: number | undefined, b: number | undefined): number {
  if (a == null && b == null) return 1;
  if (a == null) return b! - 1;
  if (b == null) return a + 1;
  return (a + b) / 2;
}

export function sortBy<T>(items: T[], key: (t: T) => number): T[] {
  return [...items].sort((x, y) => key(x) - key(y));
}
