/** 过滤空值和假值，将剩余 CSS 类名按空格拼接。 */
export function cn(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}
