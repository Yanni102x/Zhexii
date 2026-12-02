import type { ReactNode } from 'react';

/** 把命中的子串包成 <mark>，大小写不敏感；query 为空时原样返回 */
export function highlight(text: string, query: string): ReactNode {
  const q = query.trim();
  if (!q) return text;
  const lower = text.toLowerCase();
  const needle = q.toLowerCase();
  const parts: ReactNode[] = [];
  let from = 0;
  let hit = lower.indexOf(needle, from);
  let key = 0;
  while (hit !== -1) {
    if (hit > from) parts.push(text.slice(from, hit));
    parts.push(<mark key={key++} className="hit">{text.slice(hit, hit + needle.length)}</mark>);
    from = hit + needle.length;
    hit = lower.indexOf(needle, from);
  }
  if (from < text.length) parts.push(text.slice(from));
  return parts.length ? parts : text;
}

/** 从长文本里截取命中位置附近的一段，便于在行内展示「为什么匹配」 */
export function snippetAround(text: string, query: string, before = 18, after = 48): string {
  const q = query.trim().toLowerCase();
  if (!q) return '';
  const index = text.toLowerCase().indexOf(q);
  if (index === -1) return '';
  const start = Math.max(0, index - before);
  const end = Math.min(text.length, index + q.length + after);
  const body = text.slice(start, end).replace(/s+/g, ' ');
  return `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`;
}
