import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { auditPublicSource } from './check-public-source.mjs';
import { collectPublicFiles, projectRoot } from './public-files.mjs';

/** 将审计通过的公开源码复制到项目外的新目录，复查后写入哈希清单；拒绝覆盖或包含原项目的输出。 */
export function exportSource(destination, root = projectRoot) {
  const output = resolve(destination);
  if (existsSync(output)) throw new Error('Output already exists; choose a new empty destination. Nothing was overwritten.');
  const parent = dirname(output);
  if (!existsSync(parent)) throw new Error('Create the parent destination directory first.');
  const actualOutput = resolve(realpathSync(parent), basename(output));
  const realRoot = realpathSync(root);
  /** 判断相对路径是否越出基准目录，兼容跨盘产生的绝对路径。 */
  const isOutside = (value) => isAbsolute(value) || value === '..' || value.startsWith(`..${sep}`);
  const rel = relative(realRoot, actualOutput);
  if (!rel || !isOutside(rel)) throw new Error('Export must be outside the working project.');
  const nestedInOutput = relative(actualOutput, realRoot);
  if (!nestedInOutput || !isOutside(nestedInOutput)) throw new Error('Export cannot contain the original project.');
  if (existsSync(`${actualOutput}.manifest.json`)) throw new Error('Export manifest already exists; choose a new destination.');
  const audit = auditPublicSource(realRoot);
  if (audit.findings.length) throw new Error(`Public source check failed; run pnpm privacy:check (${audit.findings.length} finding(s)).`);
  const files = collectPublicFiles(realRoot);
  mkdirSync(actualOutput);
  const manifest = [];
  for (const file of files) {
    const source = resolve(realRoot, file);
    const target = resolve(actualOutput, file);
    mkdirSync(dirname(target), { recursive: true });
    const bytes = readFileSync(source);
    // 只复制内容，不继承作者、权限或额外数据流等文件系统元数据。
    writeFileSync(target, bytes, { flag: 'wx' });
    manifest.push({ path: file, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  // 对实际输出再次全量检查，失败时不生成可发布的校验清单。
  const exportedAudit = auditPublicSource(actualOutput, { strict: true });
  if (exportedAudit.findings.length) throw new Error('Export verification failed. Do not publish this output.');
  writeFileSync(`${actualOutput}.manifest.json`, JSON.stringify({ format: 'peoples-todo/public-source', version: 1, files: manifest }, null, 2) + '\n', { flag: 'wx' });
  return { output: actualOutput, files: files.length, gitHistoryIncluded: false, userDataIncluded: false, verified: true, manifest: `${actualOutput}.manifest.json` };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args[0] !== '--output' || args.length !== 2 || !args[1]) {
    console.error('Usage: pnpm source:export --output <new-directory-outside-project>');
    process.exitCode = 1;
  } else {
    try { console.log(JSON.stringify(exportSource(args[1]), null, 2)); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}
