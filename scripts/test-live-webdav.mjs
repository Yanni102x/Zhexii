import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { projectRoot } from './public-files.mjs';

const args = process.argv.slice(2);
if (args[0] !== '--app-config' && !(args[0] === '--config' && args[1])) {
  console.error('Usage: node scripts/test-live-webdav.mjs --app-config | --config <local-json>');
  console.error('Creates synthetic files in a temporary directory beneath PeoplesTodo-Sync and deletes that test directory afterward.');
  process.exit(1);
}
let cfg;
if (args[0] === '--app-config') {
  if (!process.env.APPDATA) throw new Error('--app-config requires a Windows application data directory.');
  const db = new DatabaseSync(join(process.env.APPDATA, 'cn.peoples.todo', 'peoples-todo.db'), { readOnly: true });
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('sync.config');
    if (!row) throw new Error('No application sync configuration found.');
    cfg = JSON.parse(row.value);
  } finally { db.close(); }
} else {
  cfg = JSON.parse(readFileSync(resolve(args[1]), 'utf8'));
}
if (cfg.provider !== 'webdav' || !cfg.url?.trim() || !cfg.password) throw new Error('A WebDAV endpoint and credentials are required.');
const base = cfg.url.trim().replace(/\/+$/, '');
const parsed = new URL(base);
if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
  throw new Error('Use an HTTPS WebDAV directory address without query parameters or embedded credentials.');
}
const directory = 'PeoplesTodo-Sync';
const prefix = parsed.pathname.split('/').at(-1) === directory ? '' : `${directory}/`;
const runId = `check-${Date.now()}-${randomUUID().slice(0, 8)}`;
const relative = `integration-tests/${runId}`;
const testDirectory = `${prefix}${relative}/`;
const headers = { Authorization: `Basic ${Buffer.from(`${cfg.username ?? ''}:${cfg.password}`).toString('base64')}` };
const encodePath = (path) => path.split('/').map(encodeURIComponent).join('/');
async function request(path, method = 'GET') {
  return fetch(`${base}/${encodePath(path)}`, {
    method, headers: method === 'PROPFIND' ? { ...headers, Depth: '0' } : headers,
    signal: AbortSignal.timeout(30_000),
  });
}
async function fingerprint(path) {
  const response = await request(path);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`WebDAV preflight returned HTTP ${response.status}`);
  return createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex');
}
const original = cfg.path?.trim() || 'peoples-todo-sync.json';
const scoped = prefix ? (original.startsWith(prefix) ? original : prefix + original) : original.replace(/^PeoplesTodo-Sync\//, '');
const originals = [...new Set([original, scoped])];
const redact = (text) => [cfg.password, cfg.username, cfg.token, cfg.secretKey, cfg.accessKey, cfg.url]
  .filter((value) => typeof value === 'string' && value.length > 0)
  .reduce((result, value) => result.replaceAll(value, '[redacted]'), text);
let cleanup = false;
try {
  const probe = await request(testDirectory, 'PROPFIND');
  if (probe.status !== 404) throw new Error(`The temporary test path is not confirmed empty (HTTP ${probe.status}).`);
  const before = await Promise.all(originals.map(fingerprint));
  cleanup = true;
  const cargoArgs = [];
  if (process.env.PEOPLES_TODO_CARGO_CONFIG) cargoArgs.push('--config', resolve(process.env.PEOPLES_TODO_CARGO_CONFIG));
  cargoArgs.push('test', '--locked', '--lib');
  if (process.env.PEOPLES_TODO_CARGO_OFFLINE === '1') cargoArgs.push('--offline');
  cargoArgs.push('sync::live_tests::webdav_live_round_trip', '--', '--ignored', '--exact', '--nocapture');
  console.log('Live WebDAV preflight passed. Testing an isolated directory beneath PeoplesTodo-Sync.');
  const code = await new Promise((resolveExit, reject) => {
    const child = spawn('cargo', cargoArgs, {
      cwd: join(projectRoot, 'src-tauri'), windowsHide: true,
      env: { ...process.env, PEOPLES_TODO_LIVE_WEBDAV_CONFIG: JSON.stringify({ ...cfg, path: `${relative}/sync.json` }) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const stream of [child.stdout, child.stderr]) {
      let pending = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        pending += chunk;
        let index;
        while ((index = pending.indexOf('\n')) >= 0) { console.log(redact(pending.slice(0, index))); pending = pending.slice(index + 1); }
      });
      stream.on('end', () => { if (pending) console.log(redact(pending)); });
    }
    child.once('error', reject);
    child.once('close', (status) => resolveExit(status ?? 1));
  });
  const after = await Promise.all(originals.map(fingerprint));
  if (after.some((hash, index) => hash !== before[index])) throw new Error('An original sync file changed during the test; investigate concurrent writers.');
  console.log('Original sync document hashes are unchanged at both paths.');
  if (code !== 0) throw new Error('The live Rust WebDAV test failed.');
} catch (error) {
  console.error(redact(error.message));
  process.exitCode = 1;
} finally {
  if (cleanup) {
    try {
      const response = await request(testDirectory, 'DELETE');
      if (!response.ok && response.status !== 404) throw new Error(`HTTP ${response.status}`);
      const remaining = await request(testDirectory, 'PROPFIND');
      if (remaining.status !== 404) throw new Error('The test directory still exists.');
      console.log('Temporary WebDAV test directory deleted.');
    } catch (error) {
      console.error(`Cleanup failed for ${testDirectory}: ${redact(error.message)}`);
      process.exitCode = 1;
    }
  }
}
