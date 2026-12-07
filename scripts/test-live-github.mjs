import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { projectRoot } from './public-files.mjs';

const args = process.argv.slice(2);
if (args[0] !== '--app-config' && !(args[0] === '--config' && args[1])) {
  console.error('Usage: node scripts/test-live-github.mjs --app-config | --config <local-json>');
  console.error('Creates and deletes a temporary GitHub branch; uses synthetic data and two in-memory databases.');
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
if (cfg.provider !== 'github' || !cfg.repo?.trim() || !cfg.token?.trim()) {
  throw new Error('A GitHub repository and write-capable token are required.');
}
const base = (cfg.url?.trim() || 'https://api.github.com').replace(/\/+$/, '');
const parsedBase = new URL(base);
if (parsedBase.protocol !== 'https:' || parsedBase.username || parsedBase.password) {
  throw new Error('Use an HTTPS GitHub API endpoint without credentials in its URL.');
}
const repo = `/repos/${cfg.repo.trim().replace(/^\/+|\/+$/g, '')}`;
const headers = {
  Authorization: `Bearer ${cfg.token.trim()}`,
  'User-Agent': 'peoples-todo-integration',
  Accept: 'application/vnd.github+json',
  'Content-Type': 'application/json',
};
/** 使用配置的令牌向目标仓库发送限时 API 请求；非成功状态抛错，无法解析的 JSON 返回空值。 */
async function api(path, method = 'GET', body) {
  const response = await fetch(`${base}${repo}${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(25_000),
  });
  const result = await response.json().catch(/* 响应体不是 JSON 时保留空结果，让状态码检查继续决定是否失败 */ () => null);
  if (!response.ok) throw new Error(`GitHub ${method} failed with HTTP ${response.status}`);
  return result;
}
const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
const testBranch = `codex/sync-check-${runId}`;
const testFile = `integration-tests/${runId}/sync.json`;
let branchCreated = false;
/** 从测试输出中替换配置内的非空凭据和仓库标识，减少诊断日志暴露。 */
const redact = (text) => [cfg.token, cfg.password, cfg.secretKey, cfg.accessKey, cfg.repo]
  .filter(/* 仅保留可以进行日志替换的非空配置字符串 */ (value) => typeof value === 'string' && value.length > 0)
  .reduce(/* 逐个将配置敏感值替换为固定脱敏标记 */ (result, value) => result.replaceAll(value, '[redacted]'), text);

try {
  const repository = await api('');
  if (repository.permissions?.push === false) throw new Error('The configured token cannot write this repository.');
  const branch = cfg.branch?.trim() || repository.default_branch;
  const original = await api(`/branches/${encodeURIComponent(branch)}`);
  const originalPath = cfg.path?.trim() || 'peoples-todo-sync.json';
  const scopedPath = originalPath.startsWith('PeoplesTodo-Sync/') ? originalPath : `PeoplesTodo-Sync/${originalPath}`;
  const documents = [...new Set([originalPath, scopedPath])].map(/* 分段编码旧路径和专用同步路径，保留目录分隔符 */ (path) => path.split('/').map(encodeURIComponent).join('/'));
  /** 读取原分支指定文档的 SHA，文档不存在时返回空值，其余 API 错误继续抛出。 */
  async function documentSha(path) {
    try { return (await api(`/contents/${path}?ref=${encodeURIComponent(branch)}`)).sha; }
    catch (error) { if (error.message.endsWith('HTTP 404')) return null; throw error; }
  }
  const originalShas = await Promise.all(documents.map(documentSha));
  console.log('Live GitHub preflight passed. Creating an isolated test branch.');
  await api('/git/refs', 'POST', { ref: `refs/heads/${testBranch}`, sha: original.commit.sha });
  branchCreated = true;
  const cargoArgs = [];
  if (process.env.PEOPLES_TODO_CARGO_CONFIG) cargoArgs.push('--config', resolve(process.env.PEOPLES_TODO_CARGO_CONFIG));
  cargoArgs.push('test', '--locked', '--lib');
  if (process.env.PEOPLES_TODO_CARGO_OFFLINE === '1') cargoArgs.push('--offline');
  cargoArgs.push('sync::live_tests::github_live_round_trip', '--', '--ignored', '--exact', '--nocapture');
  const status = await new Promise(/* 启动仅针对临时分支的 Rust 实时测试，并将进程退出码交给等待方 */ (resolveExit, reject) => {
    const child = spawn('cargo', cargoArgs, {
      cwd: join(projectRoot, 'src-tauri'), windowsHide: true,
      env: { ...process.env, PEOPLES_TODO_LIVE_GITHUB_CONFIG: JSON.stringify({ ...cfg, provider: 'github', branch: testBranch, path: testFile }) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const stream of [child.stdout, child.stderr]) {
      let pending = '';
      stream.setEncoding('utf8');
      stream.on('data', /* 拼接输出块并逐行脱敏后打印，保留尚未完整的一行 */ (chunk) => {
        pending += chunk;
        let index;
        while ((index = pending.indexOf('\n')) >= 0) {
          console.log(redact(pending.slice(0, index)));
          pending = pending.slice(index + 1);
        }
      });
      stream.on('end', /* 流结束时脱敏打印没有换行的剩余输出 */ () => { if (pending) console.log(redact(pending)); });
    }
    child.once('error', reject);
    child.once('close', /* 将测试进程退出状态转换为可检查的返回码 */ (code) => resolveExit(code ?? 1));
  });
  const currentShas = await Promise.all(documents.map(documentSha));
  if (currentShas.some(/* 比较测试前后原同步文档的 SHA，发现并发修改即失败 */ (sha, index) => sha !== originalShas[index])) throw new Error('An original sync document changed during the test; investigate concurrent writers.');
  console.log('Original sync document SHAs are unchanged at both legacy and dedicated paths.');
  if (status !== 0) throw new Error('The live Rust integration test failed.');
} catch (error) {
  console.error(redact(error.message));
  process.exitCode = 1;
} finally {
  if (branchCreated) {
    try {
      await api(`/git/refs/heads/${testBranch}`, 'DELETE');
      console.log('Temporary GitHub branch deleted.');
    } catch (error) {
      console.error(`Cleanup failed for temporary branch ${testBranch}: ${redact(error.message)}`);
      process.exitCode = 1;
    }
  }
}
