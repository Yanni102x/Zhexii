import { readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { projectRoot } from './public-files.mjs';
import { checkVersion } from './check-version.mjs';
import { collectReleaseArtifacts, readBoundedReleaseInput } from './release-artifacts.mjs';
import { MAX_UPDATE_METADATA, parseUpdateTrustText } from './update-signature.mjs';

/** 仅接受明确成对的侧车路径或显式未签名审阅模式，拒绝重复、未知和隐式回退参数。 */
export function parseReleaseArguments(args) {
  const options = { unsignedReview: false };
  const usage = 'Usage: pnpm release:prepare [--output <new-directory>] (--metadata <file> --signature <file> | --unsigned-review)';
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === '--unsigned-review' && !options.unsignedReview) options.unsignedReview = true;
    else if (['--output', '--metadata', '--signature'].includes(flag)) {
      const key = flag.slice(2);
      const value = args[++index];
      if (options[key] !== undefined || typeof value !== 'string' || !value || value.startsWith('--')) throw new Error(usage);
      options[key] = value;
    } else throw new Error(usage);
  }
  const paired = options.metadata !== undefined && options.signature !== undefined;
  if (options.unsignedReview ? options.metadata !== undefined || options.signature !== undefined : !paired) throw new Error(usage);
  return options;
}

/** 入口只读固定公共信任配置和用户显式侧车文件，绝不搜索或读取签名私钥。 */
function prepareRelease() {
  const args = parseReleaseArguments(process.argv.slice(2));
  if (process.platform !== 'win32') throw new Error('The current release collector supports Windows x64 only.');
  const version = checkVersion();
  const { productName, mainBinaryName } = JSON.parse(readFileSync(resolve(projectRoot, 'src-tauri/tauri.conf.json'), 'utf8'));
  if (process.env.CARGO_TARGET_DIR && !isAbsolute(process.env.CARGO_TARGET_DIR)) throw new Error('Use an absolute CARGO_TARGET_DIR for release collection.');
  const target = resolve(projectRoot, process.env.CARGO_TARGET_DIR || 'src-tauri/target');
  const output = args.output ? resolve(projectRoot, args.output) : resolve(projectRoot, 'release', `v${version}`);
  const trustedPublicKeys = args.unsignedReview ? [] : parseUpdateTrustText(readBoundedReleaseInput(resolve(projectRoot, 'config/update-trust.json'), 16 * 1024));
  const signedUpdate = args.unsignedReview ? undefined : {
    metadata: readBoundedReleaseInput(resolve(projectRoot, args.metadata), MAX_UPDATE_METADATA),
    signature: readBoundedReleaseInput(resolve(projectRoot, args.signature), 64),
  };
  const result = collectReleaseArtifacts({
    root: projectRoot, target, output, version, productName, mainBinaryName,
    trustedPublicKeys, signedUpdate, unsignedReview: args.unsignedReview,
    /** 仅在真实收集时读取 GUI 与安装包的 Windows 产品元数据，导入纯模块不执行命令。 */
    readVersionInfo(source) {
      return JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-Item -LiteralPath $env:PEOPLES_TODO_RELEASE_FILE).VersionInfo | Select-Object ProductVersion,ProductName | ConvertTo-Json -Compress'], {
        encoding: 'utf8', env: { ...process.env, PEOPLES_TODO_RELEASE_FILE: source },
      }).trim());
    },
  });
  console.log(`Collected and verified ${result.files.length} exact files plus SHA256SUMS.txt in ${relative(projectRoot, output)}; signed=${result.signed}, releaseEligible=${result.releaseEligible}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) prepareRelease();
