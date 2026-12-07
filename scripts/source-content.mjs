import { extname } from 'node:path';
import { createHash } from 'node:crypto';
import reviewedLicenseHashes from '../config/public-license-attribution.json' with { type: 'json' };

const checks = [
  ['private key material', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/],
  ['access token', /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{20,}|sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,})\b/],
  ['JWT credential', /\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/],
  ['URL credentials', /https?:\/\/[^\s/"'`]+:[^\s/"'`]+@/],
  ['personal Windows path', /[A-Z]:[\\/]+(?:Users|Documents and Settings)[\\/]+[^\s"'`<>]+/i],
  ['personal Unix path', /\/(?:home|Users)\/[A-Za-z0-9_.-]+\//],
  ['private network address', /\b(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2})\b/],
  ['private IPv6 address', /\[(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):[0-9a-f:]+\]/i],
  ['email address', /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i],
  ['credential in query', /[?&](?:access_token|api_key|apikey|secret|password|token)=[A-Za-z0-9_+/%-]{12,}/i],
];

const assignment = /\b(?:password|passwd|api[_-]?key|access[_-]?key|secret[_-]?key|client[_-]?secret|auth[_-]?token|token)\s*["']?\s*[:=]\s*["']([^"'\r\n]{12,})["']/gi;
const placeholders = new Set(['synthetic-token', 'test-only-token', 'test-password', 'test-access-key', 'test-secret-key', 'example-token', 'example-password', 'your-token', 'your-password', 'your-api-key', 'change-me', 'changeme']);

/** 逐行查找凭据、个人路径及私网地址候选，仅返回问题类别与行号，跳过明确的测试占位值。 */
export function scanText(text) {
  const findings = [];
  text.split(/\r?\n/).forEach(/* 扫描单行中的敏感模式与赋值候选，避免在报告中暴露原值 */ (line, index) => {
    // 只移除明确的 @2x 图标路径，不让同一行其余邮箱被一起忽略。
    const emailLine = line.replace(/icons\/[^"'\s]+@\dx\.png/g, 'icon.png');
    for (const [issue, pattern] of checks) {
      if (pattern.test(issue === 'email address' ? emailLine : line)) findings.push({ line: index + 1, issue });
    }
    for (const match of line.matchAll(assignment)) {
      const value = match[1];
      if (/^[A-Za-z0-9_+/=.-]+$/.test(value) && !placeholders.has(value.toLowerCase())) {
        findings.push({ line: index + 1, issue: 'hard-coded credential candidate' });
        break;
      }
    }
  });
  return findings;
}

/** 检查 PNG 签名、块边界及允许的元数据块，报告截断、非批准块和尾随内容。 */
function inspectPng(bytes) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!bytes.subarray(0, 8).equals(signature)) return ['invalid PNG signature'];
  const findings = [];
  // 色彩 / 透明度可保留，文本、EXIF、时间、来源等辅助块需要删除后重新生成图标。
  const allowed = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'sRGB', 'gAMA', 'cHRM', 'pHYs', 'sBIT']);
  let offset = 8;
  let ended = false;
  while (offset + 12 <= bytes.length) {
    const size = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (offset + 12 + size > bytes.length) return [...findings, 'truncated PNG chunk'];
    if (!allowed.has(type)) findings.push('PNG contains unapproved metadata or auxiliary chunks');
    offset += 12 + size;
    if (type === 'IEND') { ended = true; break; }
  }
  if (!ended || offset !== bytes.length) findings.push('PNG has missing end marker or trailing data');
  return findings;
}

/** 检查 PNG、ICO 或 ICNS 的容器边界及内嵌图像，识别额外元数据和不支持的编码。 */
function inspectIcon(bytes, extension) {
  if (extension === '.png') return inspectPng(bytes);
  const findings = [];
  if (extension === '.ico') {
    if (bytes.length < 6 || bytes.readUInt32LE(0) !== 65536) return ['invalid ICO header'];
    const count = bytes.readUInt16LE(4);
    const headerEnd = 6 + 16 * count;
    if (!count || headerEnd > bytes.length) return ['invalid ICO directory'];
    let end = headerEnd;
    const entries = [];
    for (let i = 0; i < count; i++) {
      const size = bytes.readUInt32LE(6 + i * 16 + 8);
      const offset = bytes.readUInt32LE(6 + i * 16 + 12);
      entries.push({ size, offset });
    }
    for (const { size, offset } of entries.sort(/* 按载荷偏移排列 ICO 图像，以检查间隙、重叠和截断 */ (a, b) => a.offset - b.offset)) {
      if (offset !== end || size === 0 || offset + size > bytes.length) return ['ICO contains gaps, overlap or truncated image data'];
      const payload = bytes.subarray(offset, offset + size);
      if (payload.subarray(1, 4).toString('ascii') === 'PNG') findings.push(...inspectPng(payload));
      else if (payload.length < 40 || payload.readUInt32LE(0) !== 40) findings.push('unrecognized ICO bitmap');
      end = offset + size;
    }
    if (end !== bytes.length) findings.push('ICO contains trailing data');
  } else {
    if (bytes.length < 8 || bytes.toString('ascii', 0, 4) !== 'icns' || bytes.readUInt32BE(4) !== bytes.length) return ['invalid ICNS header'];
    let offset = 8;
    while (offset + 8 <= bytes.length) {
      const type = bytes.toString('ascii', offset, offset + 4);
      const size = bytes.readUInt32BE(offset + 4);
      if (size < 8 || offset + size > bytes.length) return ['truncated ICNS element'];
      const payload = bytes.subarray(offset + 8, offset + size);
      if (payload.subarray(1, 4).toString('ascii') === 'PNG') findings.push(...inspectPng(payload));
      else if (!['TOC ', 'is32', 's8mk', 'il32', 'l8mk', 'ih32', 'h8mk', 'it32', 't8mk'].includes(type)) findings.push('ICNS contains unapproved metadata or image encoding');
      offset += size;
    }
    if (offset !== bytes.length) findings.push('ICNS contains trailing data');
  }
  return findings;
}

/** 检查图标或严格解码并扫描文本；仅对路径及规范化正文摘要匹配的许可资料允许公开署名邮箱，仍检查其他敏感内容。 */
export function scanSourceBytes(file, bytes) {
  const extension = extname(file).toLowerCase();
  if (['.png', '.ico', '.icns'].includes(extension)) {
    return { text: false, findings: inspectIcon(bytes, extension).map(/* 将图标结构问题包装为统一的问题对象 */ issue => ({ issue })) };
  }
  let content;
  try {
    const bom = bytes.subarray(0, 2).toString('hex');
    const encoding = bom === 'fffe' ? 'utf-16le' : bom === 'feff' ? 'utf-16be' : 'utf-8';
    content = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch { return { text: false, findings: [{ issue: 'unrecognized binary or invalid text encoding' }] }; }
  if (content.includes('\0')) return { text: false, findings: [{ issue: 'unrecognized binary or NUL in source text' }] };
  const licensePath = file.replaceAll('\\', '/');
  const expectedHash = Object.hasOwn(reviewedLicenseHashes, licensePath) ? reviewedLicenseHashes[licensePath] : undefined;
  const licenseMatches = Boolean(expectedHash && createHash('sha256').update(content.replace(/\r\n/g, '\n')).digest('hex') === expectedHash);
  const findings = scanText(content);
  if (expectedHash && !licenseMatches) findings.push({ issue: 'license attribution checksum mismatch' });
  return { text: true, findings: licenseMatches ? findings.filter(/* 只允许已核验许可资料中的公开邮箱署名，保留其余全部问题类别 */ finding => finding.issue !== 'email address') : findings };
}
