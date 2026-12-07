/** 在当前 WebView 生成任务等业务实体的 ID；旧环境使用时间戳和随机串兜底，不用于凭据或安全令牌。 */
export function uid(): string {
  const c = globalThis.crypto;
  if (c && 'randomUUID' in c) return c.randomUUID();
  // 极老环境兜底
  return 'id-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
}

/** 返回相邻排序键的算术中点；缺少一侧时向外偏移 1，两侧皆缺时返回 1，不修改记录。 */
export function between(a: number | undefined, b: number | undefined): number {
  if (a == null && b == null) return 1;
  if (a == null) return b! - 1;
  if (b == null) return a + 1;
  return (a + b) / 2;
}
