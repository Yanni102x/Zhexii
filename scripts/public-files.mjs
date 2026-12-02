import { readdirSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const publicEntries = [
  '.gitattributes', '.gitignore', '.github',
  'README.md', 'CONTRIBUTING.md', 'SECURITY.md',
  'LICENSE', 'LICENSE.md', 'NOTICE', 'NOTICE.md',
  'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
  'index.html', 'tsconfig.json', 'vite.config.ts',
  'config', 'docs', 'scripts', 'src', 'tests',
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

export function privateFileReason(file) {
  file = file.replaceAll('\\', '/');
  const name = file.split('/').at(-1);
  if (file.split('/').some((part) => excludedDirectories.has(part.toLowerCase()))) return 'local or generated directory';
  // Export walks public directories directly, including ignored files within them.
  if (/\.local$/i.test(name) || /(?:^|\/)\.cargo\/config(?:\.toml)?$/i.test(file)) return 'machine-specific configuration';
  if (/^(?:\.DS_Store|Thumbs\.db|Desktop\.ini)$/i.test(name)) return 'local filesystem metadata';
  if (/^\.env(?:\.|$)/i.test(name) && !/\.example$/i.test(name)) return 'environment configuration';
  if (/^(?:\.npmrc|\.netrc|_netrc|\.pypirc|\.gitconfig|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?|credentials(?:\.toml)?|peoples-todo-sync\.json|local\.properties|google-services\.json|GoogleService-Info\.plist)$/i.test(name)) return 'credential or local configuration';
  if (/(?:^|\.)(?:local|private|secret|secrets)\.(?:json|ya?ml|toml|ini)$/i.test(name)) return 'private configuration';
  if (/备份|\.snapshot\.json$/i.test(name)) return 'user backup';
  if (generatedOrPrivate.test(name)) return 'private data, key or generated binary';
  return null;
}

export function collectPublicFiles(root = projectRoot) {
  root = realpathSync(root);
  const files = [];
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
