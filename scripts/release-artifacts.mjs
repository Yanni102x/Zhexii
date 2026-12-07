import { constants, closeSync, copyFileSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { MAX_UPDATE_METADATA, verifyUpdateMetadata } from './update-signature.mjs';

export const UNSIGNED_REVIEW_MARKER = 'UPDATE-REVIEW-ONLY.txt';
export const UNSIGNED_REVIEW_TEXT = 'UNSIGNED REVIEW ONLY - NOT FOR UPDATE OR RELEASE\n';

/** 校验版本与单层产物名，返回当前版本唯一允许交付的文件名。 */
export function releaseFileNames(version) {
  if (typeof version !== 'string' || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?$/.test(version) || version.trim() !== version) throw new Error('Invalid release version.');
  return {
    gui: `Zhexii-${version}-windows-x64.exe`,
    installer: `Zhexii-${version}-windows-x64-setup.exe`,
    notes: `release-notes-v${version}.md`,
    metadata: `Zhexii-${version}-windows-x64-update.json`,
    signature: `Zhexii-${version}-windows-x64-update.json.sig`,
  };
}

/** 拒绝路径分隔符、特殊名称、控制字符及 Windows 路径别名。 */
export function validateArtifactName(name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.trim() !== name || name.includes('..') || name.endsWith('.') || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name)) throw new Error('Invalid release artifact name.');
  return name;
}

/** 只规划本次版本的固定构建路径，不搜索旧版本、快照或用户目录。 */
export function releaseArtifactPlan({ version, productName, mainBinaryName }) {
  const names = releaseFileNames(version);
  if (productName !== 'Zhexii') throw new Error('Unexpected release product name.');
  validateArtifactName(mainBinaryName);
  return [
    { base: 'target', path: `release/${mainBinaryName}.exe`, name: names.gui, x64: true, metadata: true },
    { base: 'target', path: `release/bundle/nsis/${productName}_${version}_x64-setup.exe`, name: names.installer, metadata: true, pe: true },
    { base: 'target', path: 'release/arclet-agent.exe', name: 'arclet-agent.exe', x64: true, optional: true },
    { base: 'root', path: 'LICENSE', name: 'LICENSE' },
    { base: 'root', path: 'public/THIRD_PARTY_NOTICES.txt', name: 'THIRD_PARTY_NOTICES.txt' },
    { base: 'root', path: `docs/${names.notes}`, name: names.notes, optional: true },
  ];
}

/** 校验 DOS、PE 与可选头边界；仅 GUI 和 Agent 要求 AMD64/PE32+。 */
export function validatePe(bytes, { x64 = false } = {}) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 64 || bytes.readUInt16LE(0) !== 0x5a4d) throw new Error('Expected a Windows PE executable.');
  const offset = bytes.readUInt32LE(0x3c);
  if (offset < 64 || offset > bytes.length - 26 || bytes.readUInt32LE(offset) !== 0x00004550) throw new Error('Invalid Windows PE header.');
  const machine = bytes.readUInt16LE(offset + 4);
  const size = bytes.readUInt16LE(offset + 20);
  const magic = bytes.readUInt16LE(offset + 24);
  if (size < 2 || size > bytes.length - offset - 24 || !((machine === 0x8664 && magic === 0x20b) || (machine === 0x14c && magic === 0x10b))) throw new Error('Invalid Windows PE optional header.');
  if (x64 && machine !== 0x8664) throw new Error('Expected an x64 Windows payload.');
}

/** 计算原始字节的 SHA-256，不做文本换行或编码归一化。 */
export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** 为所有交付字节生成排序且仅含单层文件名的完整校验清单。 */
export function createChecksumManifest(files) {
  const lines = [];
  for (const name of [...files.keys()].sort()) {
    validateArtifactName(name);
    if (name === 'SHA256SUMS.txt') throw new Error('The checksum manifest cannot hash itself.');
    lines.push(`${sha256(files.get(name))}  ${name}`);
  }
  if (!lines.length) throw new Error('Release artifacts are empty.');
  return `${lines.join('\n')}\n`;
}

/** 校验严格文件集合、全量摘要与 PE，并按明确模式验证签名或不可发布审阅标记。 */
export function verifyReleaseArtifacts(files, manifest, version, { trustedPublicKeys = [], unsignedReview = false } = {}) {
  if (typeof unsignedReview !== 'boolean') throw new Error('unsignedReview must be an explicit boolean.');
  const names = releaseFileNames(version);
  const required = [names.gui, names.installer, 'LICENSE', 'THIRD_PARTY_NOTICES.txt', 'README.txt', ...(unsignedReview ? [UNSIGNED_REVIEW_MARKER] : [names.metadata, names.signature])];
  const allowed = new Set([...required, 'arclet-agent.exe', names.notes]);
  for (const [name, bytes] of files) {
    validateArtifactName(name);
    if (!allowed.has(name) || !Buffer.isBuffer(bytes) || !bytes.length) throw new Error('Unexpected or empty release artifact.');
  }
  for (const name of required) if (!files.has(name)) throw new Error('Required release artifact missing.');
  if (typeof manifest !== 'string' || !manifest.endsWith('\n')) throw new Error('Invalid checksum manifest.');
  const listed = new Set();
  for (const line of manifest.replaceAll('\r\n', '\n').slice(0, -1).split('\n')) {
    const match = /^([a-f0-9]{64})  ([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(line);
    if (!match || match[0] !== line) throw new Error('Invalid checksum manifest entry.');
    const [, hash, name] = match;
    validateArtifactName(name);
    if (listed.has(name) || !files.has(name) || sha256(files.get(name)) !== hash) throw new Error('Duplicate, unknown or mismatched checksum entry.');
    listed.add(name);
  }
  if (listed.size !== files.size) throw new Error('Checksum manifest must cover every release artifact.');
  validatePe(files.get(names.gui), { x64: true });
  validatePe(files.get(names.installer)); // NSIS 的引导程序可以是 PE32，不能套用 payload 的 x64 要求。
  if (files.has('arclet-agent.exe')) validatePe(files.get('arclet-agent.exe'), { x64: true });
  if (unsignedReview) {
    if (!files.get(UNSIGNED_REVIEW_MARKER).equals(Buffer.from(UNSIGNED_REVIEW_TEXT))) throw new Error('Invalid unsigned review marker.');
  } else {
    verifyUpdateMetadata({ metadataBytes: files.get(names.metadata), signatureBytes: files.get(names.signature), trustedPublicKeys, version, installerName: names.installer, installerBytes: files.get(names.installer) });
  }
  return { files: [...files.keys()].sort(), installer: names.installer, notes: files.has(names.notes) ? names.notes : 'README.txt', signed: !unsignedReview, releaseEligible: !unsignedReview };
}

/** 只忽略确实不存在的可选条目，损坏链接或其他访问错误必须失败。 */
function statOrMissing(path) {
  try { return lstatSync(path); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** 检查路径及所有现有祖先，阻止目录链接把固定输入或输出重定向到别处。 */
function rejectLinkedPath(path) {
  for (let current = resolve(path); ; current = dirname(current)) {
    if (statOrMissing(current)?.isSymbolicLink()) throw new Error('Symbolic links are not allowed in release paths.');
    if (dirname(current) === current) break;
  }
}

/** 从拒绝链接的普通文件句柄进行有界读取，避免侧车或信任配置触发无界内存分配。 */
export function readBoundedReleaseInput(path, maximum) {
  if (!Number.isSafeInteger(maximum) || maximum < 1) throw new Error('Invalid release input size limit.');
  rejectLinkedPath(path);
  const before = lstatSync(path);
  if (!before.isFile() || before.size < 1 || before.size > maximum) throw new Error('Expected a bounded ordinary release input file.');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== before.size || stat.dev !== before.dev || stat.ino !== before.ino) throw new Error('Release input changed before reading.');
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(fd, bytes, length, bytes.length - length, null);
      if (!read) break;
      length += read;
    }
    if (length !== stat.size) throw new Error('Release input size changed while reading.');
    return bytes.subarray(0, length);
  } finally { closeSync(fd); }
}

/** 读取计划内的普通文件；相对路径必须留在明确的构建或项目根目录。 */
function readPlannedArtifact(base, entry) {
  const source = resolve(base, entry.path);
  const inside = relative(resolve(base), source);
  if (isAbsolute(inside) || inside === '..' || inside.startsWith(`..${sep}`)) throw new Error('Release source path escapes its root.');
  rejectLinkedPath(source);
  const stat = statOrMissing(source);
  if (!stat && entry.optional) return null;
  if (!stat?.isFile()) throw new Error('Expected build artifact or release notice missing; build before collecting.');
  const bytes = readFileSync(source);
  if (!bytes.length) throw new Error('Release artifact must not be empty.');
  return { ...entry, source, bytes };
}

/** 生成准确基础说明；只记录文件用途和限制，不嵌入本机路径或用户配置。 */
function releaseReadme(version, hasAgent, hasNotes) {
  const names = releaseFileNames(version);
  return Buffer.from([
    `Zhexii ${version} - Windows x64`,
    `Install or update using ${names.installer}; close the application before running setup.`,
    `${names.gui} is the standalone GUI and requires WebView2 Runtime.`,
    'The application uses the current user application data directory; these files are not a user backup.',
    hasAgent ? 'arclet-agent.exe is the optional local MCP stdio agent; it is not started by this collector.' : 'No optional Agent executable was present in this build output.',
    'No user database, snapshots, backups, sync configuration or signing credentials are included.',
    'Updates require valid Ed25519 installer metadata and signature; this does not authenticate every other asset.',
    'If UPDATE-REVIEW-ONLY.txt is present, this is unsigned development review material and is not eligible for update or release publishing.',
    'Windows Authenticode signing is not guaranteed; verify the distributor and SHA256SUMS.txt before use.',
    'Source code is licensed under MIT. Preserve LICENSE and THIRD_PARTY_NOTICES.txt when redistributing.',
    hasNotes ? `Version-specific source release notes are included as ${names.notes}.` : 'No version-specific source release notes were supplied. This README is the basic release description.',
    '',
  ].join('\n'));
}

/** 从固定输入收集一次构建；默认先验签，只有显式审阅模式可生成不可发布的未签名资产。 */
export function collectReleaseArtifacts({ root, target, output, version, productName, mainBinaryName, readVersionInfo, signedUpdate, trustedPublicKeys = [], unsignedReview = false }) {
  if (typeof unsignedReview !== 'boolean') throw new Error('unsignedReview must be an explicit boolean.');
  if (unsignedReview && signedUpdate !== undefined) throw new Error('Unsigned review cannot include signed update sidecars.');
  if (!unsignedReview && (!signedUpdate || !Array.isArray(trustedPublicKeys) || !trustedPublicKeys.length)) throw new Error('Trusted public keys and signed update sidecars are required.');
  const verification = { trustedPublicKeys, unsignedReview };
  const plan = releaseArtifactPlan({ version, productName, mainBinaryName });
  output = resolve(output);
  rejectLinkedPath(output);
  if (statOrMissing(output)) throw new Error('Release output already exists; nothing was overwritten.');
  const entries = [];
  for (const entry of plan) {
    const artifact = readPlannedArtifact(entry.base === 'root' ? root : target, entry);
    if (!artifact) continue;
    if (entry.x64 || entry.pe) validatePe(artifact.bytes, { x64: !!entry.x64 });
    if (entry.metadata) {
      if (typeof readVersionInfo !== 'function') throw new Error('Windows product metadata validation is required.');
      const actual = readVersionInfo(artifact.source);
      if (actual?.ProductVersion !== version || actual?.ProductName !== productName) throw new Error('Artifact product name or version does not match source; rebuild before collecting.');
    }
    entries.push(artifact);
  }
  const files = new Map();
  for (const entry of entries) files.set(entry.name, entry.bytes);
  const names = releaseFileNames(version);
  files.set('README.txt', releaseReadme(version, files.has('arclet-agent.exe'), files.has(names.notes)));
  const generated = new Map([['README.txt', files.get('README.txt')]]);
  if (unsignedReview) generated.set(UNSIGNED_REVIEW_MARKER, Buffer.from(UNSIGNED_REVIEW_TEXT));
  else {
    generated.set(names.metadata, Buffer.isBuffer(signedUpdate.metadata) ? Buffer.from(signedUpdate.metadata) : signedUpdate.metadata);
    generated.set(names.signature, Buffer.isBuffer(signedUpdate.signature) ? Buffer.from(signedUpdate.signature) : signedUpdate.signature);
  }
  for (const [name, bytes] of generated) files.set(name, bytes);
  const manifest = createChecksumManifest(files);
  verifyReleaseArtifacts(files, manifest, version, verification);
  mkdirSync(dirname(output), { recursive: true });
  mkdirSync(output); // 非递归独占创建；并发收集或已有目录都不能被覆盖。
  for (const entry of entries) {
    const destination = resolve(output, entry.name);
    copyFileSync(entry.source, destination, constants.COPYFILE_EXCL);
    if (!readFileSync(destination).equals(entry.bytes)) throw new Error('Copied artifact bytes differ from the validated source.');
  }
  for (const [name, bytes] of generated) {
    const destination = resolve(output, name);
    writeFileSync(destination, bytes, { flag: 'wx' });
    if (!readFileSync(destination).equals(bytes)) throw new Error('Written release sidecar bytes differ from validated input.');
  }
  // 所有资产和侧车均回读成功后才独占写入清单，避免提前出现完成标志。
  verifyReleaseArtifacts(new Map([...files].map(/* 按最终磁盘字节复核后再生成完成清单 */ ([name]) => [name, readFileSync(resolve(output, name))])), manifest, version, verification);
  writeFileSync(resolve(output, 'SHA256SUMS.txt'), manifest, { flag: 'wx' });
  return verifyReleaseDirectory(output, version, verification);
}

/** 回读普通文件目录，限制侧车与清单大小，并重新执行全量摘要和签名身份验证。 */
export function verifyReleaseDirectory(output, version, options = {}) {
  rejectLinkedPath(output);
  const names = releaseFileNames(version);
  const files = new Map();
  let manifest;
  for (const name of readdirSync(output)) {
    validateArtifactName(name);
    const file = resolve(output, name);
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Only regular files are allowed in release output.');
    if (name === 'SHA256SUMS.txt') manifest = readBoundedReleaseInput(file, 64 * 1024).toString('utf8');
    else if (name === names.metadata) files.set(name, readBoundedReleaseInput(file, MAX_UPDATE_METADATA));
    else if (name === names.signature) files.set(name, readBoundedReleaseInput(file, 64));
    else files.set(name, readFileSync(file));
  }
  return verifyReleaseArtifacts(files, manifest, version, options);
}
