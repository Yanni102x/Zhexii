import { readdirSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const publicEntries = [
  '.gitattributes', '.gitignore', '.github',
  'README.md', 'CONTRIBUTING.md', 'SECURITY.md',
  'LICENSE', 'LICENSE.md', 'NOTICE', 'NOTICE.md',
  'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
  'index.html', 'tsconfig.json', 'vite.config.ts', 'vite.desktop.config.ts',
  'config', 'docs', 'scripts', 'src', 'tests', 'public/THIRD_PARTY_NOTICES.txt',
  'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock', 'src-tauri/build.rs',
  'src-tauri/tauri.conf.json', 'src-tauri/tauri.android.conf.json', 'src-tauri/capabilities',
  'src-tauri/migrations', 'src-tauri/icons', 'src-tauri/src',
];

const excludedDirectories = new Set([
  '.git', 'node_modules', 'target', 'dist', 'dist-web', 'gen', 'release', 'coverage',
  '.local', '.publish', '.tmp', 'tmp', 'temp', 'scratch',
  'backups', 'user-data', 'local-data', 'files', 'logs',
  '.playwright-cli', 'output', '.idea', '.vscode', '.ssh', '.aws', '.azure',
]);
const generatedOrPrivate = /(?:\.db(?:-.*)?|\.sqlite3?(?:-.*)?|\.exe|\.msi|\.appx|\.msix|\.apk|\.aab|\.zip|\.7z|\.tar|\.gz|\.log|\.har|\.dmp|\.dump|\.pem|\.key|\.p12|\.pfx|\.jks|\.keystore|\.pdb|\.map|\.bak|\.orig|\.swp|\.tsbuildinfo)$/i;

/** 按目录、文件名和扩展名识别本机配置、凭据及生成数据，返回禁止公开导出的原因。 */
export function privateFileReason(file) {
  file = file.replaceAll('\\', '/');
  const name = file.split('/').at(-1);
  if (file.split('/').some(/* 任一路径段命中本机或生成目录即可排除整条路径 */ (part) => excludedDirectories.has(part.toLowerCase()))) return 'local or generated directory';
  // Export walks public directories directly, including ignored files within them.
  if (/\.local$/i.test(name) || /(?:^|\/)\.cargo\/config(?:\.toml)?$/i.test(file)) return 'machine-specific configuration';
  if (/^(?:\.DS_Store|Thumbs\.db|Desktop\.ini)$/i.test(name)) return 'local filesystem metadata';
  if (/^\.env(?:\.|$)/i.test(name) && !/\.example$/i.test(name)) return 'environment configuration';
  if (/^(?:\.npmrc|\.netrc|_netrc|\.pypirc|\.gitconfig|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?|credentials(?:\.toml)?|peoples-todo-sync\.json|local\.properties|google-services\.json|GoogleService-Info\.plist)$/i.test(name)) return 'credential or local configuration';
  if (/(?:^|\.)(?:local|private|secret|secrets)\.(?:json|ya?ml|toml|ini)$/i.test(name)) return 'private configuration';
  if (/备份|\.snapshot\.json$/i.test(name)) return 'user backup';
  if (['notification-binding.dat', 'wechat-notification-session.dat'].includes(name.toLowerCase())) return 'encrypted notification credentials';
  if (generatedOrPrivate.test(name)) return 'private data, key or generated binary';
  return null;
}

/** 遍历明确允许的公开入口并返回排序后的文件列表；拒绝私有内容、越界路径和符号链接。 */
export function collectPublicFiles(root = projectRoot) {
  root = realpathSync(root);
  const files = [];
  /** 检查条目及其祖先的路径边界，递归收集普通文件，遇到不允许的条目立即抛错。 */
  function visit(absolute) {
    const name = relative(root, absolute).split(sep).join('/');
    if (privateFileReason(name)) throw new Error(`Private/generated file found in public source: ${name}`);
    // publicEntries 包含多层路径，必须同时检查祖先，防止目录链接绕过边界。
    for (let path = absolute; path !== root; path = dirname(path)) {
      const rel = relative(root, path);
      if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) throw new Error('Public source path escapes the project.');
      if (lstatSync(path).isSymbolicLink()) throw new Error(`Symbolic links are not exported: ${name}`);
    }
    const stat = lstatSync(absolute);
    if (stat.isDirectory()) {
      for (const child of readdirSync(absolute).sort()) visit(resolve(absolute, child));
    } else if (stat.isFile()) {
      files.push(name);
    } else throw new Error(`Unsupported file type in public source: ${name}`);
  }
  for (const entry of publicEntries) {
    const absolute = resolve(root, entry);
    try { lstatSync(absolute); } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    visit(absolute);
  }
  return files.sort();
}
