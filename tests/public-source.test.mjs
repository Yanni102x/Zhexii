import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { scanSourceBytes, scanText } from '../scripts/source-content.mjs';
import { collectPublicFiles, privateFileReason } from '../scripts/public-files.mjs';
import { auditPublicSource } from '../scripts/check-public-source.mjs';
import { exportSource } from '../scripts/export-source.mjs';

function temporary(t) {
  const base = resolve(tmpdir());
  const path = mkdtempSync(join(base, 'peoples-todo-public-test-'));
  t.after(() => {
    if (dirname(path) !== base || !path.startsWith(join(base, 'peoples-todo-public-test-'))) throw new Error('Unsafe test cleanup path');
    rmSync(path, { recursive: true, force: true });
  });
  return path;
}

function write(root, path, bytes) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes);
}

test('common tokens and hard-coded credentials fail without revealing the matched value', () => {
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
    assert.ok(result.some(finding => finding.issue === issue), issue);
    assert.equal(JSON.stringify(result).includes(input), false);
  }
  assert.deepEqual(scanText('token: "synthetic-token"'), []);
  assert.deepEqual(scanText('token: ""'), []);
});

test('Windows, escaped JSON and Unix user paths and internal endpoints are detected', () => {
  const windows = ['C:', 'Users', 'example-user', 'project'].join('\\');
  const unix = '/' + ['home', 'example-user', 'project'].join('/');
  const address = [192, 168, 44, 12].join('.');
  for (const text of [windows, JSON.stringify(windows), unix, address, 'https://[' + 'fd00' + '::1]/']) assert.ok(scanText(text).length);
});

test('an allowed icon reference does not hide an email on the same line', () => {
  const email = 'example-user' + '@' + 'example.invalid';
  assert.deepEqual(scanText('icons/128x128@2x.png'), []);
  assert.ok(scanText(`icons/128x128@2x.png ${email}`).some(finding => finding.issue === 'email address'));
});

test('UTF-16 secrets and unexpected binary data cannot bypass the text scan', () => {
  const token = 'gh' + 'p_' + 'D'.repeat(30);
  const le = Buffer.concat([Buffer.from([255, 254]), Buffer.from(token, 'utf16le')]);
  const be = Buffer.from(le).swap16();
  for (const bytes of [le, be]) assert.ok(scanSourceBytes('config/example.txt', bytes).findings.some(x => x.issue === 'access token'));
  assert.ok(scanSourceBytes('src/example.txt', Buffer.from([255, 0, 255])).findings.length);
  assert.ok(scanSourceBytes('src/example.txt', Buffer.from('text\0data')).findings.length);
});

test('PNG metadata, metadata embedded in icons, and trailing data block publication', () => {
  const png = readFileSync(new URL('../src/assets/favicon.png', import.meta.url));
  assert.deepEqual(scanSourceBytes('icon.png', png).findings, []);
  const chunk = Buffer.alloc(12 + 12);
  chunk.writeUInt32BE(12, 0);
  chunk.write('tEXt', 4);
  chunk.write('Author\0local', 8);
  const tagged = Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]);
  assert.ok(scanSourceBytes('icon.png', tagged).findings.some(x => /metadata/.test(x.issue)));
  assert.ok(scanSourceBytes('icon.png', Buffer.concat([png, Buffer.from('extra')])).findings.length);
  const ico = Buffer.alloc(22);
  ico.writeUInt16LE(1, 2); ico.writeUInt16LE(1, 4);
  ico.writeUInt32LE(tagged.length, 14); ico.writeUInt32LE(22, 18);
  assert.ok(scanSourceBytes('icon.ico', Buffer.concat([ico, tagged])).findings.some(x => /metadata/.test(x.issue)));
  const icns = Buffer.alloc(16);
  icns.write('icns'); icns.writeUInt32BE(16 + tagged.length, 4);
  icns.write('icp5', 8); icns.writeUInt32BE(8 + tagged.length, 12);
  assert.ok(scanSourceBytes('icon.icns', Buffer.concat([icns, tagged])).findings.some(x => /metadata/.test(x.issue)));
});

test('private file names remain blocked regardless of path separators or letter case', () => {
  for (const file of ['config/.env', 'config/Keys.PFX', 'src\\config\\.netrc', 'src-tauri/local.properties', 'src/example.pdb', 'src/example.map', 'config/sync.private.json', 'src/.git/config', 'output/screenshot.png', 'config/account.LOCAL', 'config\\.cargo\\config.toml', 'config/.cargo/config', 'docs/.DS_Store', 'docs/Thumbs.db', 'docs/Desktop.ini', 'src/desktop.appx', 'src/desktop.MSIX']) {
    assert.ok(privateFileReason(file), file);
  }
  assert.equal(privateFileReason('config/example.env.example'), null);
  assert.equal(privateFileReason('config/cargo-mirror.example.toml'), null);
  assert.equal(privateFileReason('src/data/updates.ts'), null);
});

test('ignored local files nested inside public directories block export', t => {
  const base = temporary(t);
  const root = join(base, 'source');
  execFileSync('git', ['init', '--quiet', root]);
  write(root, '.gitignore', '*.local\n**/.cargo/config.toml\n*.msix\n');
  write(root, 'README.md', '# Synthetic project\n');
  for (const [index, file] of ['config/account.local', 'config/.cargo/config.toml', 'src/desktop.msix'].entries()) {
    write(root, file, 'private local content');
    assert.equal(execFileSync('git', ['check-ignore', file], { cwd: root, encoding: 'utf8' }).trim(), file);
    const output = join(base, `public-${index}`);
    assert.throws(() => exportSource(output, root), /Private\/generated file/);
    assert.equal(existsSync(output), false);
    rmSync(join(root, file));
  }
});

test('a symlinked ancestor of a nested public entry cannot export outside files', t => {
  const base = temporary(t);
  const root = join(base, 'source');
  mkdirSync(root);
  const other = join(base, 'other');
  write(other, 'src/private.rs', 'not public');
  symlinkSync(other, join(root, 'src-tauri'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => collectPublicFiles(root), /Symbolic links/);
});

test('an export contains only allowed source with a verified relative hash manifest', t => {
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
  assert.deepEqual(manifest.files.map(x => x.path), ['README.md', 'src/main.ts']);
  for (const file of manifest.files) assert.equal(file.sha256, createHash('sha256').update(readFileSync(join(output, file.path))).digest('hex'));
  assert.deepEqual(auditPublicSource(output, { strict: true }).findings, []);
  assert.throws(() => exportSource(output, root), /already exists/);
});

test('failed audit creates no output and output within the working tree is rejected', t => {
  const base = temporary(t);
  const root = join(base, 'source');
  write(root, 'README.md', 'gh' + 'p_' + 'E'.repeat(30));
  const output = join(base, 'public');
  assert.throws(() => exportSource(output, root), /check failed/);
  assert.equal(existsSync(output), false);
  assert.throws(() => exportSource(join(root, 'exported'), root), /outside/);
});

test('strict export audit detects non-allowlisted and ignored leftovers', t => {
  const root = temporary(t);
  write(root, 'README.md', '# Project\n');
  write(root, '.env', 'private');
  write(root, 'scratch.txt', 'private');
  assert.deepEqual(auditPublicSource(root).findings, []);
  assert.equal(auditPublicSource(root, { strict: true }).findings.length, 2);
});

test('clean exports inside another repository do not inherit its Git metadata', t => {
  const base = temporary(t);
  execFileSync('git', ['init', '--quiet', base]);
  write(base, 'unrelated.txt', 'not in this export');
  const root = join(base, 'public');
  write(root, 'README.md', '# Export\n');
  assert.deepEqual(auditPublicSource(root, { strict: true }).findings, []);
});
