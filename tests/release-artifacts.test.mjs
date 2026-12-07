import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import {
  collectReleaseArtifacts, createChecksumManifest, releaseArtifactPlan, releaseFileNames,
  validateArtifactName, validatePe, verifyReleaseArtifacts, verifyReleaseDirectory, readBoundedReleaseInput,
  UNSIGNED_REVIEW_MARKER, UNSIGNED_REVIEW_TEXT,
} from '../scripts/release-artifacts.mjs';
import { buildUpdateMetadata, parseUpdateTrustText, signUpdateMetadata } from '../scripts/update-signature.mjs';
import { parseReleaseArguments } from '../scripts/prepare-release.mjs';

/** 在显式测试根目录下保留合成夹具，避免接触真实构建、用户数据库或凭据。 */
function temporary() {
  const base = path.resolve(process.env.PEOPLES_TODO_TEST_TMP || tmpdir());
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, 'release-artifacts-'));
}

/** 写入合成夹具并创建所需父目录，不覆盖项目内的任何文件。 */
function write(root, name, bytes) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes, { flag: 'wx' });
  return file;
}

/** 构造含 DOS、PE、COFF 与可选头的最小测试字节，不执行测试 EXE。 */
function pe(x64 = true) {
  const bytes = Buffer.alloc(512);
  bytes.writeUInt16LE(0x5a4d, 0);
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.writeUInt32LE(0x00004550, 0x80);
  bytes.writeUInt16LE(x64 ? 0x8664 : 0x14c, 0x84);
  bytes.writeUInt16LE(x64 ? 240 : 224, 0x94);
  bytes.writeUInt16LE(x64 ? 0x20b : 0x10b, 0x98);
  return bytes;
}

/** 创建独立的固定路径构建夹具，用注入元数据替代真实 PowerShell 命令。 */
function fixture({ version = '2.3.4', agent = true, notes = true, unsignedReview = false } = {}) {
  const base = temporary();
  const root = path.join(base, 'source');
  const target = path.join(base, 'target');
  const output = path.join(base, 'output');
  const metadataFiles = [];
  const options = {
    root, target, output, version, productName: 'Zhexii', mainBinaryName: 'Zhexii',
    /** 记录仅对 GUI 与安装包进行的产品元数据校验。 */
    readVersionInfo(file) {
      metadataFiles.push(file);
      return { ProductVersion: version, ProductName: 'Zhexii' };
    },
  };
  for (const entry of releaseArtifactPlan(options)) {
    if (entry.name === 'arclet-agent.exe' && !agent) continue;
    if (entry.name.endsWith('.md') && !notes) continue;
    const bytes = entry.x64 ? pe() : entry.pe ? pe(false) : Buffer.from(`Synthetic ${entry.name}\r\n`);
    write(entry.base === 'root' ? root : target, entry.path, bytes);
  }
  if (unsignedReview) {
    options.unsignedReview = true;
    options.trustedPublicKeys = [];
    return { ...options, options, metadataFiles };
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  options.trustedPublicKeys = [Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url')];
  const names = releaseFileNames(version);
  const installerBytes = fs.readFileSync(path.join(target, `release/bundle/nsis/Zhexii_${version}_x64-setup.exe`));
  const metadata = buildUpdateMetadata({ version, installerName: names.installer, installerBytes });
  options.signedUpdate = { metadata, signature: signUpdateMetadata(metadata, privateKey) };
  return { ...options, options, metadataFiles };
}

/** 读取已收集的文件集合与原始清单，供纯逻辑用例制造独立异常。 */
function collectedFiles(output) {
  const files = new Map();
  for (const name of fs.readdirSync(output)) {
    if (name !== 'SHA256SUMS.txt') files.set(name, fs.readFileSync(path.join(output, name)));
  }
  return { files, manifest: fs.readFileSync(path.join(output, 'SHA256SUMS.txt'), 'utf8') };
}

/** 从 workflow 取出仅作离线校验的函数，始终不执行下载和发布部分。 */
function publisherVerifier() {
  const workflow = fs.readFileSync(new URL('../.github/workflows/build-windows.yml', import.meta.url), 'utf8');
  const code = workflow.match(/\/\/ 离线校验函数开始[^\n]*\n([\s\S]*?)\s*\/\/ 离线校验函数结束。/);
  assert.ok(code, 'The no-checkout publisher must retain its independently testable verifier');
  const verify = new Function('fs', 'path', 'crypto', `${code[1]}\nreturn verifyDownloadedRelease;`)(fs, path, crypto);
  /** 由测试显式注入原始公钥，转换成 publisher 的公共配置结构；生产调用不使用此适配器。 */
  return (directory, version, keys = [], unsignedReview = false) => verify(directory, version, { schema: 1, keys: keys.map(/* 为每个独立测试公钥分配稳定且唯一的配置标识 */ (key, index) => ({ id: `test-${index}`, publicKey: key.toString('base64') })) }, unsignedReview);
}

test('collection selects only the exact build, includes optional Agent/notes and hashes every delivered byte', /* 验证真实固定资产选择、逐字节复制以及 README 和 notes 均进入完整清单 */ () => {
  const f = fixture();
  write(f.target, 'release/Zhexii-old.exe', pe());
  write(f.target, 'release/bundle/nsis/Zhexii_2.3.3_x64-setup.exe', pe(false));
  write(f.target, 'release/backup.snapshot.json', 'synthetic data that must not ship');
  write(f.root, 'docs/release-notes-v2.3.3.md', 'old notes that must not ship');
  const result = collectReleaseArtifacts(f.options);
  const names = releaseFileNames(f.version);
  assert.equal(result.installer, 'Zhexii-2.3.4-windows-x64-setup.exe');
  assert.equal(result.notes, names.notes);
  assert.deepEqual(result.files, ['LICENSE', 'README.txt', 'THIRD_PARTY_NOTICES.txt', names.installer, names.gui, names.metadata, names.signature, 'arclet-agent.exe', names.notes].sort());
  assert.equal(result.signed, true);
  assert.equal(result.releaseEligible, true);
  assert.equal(f.metadataFiles.length, 2);
  assert.equal(f.metadataFiles.includes(path.join(f.target, 'release/arclet-agent.exe')), false);
  const { files, manifest } = collectedFiles(f.output);
  assert.equal(manifest.split('\n').filter(Boolean).length, files.size);
  for (const [name, bytes] of files) {
    assert.ok(manifest.includes(`${crypto.createHash('sha256').update(bytes).digest('hex')}  ${name}\n`));
    assert.equal(manifest.includes(f.root), false);
    assert.equal(manifest.includes(f.target), false);
  }
  for (const entry of releaseArtifactPlan(f.options)) {
    assert.deepEqual(files.get(entry.name), fs.readFileSync(path.join(entry.base === 'root' ? f.root : f.target, entry.path)));
  }
  assert.doesNotMatch(files.get('README.txt').toString(), /[A-Z]:[\\/]/);
  assert.equal(manifest.includes('  SHA256SUMS.txt'), false);
  assert.deepEqual(verifyReleaseDirectory(f.output, f.version, f.options), result);
  const published = publisherVerifier()(f.output, f.version, f.trustedPublicKeys);
  assert.equal(published.notes, path.join(f.output, names.notes));
  assert.deepEqual(published.assets.map(/* 对比发布列表中所有单层文件名 */ (file) => path.basename(file)), [...result.files, 'SHA256SUMS.txt'].sort());
});

test('Agent and source notes are optional but README fallback is accurate and hashed', /* 验证缺少可选资产时采用准确基础说明且未来发布使用 README 作为正文 */ () => {
  const f = fixture({ version: '10.20.30', agent: false, notes: false });
  const result = collectReleaseArtifacts(f.options);
  assert.equal(result.files.length, 7);
  assert.equal(result.notes, 'README.txt');
  const { files, manifest } = collectedFiles(f.output);
  assert.match(files.get('README.txt').toString(), /No optional Agent executable was present/);
  assert.match(files.get('README.txt').toString(), /No version-specific source release notes were supplied/);
  assert.ok(manifest.includes('  README.txt\n'));
  assert.equal(publisherVerifier()(f.output, f.version, f.trustedPublicKeys).notes, path.join(f.output, 'README.txt'));
});

test('only payloads require x64; the valid 32-bit NSIS stub remains accepted', /* 验证 x86 NSIS 引导程序有效而 GUI 和 Agent 必须为 AMD64 PE32+ */ () => {
  validatePe(pe(), { x64: true });
  validatePe(pe(false));
  assert.throws(/* 拒绝 32 位 payload */ () => validatePe(pe(false), { x64: true }), /x64/);
  for (const name of ['gui', 'agent']) {
    const f = fixture();
    const file = name === 'gui' ? 'release/Zhexii.exe' : 'release/arclet-agent.exe';
    fs.writeFileSync(path.join(f.target, file), pe(false));
    assert.throws(/* 存在的错误架构资产不能被静默跳过 */ () => collectReleaseArtifacts(f.options), /x64/);
    assert.equal(fs.existsSync(f.output), false);
  }
  const corrupt = [Buffer.alloc(0), Buffer.alloc(63), Buffer.alloc(128), pe().subarray(0, 100)];
  const badOffset = pe();
  badOffset.writeUInt32LE(0xffffffff, 0x3c);
  corrupt.push(badOffset);
  const badMagic = pe();
  badMagic.writeUInt16LE(0x10b, 0x98);
  corrupt.push(badMagic);
  for (const bytes of corrupt) assert.throws(/* 损坏或截断头必须给出校验错误而非越界读取 */ () => validatePe(bytes, { x64: true }), /PE|Windows/);
});

test('each delivered file is mandatory in the checksum manifest and any changed bytes fail', /* 验证遗漏任一文件或篡改其字节均失败，包含全部文档与可选 Agent */ () => {
  const f = fixture();
  collectReleaseArtifacts(f.options);
  const { files, manifest } = collectedFiles(f.output);
  for (const [name, bytes] of files) {
    const changed = new Map(files);
    changed.set(name, Buffer.concat([bytes, Buffer.from('changed')]));
    assert.throws(/* 独立验证每种交付资产的字节变化都会使摘要失配 */ () => verifyReleaseArtifacts(changed, manifest, f.version, f.options), /checksum/);
    const omitted = manifest.split('\n').filter(/* 只去掉当前资产的哈希行，保留文件本身 */ (line) => !line.endsWith(`  ${name}`)).join('\n');
    assert.throws(/* 不能省略 README、notes、声明或 Agent 的哈希 */ () => verifyReleaseArtifacts(files, omitted, f.version, f.options), /every release artifact/);
  }
  assert.throws(/* 拒绝重复清单条目 */ () => verifyReleaseArtifacts(files, manifest + manifest.split('\n')[0] + '\n', f.version, f.options), /Duplicate/);
  assert.throws(/* 不允许清单自身进入被校验列表 */ () => createChecksumManifest(new Map([['SHA256SUMS.txt', Buffer.from('x')]])), /itself/);
  assert.throws(/* 纯函数也要拒绝额外的旧安装包 */ () => verifyReleaseArtifacts(new Map([...files, ['Zhexii-2.3.3-windows-x64-setup.exe', pe(false)]]), manifest, f.version, f.options), /Unexpected/);
  assert.deepEqual(verifyReleaseArtifacts(files, manifest.replaceAll('\n', '\r\n'), f.version, f.options).files, [...files.keys()].sort());
});

test('unsafe names, versions and checksum paths cannot escape or inject release commands', /* 验证绝对路径、穿越、Windows 别名、换行和 shell 字符均不能成为产物名或版本 */ () => {
  for (const name of ['../LICENSE', '..\\LICENSE', '/LICENSE', 'C:\\LICENSE', 'LICENSE:stream', '--help', '.hidden', 'LICENSE\n', 'LICENSE\r', 'file.', 'NUL.txt', 'CON', 'sub/file', 'a b', 'a#label']) {
    assert.throws(/* 清单构造入口拒绝非法单层名称 */ () => createChecksumManifest(new Map([[name, Buffer.from('x')]])), /Invalid/);
    assert.throws(/* 文件名校验不得接受 Windows 或 Unix 路径 */ () => validateArtifactName(name), /Invalid/);
  }
  for (const version of ['v1.2.3', '01.2.3', '1.2', '1.2.3\n', '1.2.3/../4', '1.2.3;echo', '1.2.3+build']) {
    assert.throws(/* 标签注入或路径片段不能混入版本 */ () => releaseFileNames(version), /Invalid/);
  }
  assert.throws(/* 源二进制名称同样不能包含越界路径 */ () => releaseArtifactPlan({ version: '1.2.3', productName: 'Zhexii', mainBinaryName: '../Zhexii' }), /Invalid/);
  const f = fixture();
  collectReleaseArtifacts(f.options);
  const { files, manifest } = collectedFiles(f.output);
  for (const name of ['../LICENSE', '..\\LICENSE', '/LICENSE', 'C:LICENSE', 'SHA256SUMS.txt']) {
    const extra = `${'0'.repeat(64)}  ${name}\n`;
    assert.throws(/* 不可信清单条目必须在任何路径读取前被拒绝 */ () => verifyReleaseArtifacts(files, manifest + extra, f.version, f.options), /Invalid|unknown/);
  }
});

test('missing exact inputs and metadata mismatches fail before creating any output', /* 验证不会回退选择旧资产，并保留 GUI 与安装包的产品名和版本校验 */ () => {
  const missing = fixture();
  fs.renameSync(path.join(missing.target, 'release/bundle/nsis/Zhexii_2.3.4_x64-setup.exe'), path.join(missing.target, 'release/bundle/nsis/Zhexii_2.3.3_x64-setup.exe'));
  assert.throws(/* 只有旧 NSIS 产物时必须要求重新构建 */ () => collectReleaseArtifacts(missing.options), /missing/);
  assert.equal(fs.existsSync(missing.output), false);
  for (const field of ['ProductVersion', 'ProductName']) {
    for (const mismatchAt of [1, 2]) {
      const f = fixture();
      let calls = 0;
      f.options.readVersionInfo = /** 分别制造 GUI 或安装包的过期产品元数据 */ () => {
        calls++;
        return { ProductVersion: f.version, ProductName: 'Zhexii', ...(calls === mismatchAt ? { [field]: 'wrong' } : {}) };
      };
      assert.throws(/* 任一原有元数据校验失配都不能收集 */ () => collectReleaseArtifacts(f.options), /product name or version/);
      assert.equal(fs.existsSync(f.output), false);
    }
  }
  const noNotice = fixture();
  fs.renameSync(path.join(noNotice.root, 'public/THIRD_PARTY_NOTICES.txt'), path.join(noNotice.root, 'public/old-notices.txt'));
  assert.throws(/* 第三方声明不是可选资产 */ () => collectReleaseArtifacts(noNotice.options), /missing/);
  assert.equal(fs.existsSync(noNotice.output), false);
});

test('an existing output file or directory is never overwritten or inspected as a new release', /* 验证输出文件、目录及二次收集均不能被覆盖 */ () => {
  for (const directory of [true, false]) {
    const f = fixture();
    const sentinel = directory ? write(f.output, 'sentinel.txt', 'keep') : write(path.dirname(f.output), path.basename(f.output), 'keep');
    assert.throws(/* 独占输出保护在读取真实元数据之前触发 */ () => collectReleaseArtifacts(f.options), /already exists/);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
    assert.equal(f.metadataFiles.length, 0);
  }
  const f = fixture();
  collectReleaseArtifacts(f.options);
  const before = fs.readFileSync(path.join(f.output, 'SHA256SUMS.txt'));
  assert.throws(/* 重复运行不得覆盖前一次清单 */ () => collectReleaseArtifacts(f.options), /already exists/);
  assert.deepEqual(fs.readFileSync(path.join(f.output, 'SHA256SUMS.txt')), before);
});

test('optional assets that exist but are invalid cannot be silently omitted', /* 验证 Agent 或 notes 已存在时必须是可读的普通有效文件 */ () => {
  const agent = fixture({ agent: false });
  fs.mkdirSync(path.join(agent.target, 'release/arclet-agent.exe'));
  assert.throws(/* 同名目录不能冒充可选 Agent */ () => collectReleaseArtifacts(agent.options), /missing/);
  assert.equal(fs.existsSync(agent.output), false);
  const notes = fixture({ notes: false });
  fs.mkdirSync(path.join(notes.root, `docs/release-notes-v${notes.version}.md`), { recursive: true });
  assert.throws(/* 同名目录不能冒充发布说明 */ () => collectReleaseArtifacts(notes.options), /missing/);
  assert.equal(fs.existsSync(notes.output), false);
});

test('directory links in inputs or output ancestors are rejected', /* 验证固定来源与输出路径的目录链接均无法重定向收集 */ () => {
  const f = fixture();
  const other = path.join(path.dirname(f.target), 'other-build');
  fs.renameSync(path.join(f.target, 'release'), other);
  fs.symlinkSync(other, path.join(f.target, 'release'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(/* 来源祖先链接即使指向有效 PE 也不能收集 */ () => collectReleaseArtifacts(f.options), /Symbolic links/);
  assert.equal(fs.existsSync(f.output), false);
  const output = fixture();
  const outside = path.join(path.dirname(output.target), 'outside');
  fs.mkdirSync(outside);
  const alias = path.join(path.dirname(output.target), 'alias');
  fs.symlinkSync(outside, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(/* 输出祖先链接不能借 --output 绕过检查 */ () => collectReleaseArtifacts({ ...output.options, output: path.join(alias, 'new') }), /Symbolic links/);
  assert.equal(fs.existsSync(path.join(outside, 'new')), false);
});

test('a source changed after validation fails the byte-for-byte copy check', /* 验证读取后被替换的真实输入不会得到一个看似成功的校验清单 */ () => {
  const f = fixture();
  const original = f.options.readVersionInfo;
  f.options.readVersionInfo = /** 在读取元数据时模拟构建文件被并发修改 */ (file) => {
    const metadata = original(file);
    fs.appendFileSync(file, 'changed after reading');
    return metadata;
  };
  assert.throws(/* 字节不一致必须失败且不能生成最终 SHA 清单 */ () => collectReleaseArtifacts(f.options), /Copied artifact bytes/);
  assert.equal(fs.existsSync(path.join(f.output, 'SHA256SUMS.txt')), false);
});

test('the no-checkout publisher rejects missing, extra, linked, nested or unhashed assets', /* 离线运行 workflow 的同一校验函数，验证严格路径、完整清单及 payload 架构门禁 */ () => {
  const verify = publisherVerifier();
  for (const mutation of ['missing', 'extra', 'nested', 'unhashed', 'duplicate', 'tampered', 'x86-agent', 'notes', 'linked']) {
    const f = fixture();
    collectReleaseArtifacts(f.options);
    const names = releaseFileNames(f.version);
    const manifest = path.join(f.output, 'SHA256SUMS.txt');
    if (mutation === 'missing') fs.renameSync(path.join(f.output, names.installer), path.join(f.output, 'old-setup.exe'));
    if (mutation === 'extra') write(f.output, 'other-setup.exe', pe(false));
    if (mutation === 'nested') fs.mkdirSync(path.join(f.output, 'nested'));
    if (mutation === 'unhashed') fs.writeFileSync(manifest, fs.readFileSync(manifest, 'utf8').replace(/^.*  README.txt\n/m, ''));
    if (mutation === 'duplicate') fs.appendFileSync(manifest, fs.readFileSync(manifest, 'utf8').split('\n')[0] + '\n');
    if (mutation === 'tampered') fs.appendFileSync(path.join(f.output, 'THIRD_PARTY_NOTICES.txt'), 'changed');
    if (mutation === 'x86-agent') {
      fs.writeFileSync(path.join(f.output, 'arclet-agent.exe'), pe(false));
      fs.writeFileSync(manifest, createChecksumManifest(collectedFiles(f.output).files));
    }
    if (mutation === 'notes') {
      const bytes = collectedFiles(f.output);
      fs.writeFileSync(manifest, bytes.manifest + `${'0'.repeat(64)}  ../release-notes.md\n`);
    }
    if (mutation === 'linked') {
      const other = path.join(path.dirname(f.output), 'other-release');
      fs.renameSync(f.output, other);
      fs.symlinkSync(other, f.output, process.platform === 'win32' ? 'junction' : 'dir');
    }
    assert.throws(/* 各种不完整或不安全的下载结果都必须在 gh release create 之前失败 */ () => verify(f.output, f.version, f.trustedPublicKeys));
  }
});

test('signed collector rejects absent trust, missing sidecars and wrong signatures before output', /* 无钥、缺签或错钥必须在任何输出目录创建前失败 */ () => {
  for (const mutation of ['trust', 'sidecars', 'signature', 'wrong-key', 'metadata', 'large']) {
    const f = fixture();
    if (mutation === 'trust') f.options.trustedPublicKeys = [];
    if (mutation === 'sidecars') f.options.signedUpdate = undefined;
    if (mutation === 'signature') f.options.signedUpdate.signature = undefined;
    if (mutation === 'wrong-key') f.options.trustedPublicKeys = [Buffer.from(crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x, 'base64url')];
    if (mutation === 'metadata') f.options.signedUpdate.metadata = Buffer.from(f.options.signedUpdate.metadata.toString().replace('2.3.4', '2.3.5'));
    if (mutation === 'large') f.options.signedUpdate.metadata = Buffer.alloc(16 * 1024 + 1);
    assert.throws(/* 不可信发布材料绝不能产生看似完成的输出 */ () => collectReleaseArtifacts(f.options));
    assert.equal(fs.existsSync(f.output), false);
  }
});

test('rewritten checksums cannot authorize tampered installer or signed sidecars in collector or publisher', /* 攻击者同时重算外部 SHA 清单仍无法替换独立签名绑定的安装包 */ () => {
  const publish = publisherVerifier();
  for (const mutation of ['installer', 'metadata', 'signature', 'missing-signature', 'wrong-key']) {
    const f = fixture();
    collectReleaseArtifacts(f.options);
    const names = releaseFileNames(f.version);
    const { files } = collectedFiles(f.output);
    let trustedPublicKeys = f.trustedPublicKeys;
    if (mutation === 'wrong-key') trustedPublicKeys = [Buffer.from(crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x, 'base64url')];
    else if (mutation === 'missing-signature') {
      files.delete(names.signature);
      fs.renameSync(path.join(f.output, names.signature), path.join(path.dirname(f.output), 'removed-signature.bin'));
    } else {
      const name = mutation === 'installer' ? names.installer : mutation === 'metadata' ? names.metadata : names.signature;
      const bytes = Buffer.from(files.get(name));
      bytes[mutation === 'installer' ? bytes.length - 1 : 0] ^= 1;
      files.set(name, bytes);
      fs.writeFileSync(path.join(f.output, name), bytes);
    }
    const manifest = createChecksumManifest(files);
    fs.writeFileSync(path.join(f.output, 'SHA256SUMS.txt'), manifest);
    assert.throws(/* 完整且匹配的 SHA 清单不构成签名授权 */ () => verifyReleaseArtifacts(files, manifest, f.version, { trustedPublicKeys }));
    assert.throws(/* 目录回读必须重新验签而非复用先前成功结果 */ () => verifyReleaseDirectory(f.output, f.version, { trustedPublicKeys }));
    assert.throws(/* 无 checkout 发布端同样独立检查签名 */ () => publish(f.output, f.version, trustedPublicKeys));
  }
});

test('explicit unsigned review is marked, completely hashed and never eligible for signed verification or publishing', /* 审阅模式不能作为默认签名失败后的回退，也不能混入签名侧车 */ () => {
  const f = fixture();
  const options = { ...f.options, unsignedReview: true, signedUpdate: undefined, trustedPublicKeys: [] };
  const result = collectReleaseArtifacts(options);
  assert.equal(result.signed, false);
  assert.equal(result.releaseEligible, false);
  const { files, manifest } = collectedFiles(f.output);
  assert.equal(files.get(UNSIGNED_REVIEW_MARKER).toString(), UNSIGNED_REVIEW_TEXT);
  assert.match(files.get('README.txt').toString(), /If UPDATE-REVIEW-ONLY\.txt is present, this is unsigned development review material/);
  // 同一说明可随外部合法签名晋级；是否仍是审阅包由强制标记资产和严格文件集合共同决定。
  assert.equal(publisherVerifier()(f.output, f.version, [], true).assets.length, files.size + 1);
  assert.ok(manifest.includes(`  ${UNSIGNED_REVIEW_MARKER}\n`));
  assert.equal(files.has(releaseFileNames(f.version).metadata), false);
  assert.deepEqual(verifyReleaseDirectory(f.output, f.version, { unsignedReview: true }), result);
  assert.throws(/* 默认验证模式不能接受未签名审阅资产 */ () => verifyReleaseDirectory(f.output, f.version, f.options));
  assert.throws(/* publisher 绝不能发布带审阅标记的资产 */ () => publisherVerifier()(f.output, f.version, f.trustedPublicKeys));
  const mixed = fixture();
  assert.throws(/* 显式审阅模式也必须拒绝同时提供签名侧车 */ () => collectReleaseArtifacts({ ...mixed.options, unsignedReview: true }), /cannot include/);
  assert.equal(fs.existsSync(mixed.output), false);
  const invalid = new Map(files);
  invalid.set(UNSIGNED_REVIEW_MARKER, Buffer.from('signed release'));
  assert.throws(/* 审阅标记必须是规定原文字节而非任意非空文件 */ () => verifyReleaseArtifacts(invalid, createChecksumManifest(invalid), f.version, { unsignedReview: true }), /marker/);
  const prerelease = fixture({ version: '2.3.4-beta.1', unsignedReview: true });
  const review = collectReleaseArtifacts(prerelease.options);
  assert.equal(review.signed, false);
  assert.equal(review.releaseEligible, false);
  assert.throws(/* 开发预发布版本不能进入稳定更新发布协议 */ () => publisherVerifier()(prerelease.output, prerelease.version, f.trustedPublicKeys));
});

test('CLI accepts only explicit paired sidecars or unsigned review and bounds ordinary-file reads', /* 参数解析不启动外部命令，侧车读取拒绝目录、链接和超限内容 */ () => {
  assert.deepEqual(parseReleaseArguments(['--metadata', 'm.json', '--output', 'out', '--signature', 'm.sig']), { unsignedReview: false, metadata: 'm.json', output: 'out', signature: 'm.sig' });
  assert.deepEqual(parseReleaseArguments(['--unsigned-review']), { unsignedReview: true });
  for (const args of [[], ['--metadata', 'm'], ['--signature', 's'], ['--unsigned-review', '--metadata', 'm', '--signature', 's'], ['--unsigned-review', '--unsigned-review'], ['--output', 'a', '--output', 'b', '--unsigned-review'], ['--private-key', 'x'], ['--metadata', '--signature', 's']]) assert.throws(/* 禁止未知参数、缺失值、重复选项及隐式无签模式 */ () => parseReleaseArguments(args), /Usage/);
  const base = temporary();
  const file = write(base, 'sidecar.bin', Buffer.alloc(64, 7));
  assert.equal(readBoundedReleaseInput(file, 64).length, 64);
  assert.throws(/* 精确上限前置检查 */ () => readBoundedReleaseInput(file, 63), /bounded ordinary/);
  assert.throws(/* 目录不能代替普通侧车文件 */ () => readBoundedReleaseInput(base, 64), /bounded ordinary/);
  const empty = write(base, 'empty.bin', Buffer.alloc(0));
  assert.throws(/* 空输入不是有效侧车 */ () => readBoundedReleaseInput(empty, 64), /bounded ordinary/);
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside);
  write(outside, 'input.bin', Buffer.alloc(64));
  const alias = path.join(base, 'alias');
  fs.symlinkSync(outside, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(/* 有效大小也不能绕过祖先链接拒绝 */ () => readBoundedReleaseInput(path.join(alias, 'input.bin'), 64), /Symbolic links/);
});

test('publisher source-run binding and strict Base64 decoding reject unrelated or altered inputs', /* 离线执行第二阶段的数据门禁，确认同标签当前提交与同一成功构建的绑定 */ () => {
  const workflow = fs.readFileSync(new URL('../.github/workflows/build-windows.yml', import.meta.url), 'utf8');
  const code = workflow.match(/\/\/ 发布上下文校验开始[^\n]*\n([\s\S]*?)\s*\/\/ 发布上下文校验结束。/);
  assert.ok(code);
  const { verifySourceRun, decodeSignatureInput } = new Function(`${code[1]}\nreturn { verifySourceRun, decodeSignatureInput };`)();
  const context = { repo: 'Yanni102x/Zhexii', event: 'workflow_dispatch', tag: 'v2.3.4', ref: 'refs/tags/v2.3.4', run: '123', workflowId: 77, tagCommit: 'a'.repeat(40), dispatchCommit: 'a'.repeat(40) };
  const source = { id: 123, repository: { full_name: context.repo }, event: 'push', status: 'completed', conclusion: 'success', path: '.github/workflows/build-windows.yml', workflow_id: 77, head_branch: context.tag, head_sha: context.tagCommit, run_number: 9, run_attempt: 1 };
  assert.equal(verifySourceRun(source, context), 'zhexii-windows-x64-unsigned-review-9');
  for (const delta of [{ id: 124 }, { repository: { full_name: 'other/repo' } }, { event: 'pull_request' }, { conclusion: 'failure' }, { status: 'in_progress' }, { path: '.github/workflows/other.yml' }, { workflow_id: 78 }, { head_branch: 'main' }, { head_sha: 'b'.repeat(40) }, { run_number: 0 }, { run_attempt: 0 }]) assert.throws(/* 不相关、失败、重指标签或错误工作流的运行均不能签名晋级 */ () => verifySourceRun({ ...source, ...delta }, context), /source run/);
  for (const delta of [{ event: 'push' }, { tag: 'v2.3.4-rc' }, { ref: 'refs/heads/main' }, { run: '00123' }, { repo: 'other/repo' }, { dispatchCommit: 'b'.repeat(40) }]) assert.throws(/* 当前发布上下文本身也必须满足固定仓库、稳定标签和调度提交约束 */ () => verifySourceRun(source, { ...context, ...delta }), /source run/);
  const bytes = Buffer.alloc(64, 7);
  assert.deepEqual(decodeSignatureInput(bytes.toString('base64'), 64, 64), bytes);
  for (const value of ['', bytes.toString('base64') + '\n', bytes.toString('base64').slice(0, -2), Buffer.alloc(63).toString('base64'), Buffer.alloc(65).toString('base64')]) assert.throws(/* 用户给定侧车必须满足标准 Base64 和原始签名精确长度 */ () => decodeSignatureInput(value, 64, 64), /Base64|length/);
  const trust = workflow.match(/const PUBLISHER_TRUST = (\{[^\n]+\});/);
  assert.ok(trust);
  const rawConfig = fs.readFileSync(new URL('../config/update-trust.json', import.meta.url));
  parseUpdateTrustText(rawConfig);
  const publicConfig = JSON.parse(rawConfig.toString('utf8'));
  assert.deepEqual(new Function(`return (${trust[1]});`)(), publicConfig);
});

test('workflow keeps pinned actions, read-only builds and strict tag-only publishing without checkout', /* 验证 workflow 权限、事件隔离和命令参数，并仅用 Node 解析完整内联脚本语法 */ () => {
  const workflow = fs.readFileSync(new URL('../.github/workflows/build-windows.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const release = workflow.split('\n  release:\n')[1];
  assert.ok(release);
  assert.match(workflow, /permissions:\n  contents: read/);
  assert.match(release, /needs: windows-x64/);
  assert.match(release, /github\.event_name == 'workflow_dispatch'/);
  assert.match(release, /github\.ref_type == 'tag'/);
  assert.match(release, /github\.repository == 'Yanni102x\/Zhexii'/);
  assert.match(release, /inputs\.source_run_id != ''/);
  assert.match(release, /inputs\.release_tag == github\.ref_name/);
  assert.match(release, /source\.event !== 'push'/);
  assert.match(release, /source\.head_sha !== context\.tagCommit/);
  assert.match(release, /source\.workflow_id !== context\.workflowId/);
  assert.match(workflow, /pnpm release:prepare --unsigned-review/);
  assert.match(workflow, /\\Av\(\?:0\|\[1-9\]\[0-9\]\*\)/);
  assert.match(release, /permissions:\n      actions: read\n      contents: write/);
  assert.match(release, /GH_TOKEN: \$\{\{ github.token \}\}/);
  assert.doesNotMatch(release, /uses:|checkout|secrets\./);
  assert.match(release, /\['run', 'download', run, '--repo', repo, '--name', artifact/);
  assert.match(release, /'--verify-tag', '--latest', '--title'/);
  assert.match(release, /'--notes-file', verified.notes, \.\.\.verified.assets/);
  assert.match(release, /if \(existing.includes\(tag\)\) throw/);
  assert.doesNotMatch(release, /--clobber|shell: pwsh|git push/);
  assert.deepEqual([...workflow.matchAll(/uses: ([^\n]+)/g)].map(/* 保证没有引入未经核实的新 action SHA */ (match) => match[1].split(' #')[0]), [
    'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
    'actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1',
    'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9',
  ]);
  const script = release.match(/          node --input-type=module <<'NODE'\n([\s\S]*?)\n          NODE/);
  assert.ok(script);
  execFileSync(process.execPath, ['--input-type=module', '--check'], { input: script[1].replace(/^          /gm, '') });
});
