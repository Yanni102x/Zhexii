import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { collectPublicFiles, privateFileReason, projectRoot } from './public-files.mjs';
import { scanSourceBytes } from './source-content.mjs';

/** 审计公开源码的内容、编码和导出边界；严格模式另查目录内多余文件，返回问题而不输出命中值。 */
export function auditPublicSource(root = projectRoot, { strict = false } = {}) {
  const files = collectPublicFiles(root);
  const findings = [];
  let textFiles = 0;
  for (const file of files) {
    const bytes = readFileSync(resolve(root, file));
    if (bytes.length > 2 * 1024 * 1024) findings.push({ file, issue: 'unexpected source file larger than 2 MiB' });
    const scan = scanSourceBytes(file, bytes);
    if (scan.text) textFiles++;
    findings.push(...scan.findings.map(/* 为字节扫描的问题补上所属公开文件路径 */ finding => ({ file, ...finding })));
  }
  if (strict) {
    const allowed = new Set(files);
    /** 递归检查严格导出目录，记录私有路径、符号链接及公开清单之外的条目。 */
    const visit = (directory, prefix = '') => {
      for (const entry of readdirSync(directory)) {
        const name = prefix + entry;
        const path = resolve(directory, entry);
        const stat = lstatSync(path);
        const reason = privateFileReason(name);
        if (stat.isSymbolicLink() || reason) findings.push({ file: name, issue: reason ?? 'symbolic link in export' });
        else if (stat.isDirectory()) visit(path, `${name}/`);
        else if (!stat.isFile() || !allowed.has(name)) findings.push({ file: name, issue: 'not in public source export policy' });
      }
    };
    visit(root);
  }
  // A source file outside the explicit export policy must be reviewed before publishing.
  try {
    // 无 .git 的导出不能误读父目录的仓库。
    if (!existsSync(resolve(root, '.git'))) return { files: files.length, textFiles, findings };
    const candidates = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).split('\0').filter(Boolean);
    const allowed = new Set(files);
    for (const file of new Set(candidates)) {
      try { readFileSync(resolve(root, file)); } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'EISDIR') continue;
        throw error;
      }
      const reason = privateFileReason(file);
      if (reason || !allowed.has(file)) findings.push({ file, issue: reason ?? 'not in public source export policy' });
    }
  } catch (error) {
    // Clean exports intentionally have no Git metadata.
    if (error.code === 'ENOENT' && !existsSync(resolve(root, '.git'))) {
      // Git is optional for a clean source export; its public file policy still applies.
    } else if (!String(error.stderr ?? '').includes('not a git repository')) {
      throw error;
    }
  }
  return { files: files.length, textFiles, findings };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 1 || args[0] !== '--strict')) throw new Error('Usage: pnpm privacy:check [--strict]');
    const report = auditPublicSource(projectRoot, { strict: args[0] === '--strict' });
    console.log(JSON.stringify(report, null, 2));
    console.log('Scope: current public files, source encodings and icon metadata. No matched values are printed. Git history and unknown secrets are outside this check.');
    if (report.findings.length) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
