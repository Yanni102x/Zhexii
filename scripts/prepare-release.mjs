import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { projectRoot } from './public-files.mjs';
import { checkVersion } from './check-version.mjs';

if (process.platform !== 'win32') throw new Error('The current release collector supports Windows x64 only.');
const version = checkVersion();
const { productName, mainBinaryName } = JSON.parse(readFileSync(resolve(projectRoot, 'src-tauri/tauri.conf.json'), 'utf8'));
if (process.env.CARGO_TARGET_DIR && !isAbsolute(process.env.CARGO_TARGET_DIR)) throw new Error('Use an absolute CARGO_TARGET_DIR for release collection.');
const target = resolve(projectRoot, process.env.CARGO_TARGET_DIR || 'src-tauri/target');
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--output' || !args[1])) throw new Error('Usage: pnpm release:prepare [--output <new-directory>]');
const output = args.length ? resolve(projectRoot, args[1]) : resolve(projectRoot, 'release', `v${version}`);
if (existsSync(output)) throw new Error('Release output already exists; choose a new --output directory. Nothing was overwritten.');
const sources = [
  [resolve(target, `release/${mainBinaryName}.exe`), `${productName}-${version}-windows-x64.exe`],
  [resolve(target, `release/bundle/nsis/${productName}_${version}_x64-setup.exe`), `${productName}-${version}-windows-x64-setup.exe`],
];
for (const [source] of sources) if (!existsSync(source) || !statSync(source).isFile()) throw new Error('Expected build artifact missing; run pnpm app:build first.');
const executable = readFileSync(sources[0][0]);
const offset = executable.readUInt32LE(0x3c);
if (executable.subarray(offset, offset + 4).toString('hex') !== '50450000' || executable.readUInt16LE(offset + 4) !== 0x8664) throw new Error('Expected an x64 Windows executable.');
for (const [source] of sources) {
  const actual = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-Item -LiteralPath $env:PEOPLES_TODO_RELEASE_FILE).VersionInfo | Select-Object ProductVersion,ProductName | ConvertTo-Json -Compress'], {
    encoding: 'utf8', env: { ...process.env, PEOPLES_TODO_RELEASE_FILE: source },
  }).trim());
  if (actual.ProductVersion !== version || actual.ProductName !== productName) throw new Error('Artifact product name or version does not match source; rebuild before collecting.');
}
mkdirSync(output, { recursive: true });
const hashes = [];
for (const [source, name] of sources) {
  const destination = resolve(output, name);
  copyFileSync(source, destination);
  hashes.push(`${createHash('sha256').update(readFileSync(destination)).digest('hex')}  ${name}`);
}
const license = readFileSync(resolve(projectRoot, 'LICENSE'));
writeFileSync(resolve(output, 'LICENSE'), license);
hashes.push(`${createHash('sha256').update(license).digest('hex')}  LICENSE`);
writeFileSync(resolve(output, 'SHA256SUMS.txt'), `${hashes.join('\n')}\n`);
writeFileSync(resolve(output, 'README.txt'), [
  `${productName} ${version} - Windows x64`,
  'The standalone EXE requires WebView2 Runtime and stores data in the current user application data directory.',
  'No user database, backup, sync configuration or signing credentials are included.',
  'These binaries are not code-signed unless the distributor separately signs and verifies them.',
  'Source code is licensed under MIT. Preserve copyright and license notices when redistributing.',
  '',
].join('\n'));
console.log(`Collected ${sources.length} exact artifacts, LICENSE and SHA256SUMS.txt in ${relative(projectRoot, output)}`);
