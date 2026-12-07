import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { scanSourceBytes, scanText } from '../scripts/source-content.mjs';
import reviewedLicenseHashes from '../config/public-license-attribution.json' with { type: 'json' };
import { collectPublicFiles, privateFileReason } from '../scripts/public-files.mjs';
import { auditPublicSource } from '../scripts/check-public-source.mjs';
import { exportSource } from '../scripts/export-source.mjs';

/** 创建隔离临时目录并登记路径受限的用例清理 */
function temporary(t) {
  const base = resolve(tmpdir());
  const path = mkdtempSync(join(base, 'peoples-todo-public-test-'));
  t.after(/* 在用例结束后删除本测试创建的临时目录 */ () => {
    if (dirname(path) !== base || !path.startsWith(join(base, 'peoples-todo-public-test-'))) throw new Error('Unsafe test cleanup path');
    rmSync(path, { recursive: true, force: true });
  });
  return path;
}

/** 在合成公开目录中创建测试文件并写入指定内容 */
function write(root, path, bytes) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes);
}

test('common tokens and hard-coded credentials fail without revealing the matched value', /* 验证凭据扫描报告问题类型但不泄漏匹配内容 */ () => {
  const samples = [
    ['gh' + 'p_' + 'A'.repeat(30), 'access token'],
    ['sk-' + 'proj-' + 'B'.repeat(30), 'access token'],
    ['gl' + 'pat-' + 'c'.repeat(22), 'access token'],
    ['ey' + 'J' + 'd'.repeat(20) + '.' + 'e'.repeat(20) + '.' + 'f'.repeat(20), 'JWT credential'],
    ['password = "' + 'unexpected-value-12345' + '"', 'hard-coded credential candidate'],
    ['token = "' + 'test-real-looking-value' + '"', 'hard-coded credential candidate'],
    ['https://' + 'example.invalid/?token=' + 'A'.repeat(24), 'credential in query'],
    ['-----BEGIN ' + 'PRIVATE KEY-----', 'private key material'],
  ];
  for (const [input, issue] of samples) {
    const result = scanText(input);
    assert.ok(result.some(/* 检查是否检测到指定类型的问题，以核对凭据扫描报告问题类型但不泄漏匹配内容 */ finding => finding.issue === issue), issue);
    assert.equal(JSON.stringify(result).includes(input), false);
  }
  assert.deepEqual(scanText('token: "synthetic-token"'), []);
  assert.deepEqual(scanText('token: ""'), []);
});

test('Windows, escaped JSON and Unix user paths and internal endpoints are detected', /* 验证识别 Windows、转义 JSON、Unix 路径及内部地址 */ () => {
  const windows = ['C:', 'Users', 'example-user', 'project'].join('\\');
  const unix = '/' + ['home', 'example-user', 'project'].join('/');
  const address = [192, 168, 44, 12].join('.');
  for (const text of [windows, JSON.stringify(windows), unix, address, 'https://[' + 'fd00' + '::1]/']) assert.ok(scanText(text).length);
});

test('an allowed icon reference does not hide an email on the same line', /* 验证同一行允许图标引用时仍检出邮箱 */ () => {
  const email = 'example-user' + '@' + 'example.invalid';
  assert.deepEqual(scanText('icons/128x128@2x.png'), []);
  assert.ok(scanText(`icons/128x128@2x.png ${email}`).some(/* 检查是否检测到指定类型的问题，以核对同一行允许图标引用时仍检出邮箱 */ finding => finding.issue === 'email address'));
});

test('UTF-16 secrets and unexpected binary data cannot bypass the text scan', /* 验证UTF-16 编码凭据和异常二进制不能绕过文本扫描 */ () => {
  const token = 'gh' + 'p_' + 'D'.repeat(30);
  const le = Buffer.concat([Buffer.from([255, 254]), Buffer.from(token, 'utf16le')]);
  const be = Buffer.from(le).swap16();
  for (const bytes of [le, be]) assert.ok(scanSourceBytes('config/example.txt', bytes).findings.some(/* 检查是否检测到指定类型的问题，以核对UTF-16 编码凭据和异常二进制不能绕过文本扫描 */ x => x.issue === 'access token'));
  assert.ok(scanSourceBytes('src/example.txt', Buffer.from([255, 0, 255])).findings.length);
  assert.ok(scanSourceBytes('src/example.txt', Buffer.from('text\0data')).findings.length);
});

test('PNG metadata, metadata embedded in icons, and trailing data block publication', /* 验证扫描器检出图标元数据及尾随数据 */ () => {
  const png = readFileSync(new URL('../src/assets/favicon.png', import.meta.url));
  assert.deepEqual(scanSourceBytes('icon.png', png).findings, []);
  const chunk = Buffer.alloc(12 + 12);
  chunk.writeUInt32BE(12, 0);
  chunk.write('tEXt', 4);
  chunk.write('Author\0local', 8);
  const tagged = Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]);
  assert.ok(scanSourceBytes('icon.png', tagged).findings.some(/* 检查是否存在满足issue条件的数据项，以核对图片元数据与尾随数据会阻止公开导出 */ x => /metadata/.test(x.issue)));
  assert.ok(scanSourceBytes('icon.png', Buffer.concat([png, Buffer.from('extra')])).findings.length);
  const ico = Buffer.alloc(22);
  ico.writeUInt16LE(1, 2); ico.writeUInt16LE(1, 4);
  ico.writeUInt32LE(tagged.length, 14); ico.writeUInt32LE(22, 18);
  assert.ok(scanSourceBytes('icon.ico', Buffer.concat([ico, tagged])).findings.some(/* 检查是否存在满足issue条件的数据项，以核对图片元数据与尾随数据会阻止公开导出 */ x => /metadata/.test(x.issue)));
  const icns = Buffer.alloc(16);
  icns.write('icns'); icns.writeUInt32BE(16 + tagged.length, 4);
  icns.write('icp5', 8); icns.writeUInt32BE(8 + tagged.length, 12);
  assert.ok(scanSourceBytes('icon.icns', Buffer.concat([icns, tagged])).findings.some(/* 检查是否存在满足issue条件的数据项，以核对图片元数据与尾随数据会阻止公开导出 */ x => /metadata/.test(x.issue)));
});

test('private file names remain blocked regardless of path separators or letter case', /* 验证不同分隔符和大小写下私有文件名仍受阻拦 */ () => {
  for (const file of ['config/.env', 'config/Keys.PFX', 'src\\config\\.netrc', 'src-tauri/local.properties', 'src/example.pdb', 'src/example.map', 'config/sync.private.json', 'src/.git/config', 'output/screenshot.png', 'config/account.LOCAL', 'config\\.cargo\\config.toml', 'config/.cargo/config', 'docs/.DS_Store', 'docs/Thumbs.db', 'docs/Desktop.ini', 'src/desktop.appx', 'src/desktop.MSIX']) {
    assert.ok(privateFileReason(file), file);
  }
  assert.equal(privateFileReason('config/example.env.example'), null);
  assert.equal(privateFileReason('config/cargo-mirror.example.toml'), null);
  assert.equal(privateFileReason('src/data/updates.ts'), null);
});

test('ignored local files nested inside public directories block export', /* 验证公开目录中的忽略本地文件阻止导出 */ t => {
  const base = temporary(t);
  const root = join(base, 'source');
  execFileSync('git', ['init', '--quiet', root]);
  write(root, '.gitignore', '*.local\n**/.cargo/config.toml\n*.msix\n');
  write(root, 'README.md', '# Synthetic project\n');
  for (const [index, file] of ['config/account.local', 'config/.cargo/config.toml', 'src/desktop.msix'].entries()) {
    write(root, file, 'private local content');
    assert.equal(execFileSync('git', ['check-ignore', file], { cwd: root, encoding: 'utf8' }).trim(), file);
    const output = join(base, `public-${index}`);
    assert.throws(/* 调用exportSource触发预期失败，核对公开目录中的忽略本地文件阻止导出中的错误拒绝条件 */ () => exportSource(output, root), /Private\/generated file/);
    assert.equal(existsSync(output), false);
    rmSync(join(root, file));
  }
});

test('a symlinked ancestor of a nested public entry cannot export outside files', /* 验证符号链接祖先不能将导出指向仓库外文件 */ t => {
  const base = temporary(t);
  const root = join(base, 'source');
  mkdirSync(root);
  const other = join(base, 'other');
  write(other, 'src/private.rs', 'not public');
  symlinkSync(other, join(root, 'src-tauri'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(/* 调用collectPublicFiles触发预期失败，核对符号链接祖先不能将导出指向仓库外文件中的错误拒绝条件 */ () => collectPublicFiles(root), /Symbolic links/);
});

test('an export contains only allowed source with a verified relative hash manifest', /* 验证导出仅含允许文件且相对路径哈希清单经核验 */ t => {
  const base = temporary(t);
  const root = join(base, 'source');
  write(root, 'README.md', '# Synthetic project\n');
  write(root, 'src/main.ts', 'export const value = 1;\n');
  write(root, '.env', 'private local data');
  write(root, 'node_modules/cache', 'not public');
  write(root, '.local/config.json', 'not public');
  write(root, 'release/old.exe', 'not public');
  const output = join(base, 'public');
  const result = exportSource(output, root);
  assert.equal(result.verified, true);
  assert.equal(existsSync(join(output, '.git')), false);
  assert.equal(existsSync(join(output, '.env')), false);
  assert.equal(existsSync(join(output, '.local')), false);
  assert.equal(existsSync(join(output, 'release')), false);
  const raw = readFileSync(result.manifest, 'utf8');
  assert.equal(raw.includes(base), false);
  const manifest = JSON.parse(raw);
  assert.deepEqual(manifest.files.map(/* 把集合项转换为需要核对的路径信息，以核对导出仅含允许文件且相对路径哈希清单经核验 */ x => x.path), ['README.md', 'src/main.ts']);
  for (const file of manifest.files) assert.equal(file.sha256, createHash('sha256').update(readFileSync(join(output, file.path))).digest('hex'));
  assert.deepEqual(auditPublicSource(output, { strict: true }).findings, []);
  assert.throws(/* 调用exportSource触发预期失败，核对导出仅含允许文件且相对路径哈希清单经核验中的错误拒绝条件 */ () => exportSource(output, root), /already exists/);
});

test('failed audit creates no output and output within the working tree is rejected', /* 验证审计失败不生成产物且拒绝仓库内输出路径 */ t => {
  const base = temporary(t);
  const root = join(base, 'source');
  write(root, 'README.md', 'gh' + 'p_' + 'E'.repeat(30));
  const output = join(base, 'public');
  assert.throws(/* 调用exportSource触发预期失败，核对审计失败不生成产物且拒绝仓库内输出路径中的错误拒绝条件 */ () => exportSource(output, root), /check failed/);
  assert.equal(existsSync(output), false);
  assert.throws(/* 调用exportSource触发预期失败，核对审计失败不生成产物且拒绝仓库内输出路径中的错误拒绝条件 */ () => exportSource(join(root, 'exported'), root), /outside/);
});

test('strict export audit detects non-allowlisted and ignored leftovers', /* 验证严格导出审计识别非允许清单的残留文件 */ t => {
  const root = temporary(t);
  write(root, 'README.md', '# Project\n');
  write(root, '.env', 'private');
  write(root, 'scratch.txt', 'private');
  assert.deepEqual(auditPublicSource(root).findings, []);
  assert.equal(auditPublicSource(root, { strict: true }).findings.length, 2);
});

test('reviewed license attribution emails are allowed only at the approved path', /* 验证相同许可正文只在获准路径允许公开署名，单独文本扫描仍严格 */ () => {
  const bytes = readFileSync(new URL('../config/pwa/THIRD_PARTY_NOTICES.txt', import.meta.url));
  assert.deepEqual(scanSourceBytes('config/pwa/THIRD_PARTY_NOTICES.txt', bytes).findings, []);
  const issues = new Set();
  for (const finding of scanSourceBytes('docs/unreviewed.txt', bytes).findings) issues.add(finding.issue);
  assert.equal(issues.has('email address'), true);
  assert.notDeepEqual(scanText(bytes.toString('utf8')), []);
});

test('changed license content cannot hide new emails or credentials', /* 验证许可正文被追加邮箱或合成凭据后摘要失配且原检查仍生效 */ () => {
  const original = readFileSync(new URL('../config/pwa/THIRD_PARTY_NOTICES.txt', import.meta.url));
  const extra = '\n' + 'unreviewed-person' + '@' + 'example.invalid' + '\n' + 'gh' + 'p_' + 'A'.repeat(30);
  const issues = new Set();
  for (const finding of scanSourceBytes('config/pwa/THIRD_PARTY_NOTICES.txt', Buffer.concat([original, Buffer.from(extra)])).findings) issues.add(finding.issue);
  assert.equal(issues.has('license attribution checksum mismatch'), true);
  assert.equal(issues.has('email address'), true);
  assert.equal(issues.has('access token'), true);
});

test('license integrity checks allow CRLF but reject other content edits without emails', /* 验证跨平台换行不破坏核验，且不含邮箱的正文改动也会阻止导出 */ () => {
  const original = readFileSync(new URL('../config/pwa/THIRD_PARTY_NOTICES.txt', import.meta.url), 'utf8');
  const crlf = Buffer.from(original.replace(/\r?\n/g, '\r\n'));
  assert.deepEqual(scanSourceBytes('config/pwa/THIRD_PARTY_NOTICES.txt', crlf).findings, []);
  const issues = new Set();
  for (const finding of scanSourceBytes('config/pwa/THIRD_PARTY_NOTICES.txt', Buffer.from(original + '\nchanged notice\n')).findings) issues.add(finding.issue);
  assert.equal(issues.has('license attribution checksum mismatch'), true);
});

test('a matched attribution checksum never disables credential detection', /* 在内存模拟可信摘要，验证匹配时仅放行邮箱且仍检出凭据，结束后恢复原值 */ () => {
  const file = 'config/pwa/THIRD_PARTY_NOTICES.txt';
  const saved = reviewedLicenseHashes[file];
  const content = 'Public author' + '@' + 'example.invalid' + '\n' + 'gh' + 'p_' + 'B'.repeat(30);
  try {
    reviewedLicenseHashes[file] = createHash('sha256').update(content).digest('hex');
    const issues = new Set();
    for (const finding of scanSourceBytes(file, Buffer.from(content)).findings) issues.add(finding.issue);
    assert.equal(issues.has('email address'), false);
    assert.equal(issues.has('access token'), true);
    assert.equal(issues.has('license attribution checksum mismatch'), false);
  } finally {
    reviewedLicenseHashes[file] = saved;
  }
});

test('clean exports inside another repository do not inherit its Git metadata', /* 验证嵌套于其他仓库的干净导出不继承外层 Git 元数据 */ t => {
  const base = temporary(t);
  execFileSync('git', ['init', '--quiet', base]);
  write(base, 'unrelated.txt', 'not in this export');
  const root = join(base, 'public');
  write(root, 'README.md', '# Export\n');
  assert.deepEqual(auditPublicSource(root, { strict: true }).findings, []);
});
