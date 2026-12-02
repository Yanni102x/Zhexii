import { fromBase64, toBase64 } from './crypto';
import { EMPTY_SYNC, syncFilePath, type SyncConfig } from './sync';
import { validateSyncDocument, type SyncDocument } from './syncProtocol';

export class SyncConflictError extends Error {}
export interface RemoteSnapshot { document: SyncDocument | null; revision: string | null; legacy: boolean }
interface HttpReply { status: number; headers: Headers; text: string }
const MAX_DOCUMENT = 10 * 1024 * 1024;
const encoder = new TextEncoder();
const encode = (text: string) => encodeURIComponent(text).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encodePath = (path: string) => path.split('/').map(encode).join('/');

export function allowedSyncOrigins(): string[] {
  const meta = typeof document === 'undefined' ? null : document.querySelector<HTMLMetaElement>('meta[name="arclet-sync-origins"]');
  return meta?.content.split(' ').filter(Boolean) ?? ['https://api.github.com'];
}
export function safeWebConfig(config: Partial<SyncConfig>): SyncConfig {
  const result = { ...EMPTY_SYNC };
  for (const field of ['provider', 'path', 'url', 'repo', 'branch', 'bucket', 'region'] as const) {
    if (typeof config[field] === 'string') (result[field] as string) = config[field];
  }
  return result;
}
export function connectionIdentity(config: SyncConfig): string {
  return JSON.stringify(safeWebConfig(config));
}
export function validateWebConfig(config: SyncConfig, origins = allowedSyncOrigins()): void {
  if (!['github', 'webdav', 's3'].includes(config.provider)) throw new Error('网页版支持 GitHub、WebDAV 和 S3 同步');
  if (config.path && (/[\\:\u0000-\u001f]/.test(config.path) || config.path.split('/').some(part => !part || part === '.' || part === '..'))) {
    throw new Error('同步文件名必须是专用目录内的相对路径，不能包含空路径、.. 或绝对路径');
  }
  if (config.provider === 'github' && !/^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/.test(config.repo)) throw new Error('GitHub 同步需要仓库（owner/repo）');
  if (config.provider === 's3' && (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(config.bucket) || !/^[a-z0-9-]+$/.test(config.region || 'us-east-1'))) {
    throw new Error('S3 存储桶或区域格式无效');
  }
  const url = endpoint(config);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('同步地址必须使用 HTTPS，且不能包含账号、查询参数或片段');
  if (!origins.includes(url.origin)) throw new Error('当前站点未允许此同步地址，请在发布配置中添加它的 HTTPS 来源');
}
function endpoint(config: SyncConfig): URL {
  try {
    return new URL(config.url.trim() || (config.provider === 'github' ? 'https://api.github.com'
      : config.provider === 's3' ? `https://s3.${config.region || 'us-east-1'}.amazonaws.com` : ''));
  } catch { throw new Error('请输入有效的 HTTPS 同步地址'); }
}
function parseDocument(text: string): SyncDocument {
  try { return validateSyncDocument(JSON.parse(text)); }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error('远端同步文件不是有效 JSON，已停止同步');
    throw error;
  }
}

async function sha256(data: Uint8Array<ArrayBuffer>): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
async function hmac(key: Uint8Array<ArrayBuffer>, text: string): Promise<Uint8Array<ArrayBuffer>> {
  const material = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', material, encoder.encode(text)));
}
export async function signS3(config: SyncConfig, url: URL, method: string, body: string, date = new Date(), conditional?: [string, string]): Promise<Record<string, string>> {
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const payloadHash = await sha256(encoder.encode(body));
  const region = config.region || 'us-east-1';
  const headers: Record<string, string> = { host: url.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  if (conditional) headers[conditional[0]] = conditional[1];
  const names = Object.keys(headers).sort();
  const canonical = `${method}\n${url.pathname}\n\n${names.map(name => `${name}:${headers[name]}\n`).join('')}\n${names.join(';')}\n${payloadHash}`;
  const scope = `${day}/${region}/s3/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${await sha256(encoder.encode(canonical))}`;
  const signingKey = await hmac(await hmac(await hmac(await hmac(encoder.encode(`AWS4${config.secretKey}`), day), region), 's3'), 'aws4_request');
  const signature = [...await hmac(signingKey, stringToSign)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  delete headers.host; // Browser sets Host itself.
  headers.Authorization = `AWS4-HMAC-SHA256 Credential=${config.accessKey}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
  return headers;
}

/** HTTPS, bounded reads, no redirects/cookies, and compare-and-swap writes. */
export class WebSyncTransport {
  private readonly config: SyncConfig;
  private readonly fetcher: typeof fetch;
  private branch = '';
  constructor(config: SyncConfig, fetcher: typeof fetch = fetch, origins = allowedSyncOrigins()) {
    validateWebConfig(config, origins);
    this.config = { ...config };
    // Native fetch requires the Window/Worker receiver; calling it as this.fetcher is illegal.
    this.fetcher = fetcher.bind(globalThis);
  }
  private async request(url: string, method: string, headers: Record<string, string>, body?: string, signal?: AbortSignal): Promise<HttpReply> {
    const abort = new AbortController();
    const stop = () => abort.abort();
    signal?.addEventListener('abort', stop, { once: true });
    const timeout = setTimeout(stop, 25_000);
    try {
      if (signal?.aborted) throw new Error('同步已取消');
      const response = await this.fetcher(url, { method, headers, body, signal: abort.signal,
        credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' });
      if (Number(response.headers.get('content-length')) > MAX_DOCUMENT * 1.5) throw new Error('远端同步文件超过大小限制');
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      if (reader) {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > MAX_DOCUMENT * 1.5) { await reader.cancel(); throw new Error('远端同步文件超过大小限制'); }
            chunks.push(value);
          }
        } finally { reader.releaseLock(); }
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const part of chunks) { bytes.set(part, offset); offset += part.length; }
      return { status: response.status, headers: response.headers, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
    } catch (error) {
      if (signal?.aborted) throw new Error('同步已取消');
      if (abort.signal.aborted) throw new Error('同步请求超时，请稍后重试');
      if (error instanceof TypeError) throw new Error('无法连接同步服务，请检查网络、HTTPS 和服务端跨域配置');
      throw error;
    } finally { clearTimeout(timeout); signal?.removeEventListener('abort', stop); }
  }
  private assertStatus(response: HttpReply, allowed: number[]) {
    if ([409, 412].includes(response.status)) throw new SyncConflictError('远端数据刚刚变化，正在重新合并');
    if (!allowed.includes(response.status)) throw new Error(`同步服务返回 HTTP ${response.status}`);
  }
  private githubHeaders() { return { Authorization: `Bearer ${this.config.token.trim()}`, Accept: 'application/vnd.github+json' }; }
  private githubRepo() { return `${endpoint(this.config).href.replace(/\/$/, '')}/repos/${this.config.repo.split('/').map(encode).join('/')}`; }
  private async checkGithub(signal?: AbortSignal) {
    if (!this.config.token.trim()) throw new Error('请输入仅授权目标私有仓库的 Token');
    const repo = await this.request(this.githubRepo(), 'GET', this.githubHeaders(), undefined, signal);
    this.assertStatus(repo, [200]);
    const info = JSON.parse(repo.text);
    if (info.private !== true) throw new Error('为保护任务隐私，网页版只允许同步到私有 GitHub 仓库');
    this.branch = this.config.branch.trim() || info.default_branch;
    if (!this.branch || /[\u0000-\u001f]/.test(this.branch)) throw new Error('GitHub 分支无效');
    const branch = await this.request(`${this.githubRepo()}/branches/${encode(this.branch)}`, 'GET', this.githubHeaders(), undefined, signal);
    this.assertStatus(branch, [200]);
  }
  private objectUrl(path: string): URL {
    const base = endpoint(this.config).href.replace(/\/$/, '');
    return new URL(`${base}/${this.config.provider === 's3' ? `${encode(this.config.bucket)}/` : ''}${encodePath(path)}`);
  }
  private async objectRequest(path: string, method: string, body = '', signal?: AbortSignal, condition?: [string, string]) {
    const url = this.objectUrl(path);
    let headers: Record<string, string>;
    if (this.config.provider === 's3') {
      if (!this.config.accessKey || !this.config.secretKey) throw new Error('S3 同步需要 bucket / accessKey / secretKey');
      headers = await signS3(this.config, url, method, body, new Date(), condition);
    } else {
      if (this.config.username.includes(':')) throw new Error('WebDAV 用户名不能包含冒号');
      headers = { Authorization: `Basic ${toBase64(encoder.encode(`${this.config.username}:${this.config.password}`))}` };
      if (condition) headers[condition[0]] = condition[1];
    }
    if (method === 'PUT') headers['Content-Type'] = 'application/json';
    return this.request(url.href, method, headers, method === 'GET' ? undefined : body, signal);
  }
  private async readPath(path: string, signal?: AbortSignal): Promise<RemoteSnapshot> {
    if (this.config.provider === 'github') {
      const response = await this.request(`${this.githubRepo()}/contents/${encodePath(path)}?ref=${encode(this.branch)}`, 'GET', this.githubHeaders(), undefined, signal);
      if (response.status === 404) return { document: null, revision: null, legacy: false };
      this.assertStatus(response, [200]);
      const file = JSON.parse(response.text);
      if (file.type !== 'file' || file.encoding !== 'base64' || typeof file.content !== 'string' || typeof file.sha !== 'string') {
        throw new Error('GitHub 同步文件过大或内容无效，请检查目标文件');
      }
      const text = new TextDecoder('utf-8', { fatal: true }).decode(fromBase64(file.content.replace(/\s/g, ''), MAX_DOCUMENT));
      return { document: parseDocument(text), revision: file.sha, legacy: false };
    }
    const response = await this.objectRequest(path, 'GET', '', signal);
    if (response.status === 404) return { document: null, revision: null, legacy: false };
    this.assertStatus(response, [200]);
    return { document: parseDocument(response.text), revision: response.headers.get('etag'), legacy: false };
  }
  async read(signal?: AbortSignal): Promise<RemoteSnapshot> {
    if (this.config.provider === 'github') await this.checkGithub(signal);
    const current = await this.readPath(syncFilePath(this.config), signal);
    if (current.document) return current;
    const legacyPath = this.config.path.trim() || 'peoples-todo-sync.json';
    if (legacyPath !== syncFilePath(this.config)) {
      const legacy = await this.readPath(legacyPath, signal);
      if (legacy.document) return { ...legacy, revision: null, legacy: true };
    }
    return current;
  }
  async write(document: SyncDocument, previous: RemoteSnapshot, signal?: AbortSignal): Promise<void> {
    const body = JSON.stringify(document, null, 2);
    if (encoder.encode(body).length > MAX_DOCUMENT) throw new Error('远端同步文件超过大小限制');
    const path = syncFilePath(this.config);
    if (this.config.provider === 'github') {
      if (!this.branch) await this.checkGithub(signal);
      const response = await this.request(`${this.githubRepo()}/contents/${encodePath(path)}`, 'PUT', { ...this.githubHeaders(), 'Content-Type': 'application/json' },
        JSON.stringify({ message: 'sync: peoples-todo', content: toBase64(encoder.encode(body)), branch: this.branch,
          ...(previous.revision ? { sha: previous.revision } : {}) }), signal);
      this.assertStatus(response, [200, 201]);
      return;
    }
    if (previous.legacy && document.attachments.some(a => !a.deletedAt)) throw new Error('旧同步目录含附件，请先用原生版完成目录迁移');
    if (previous.document && !previous.legacy && (!previous.revision || previous.revision.startsWith('W/'))) {
      throw new Error('同步服务未提供可用 ETag；请配置跨域暴露 ETag 和条件写入，避免覆盖其他设备');
    }
    if (this.config.provider === 'webdav') {
      const segments = path.split('/').slice(0, -1);
      for (let i = 1; i <= segments.length; i++) {
        const response = await this.objectRequest(segments.slice(0, i).join('/') + '/', 'MKCOL', '', signal);
        this.assertStatus(response, [200, 201, 204, 405]);
      }
    }
    const condition: [string, string] = previous.revision ? ['if-match', previous.revision] : ['if-none-match', '*'];
    const response = await this.objectRequest(path, 'PUT', body, signal, condition);
    this.assertStatus(response, [200, 201, 204]);
  }
}
