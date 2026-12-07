import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { parseUpdateTrustText } from '../scripts/update-signature.mjs';

const workflow = fs.readFileSync(new URL('../.github/workflows/build-windows.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const verifierCode = workflow.match(/\/\/ 离线校验函数开始[^\n]*\n([\s\S]*?)\s*\/\/ 离线校验函数结束。/)[1];
const verify = new Function('fs', 'path', 'crypto', `${verifierCode}\nreturn verifyDownloadedRelease;`)(fs, path, crypto);
const contextCode = workflow.match(/\/\/ 发布上下文校验开始[^\n]*\n([\s\S]*?)\s*\/\/ 发布上下文校验结束。/)[1];
const { verifySourceRun, decodeSignatureInput } = new Function(`${contextCode}\nreturn { verifySourceRun, decodeSignatureInput };`)();

/** 构造仅供静态验收的 PE 头，不运行任何安装器或产品代码。 */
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

/** 只用进程内临时 Ed25519 私钥生成合成发布材料，私钥不落盘。 */
function fixture() {
  assert.ok(process.env.PEOPLES_TODO_TEST_TMP, 'Set an explicit isolated fixture directory');
  fs.mkdirSync(process.env.PEOPLES_TODO_TEST_TMP, { recursive: true });
  const directory = fs.mkdtempSync(path.join(process.env.PEOPLES_TODO_TEST_TMP, 'publisher-'));
  const version = '2.3.4';
  const installer = `Zhexii-${version}-windows-x64-setup.exe`;
  const metadataName = `Zhexii-${version}-windows-x64-update.json`;
  const pair = crypto.generateKeyPairSync('ed25519');
  const raw = Buffer.from(pair.publicKey.export({ format: 'jwk' }).x, 'base64url');
  const trust = { schema: 1, keys: [{ id: 'ephemeral-test', publicKey: raw.toString('base64') }] };
  const fields = { schema: 1, product: 'cn.peoples.todo', version, platform: 'windows', arch: 'x86_64', installer,
    size: 512, sha256: crypto.createHash('sha256').update(pe(false)).digest('hex') };
  const files = new Map([
    [`Zhexii-${version}-windows-x64.exe`, pe()], [installer, pe(false)], ['arclet-agent.exe', pe()],
    ['LICENSE', Buffer.from('Synthetic license\n')], ['THIRD_PARTY_NOTICES.txt', Buffer.from('Synthetic notices\n')],
    ['README.txt', Buffer.from('Synthetic readme\n')], [`release-notes-v${version}.md`, Buffer.from('Synthetic notes\n')],
  ]);
  /** 对指定原始字节签名，允许负例构造已签署但非法的协议内容。 */
  function signMetadata(bytes = Buffer.from(JSON.stringify(fields) + '\n')) {
    files.set(metadataName, bytes);
    files.set(`${metadataName}.sig`, crypto.sign(null, bytes, pair.privateKey));
  }
  /** 重写独立夹具与完整清单，模拟攻击者可同时改动发布附件和摘要。 */
  function persist() {
    for (const name of fs.readdirSync(directory)) fs.unlinkSync(path.join(directory, name));
    for (const [name, bytes] of files) fs.writeFileSync(path.join(directory, name), bytes);
    fs.writeFileSync(path.join(directory, 'SHA256SUMS.txt'), [...files].sort().map(/** 清单覆盖每个附件 */ ([name, bytes]) => `${crypto.createHash('sha256').update(bytes).digest('hex')}  ${name}\n`).join(''));
  }
  signMetadata();
  persist();
  return { directory, version, installer, metadataName, fields, files, trust, signMetadata, persist };
}

test('fixed embedded publisher trust exactly matches reviewed public config and remains fail closed', /* 固定信任根与源码配置完全一致，空配置不会接受测试签名 */ () => {
  const fixed = JSON.parse(workflow.match(/const PUBLISHER_TRUST = (\{[^\n]+\});/)[1].replace(/([A-Za-z]+):/g, '"$1":'));
  const rawConfig = fs.readFileSync(new URL('../config/update-trust.json', import.meta.url));
  parseUpdateTrustText(rawConfig);
  const config = JSON.parse(rawConfig.toString('utf8'));
  assert.deepEqual(fixed, config);
  const f = fixture();
  assert.throws(/* 默认无固定公钥时不得信任传入签名 */ () => verify(f.directory, f.version), /trust/);
});

test('independent publisher accepts raw signed bytes and requires both sidecars in complete SHA coverage', /* 正常路径包含签名 sidecar 并返回唯一、完全校验后的上传集合 */ () => {
  const f = fixture();
  const result = verify(f.directory, f.version, f.trust);
  assert.equal(result.assets.length, f.files.size + 1);
  assert.equal(result.notes, path.join(f.directory, `release-notes-v${f.version}.md`));
  for (const name of [f.metadataName, `${f.metadataName}.sig`]) {
    const manifest = fs.readFileSync(path.join(f.directory, 'SHA256SUMS.txt'), 'utf8');
    fs.writeFileSync(path.join(f.directory, 'SHA256SUMS.txt'), manifest.split('\n').filter(/** 只遗漏当前 sidecar 的记录 */ (line) => !line.endsWith(`  ${name}`)).join('\n'));
    assert.throws(/* 不能把签名材料从 SHA 完整覆盖中豁免 */ () => verify(f.directory, f.version, f.trust), /every release artifact/);
    f.persist();
    const bytes = f.files.get(name);
    f.files.delete(name);
    f.persist();
    assert.throws(/* 缺失任一 sidecar 必须拒绝 */ () => verify(f.directory, f.version, f.trust), /missing/);
    f.files.set(name, bytes);
    f.persist();
  }
});

test('installer or signature tampering is rejected even with a fully recomputed manifest', /* 攻击者同时控制 SHA 清单仍不能替换已签署安装包 */ () => {
  for (const mutation of ['installer', 'metadata', 'signature', 'wrong-key', 'empty', '63', '65']) {
    const f = fixture();
    if (mutation === 'installer') f.files.get(f.installer)[511] ^= 1;
    if (mutation === 'metadata') f.files.set(f.metadataName, Buffer.concat([f.files.get(f.metadataName), Buffer.from(' ')]));
    if (mutation === 'signature') f.files.get(`${f.metadataName}.sig`)[0] ^= 1;
    if (mutation === 'wrong-key') f.trust.keys[0].publicKey = Buffer.from(crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
    if (mutation === 'empty') f.trust.keys = [];
    if (mutation === '63' || mutation === '65') f.files.set(`${f.metadataName}.sig`, Buffer.alloc(Number(mutation)));
    f.persist();
    assert.throws(/* 任一篡改在 release create 之前被静态验证器拒绝 */ () => verify(f.directory, f.version, f.trust), /signature|Signed installer|trust|size/i);
  }
});

test('valid signatures cannot authorize wrong identities, malformed JSON or noncanonical v1 bytes', /* 用真实测试签名排除身份绑定与严格协议校验被验签成功掩盖 */ () => {
  for (const [field, value] of [['schema', 2], ['product', 'other'], ['version', '2.3.5'], ['platform', 'linux'], ['arch', 'x86'],
    ['installer', '../setup.exe'], ['size', '512'], ['size', 0], ['size', 512.5], ['size', 513], ['sha256', 'A'.repeat(64)], ['sha256', '0'.repeat(64)]]) {
    const f = fixture();
    f.fields[field] = value;
    f.signMetadata();
    f.persist();
    assert.throws(/* 已签署错误字段也必须拒绝 */ () => verify(f.directory, f.version, f.trust), /metadata|Signed installer/);
  }
  for (const mutation of ['unknown', 'duplicate', 'BOM', 'CRLF', 'garbage', 'oversized', 'invalid-utf8']) {
    const f = fixture();
    let raw = JSON.stringify(f.fields) + '\n';
    if (mutation === 'unknown') raw = raw.replace('{', '{"unknown":1,');
    if (mutation === 'duplicate') raw = raw.replace('{', '{"schema":1,');
    if (mutation === 'BOM') raw = '\ufeff' + raw;
    if (mutation === 'CRLF') raw = raw.replace('\n', '\r\n');
    if (mutation === 'garbage') raw += '{}';
    if (mutation === 'oversized') raw += ' '.repeat(16 * 1024);
    let bytes = Buffer.from(raw);
    if (mutation === 'invalid-utf8') bytes = Buffer.concat([bytes, Buffer.from([0xff])]);
    f.signMetadata(bytes);
    f.persist();
    assert.throws(/* 原始字节不可经 trim、重序列化或宽松 JSON 入口洗白 */ () => verify(f.directory, f.version, f.trust), /metadata|size/);
  }
});

test('reviewed trust rotation supports either fixed key while malformed or duplicate configuration fails', /* 换钥窗口最多允许两把独立固定公钥，不能宽松解析配置或信任下载钥 */ () => {
  const f = fixture();
  const unknown = Buffer.from(crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
  verify(f.directory, f.version, { schema: 1, keys: [{ id: 'old-key', publicKey: unknown }, ...f.trust.keys] });
  for (const trust of [{ schema: 2, keys: f.trust.keys }, { ...f.trust, extra: true },
    { schema: 1, keys: [...f.trust.keys, ...f.trust.keys] },
    { schema: 1, keys: [...f.trust.keys, { ...f.trust.keys[0], id: 'different-id' }] },
    { schema: 1, keys: [...f.trust.keys, { id: f.trust.keys[0].id, publicKey: unknown }] },
    { schema: 1, keys: [{ ...f.trust.keys[0], extra: true }] },
    { schema: 1, keys: [{ id: 'bad-key', publicKey: unknown + '\n' }] },
    { schema: 1, keys: [{ id: 'bad-key', publicKey: Buffer.alloc(31).toString('base64') }] }]) {
    assert.throws(/* 错误配置即使含正确签名钥也不能进入正式信任根 */ () => verify(f.directory, f.version, trust), /trust/);
  }
  assert.throws(/* 模式开关必须是原生布尔值 */ () => verify(f.directory, f.version, f.trust, 'true'), /boolean/);
});

test('independent publisher rejects extra nested linked and unhashed assets before returning upload paths', /* 保留无 checkout 发布器原有路径、白名单与清单防线 */ () => {
  for (const mutation of ['extra', 'nested', 'missing', 'unhashed', 'duplicate', 'self', 'path', 'linked', 'x86-gui']) {
    const f = fixture();
    let verificationDirectory = f.directory;
    if (mutation === 'extra') fs.writeFileSync(path.join(f.directory, 'update-verifier.mjs'), 'throw new Error("must never execute")');
    if (mutation === 'nested') fs.mkdirSync(path.join(f.directory, 'nested'));
    if (mutation === 'missing') fs.unlinkSync(path.join(f.directory, f.installer));
    if (mutation === 'linked') {
      const outside = path.join(path.dirname(f.directory), `${path.basename(f.directory)}-outside`);
      fs.symlinkSync(f.directory, outside, process.platform === 'win32' ? 'junction' : 'dir');
      verificationDirectory = outside;
    }
    if (mutation === 'x86-gui') {
      f.files.set(`Zhexii-${f.version}-windows-x64.exe`, pe(false));
      f.persist();
    }
    const manifestPath = path.join(f.directory, 'SHA256SUMS.txt');
    const manifest = fs.readFileSync(manifestPath, 'utf8');
    if (mutation === 'unhashed') fs.writeFileSync(manifestPath, manifest.replace(/^.*  README.txt\n/m, ''));
    if (mutation === 'duplicate') fs.appendFileSync(manifestPath, manifest.split('\n')[0] + '\n');
    if (mutation === 'self' || mutation === 'path') fs.appendFileSync(manifestPath, `${'0'.repeat(64)}  ${mutation === 'self' ? 'SHA256SUMS.txt' : '../LICENSE'}\n`);
    assert.throws(/* 任一危险下载结果都不能成为上传资产列表 */ () => verify(verificationDirectory, f.version, f.trust));
  }
});

test('review marker is mandatory and never allowed in a signed publication', /* 未签名审阅只可进入明确模式，正式验证器始终拒绝审阅标识 */ () => {
  const f = fixture();
  f.files.delete(f.metadataName);
  f.files.delete(`${f.metadataName}.sig`);
  f.files.set('UPDATE-REVIEW-ONLY.txt', Buffer.from('UNSIGNED REVIEW ONLY - NOT FOR UPDATE OR RELEASE\n'));
  f.persist();
  verify(f.directory, f.version, f.trust, true);
  assert.throws(/* 正式路径绝不接收未签名审阅附件 */ () => verify(f.directory, f.version, f.trust), /Unexpected/);
  f.files.set('UPDATE-REVIEW-ONLY.txt', Buffer.from('signed release\n'));
  f.persist();
  assert.throws(/* 不能用相同文件名掩盖审阅警示 */ () => verify(f.directory, f.version, f.trust, true), /marker/);
});

test('source run context requires same repository workflow stable tag and current tag commit', /* API 对象仅按严格身份授权当前签名材料对应的源构建 */ () => {
  const source = { id: 123, repository: { full_name: 'Yanni102x/Zhexii' }, event: 'push', status: 'completed', conclusion: 'success',
    path: '.github/workflows/build-windows.yml', workflow_id: 10, head_branch: 'v2.3.4', head_sha: 'a'.repeat(40), run_number: 15, run_attempt: 1 };
  const context = { repo: 'Yanni102x/Zhexii', event: 'workflow_dispatch', tag: 'v2.3.4', ref: 'refs/tags/v2.3.4', run: '123', workflowId: 10, tagCommit: 'a'.repeat(40), dispatchCommit: 'a'.repeat(40) };
  assert.equal(verifySourceRun(source, context), 'zhexii-windows-x64-unsigned-review-15');
  for (const [field, value] of [['id', 124], ['event', 'workflow_dispatch'], ['status', 'in_progress'], ['conclusion', 'failure'], ['path', 'other.yml'],
    ['workflow_id', 11], ['head_branch', 'main'], ['head_branch', 'V2.3.4'], ['head_sha', 'b'.repeat(40)], ['run_number', 0], ['run_attempt', 0], ['repository', { full_name: 'fork/Zhexii' }]]) {
    assert.throws(/* 每个来源条件都须单独拒绝 */ () => verifySourceRun({ ...source, [field]: value }, context), /source run/);
  }
  for (const [field, value] of [['repo', 'fork/Zhexii'], ['repo', 'yanni102x/Zhexii'], ['event', 'push'], ['tag', 'v2.3.4-rc1'], ['tag', 'v1000000000.3.4'], ['tag', 'v2.3.4\n'],
    ['ref', 'refs/heads/main'], ['ref', 'refs/tags/V2.3.4'], ['run', '123\n'], ['run', '0123'], ['tagCommit', 'b'.repeat(40)], ['dispatchCommit', 'b'.repeat(40)], ['workflowId', 0]]) {
    assert.throws(/* 手动签名提交不可修改来源边界 */ () => verifySourceRun(source, { ...context, [field]: value }), /source run/);
  }
});

test('public sidecar dispatch input is strictly bounded standard Base64', /* 公共输入不能用空白、非规范编码或过长内容绕过原始字节限制 */ () => {
  assert.equal(decodeSignatureInput(Buffer.alloc(64).toString('base64'), 64, 64).length, 64);
  for (const value of ['', 'AA', 'AA==\n', 'AB==', '_w==', Buffer.alloc(65).toString('base64')]) {
    assert.throws(/* 只接受标准、规范且长度正确的公开输入 */ () => decodeSignatureInput(value, 64, 64), /Invalid/);
  }
  assert.throws(/* 元数据超过十六 KiB 时提前拒绝 */ () => decodeSignatureInput(Buffer.alloc(16 * 1024 + 1).toString('base64'), 16 * 1024), /Invalid/);
});

test('full publisher flow publishes only bound signed bytes and refuses moved tags or existing releases', /* 用离线 gh 替身运行完整发布脚本，验证实际门禁顺序而不访问 GitHub */ () => {
  const release = workflow.split('\n  release:\n')[1];
  const body = release.match(/          node --input-type=module <<'NODE'\n([\s\S]*?)\n          NODE/)[1].replace(/^          /gm, '')
    .replace(/^import .*;\n/gm, '').replace('const PUBLISHER_TRUST = { schema: 1, keys: [] };', 'const PUBLISHER_TRUST = TEST_TRUST;');
  const execute = new Function('fs', 'path', 'crypto', 'execFileSync', 'process', 'TEST_TRUST', body);
  for (const mode of ['success', 'tag-moved', 'existing', 'empty-trust', 'missing-signature', 'source-wrong-commit']) {
    const f = fixture();
    const metadata = f.files.get(f.metadataName);
    const signature = f.files.get(`${f.metadataName}.sig`);
    f.files.delete(f.metadataName);
    f.files.delete(`${f.metadataName}.sig`);
    f.files.set('UPDATE-REVIEW-ONLY.txt', Buffer.from('UNSIGNED REVIEW ONLY - NOT FOR UPDATE OR RELEASE\n'));
    f.persist();
    const runner = fs.mkdtempSync(path.join(process.env.PEOPLES_TODO_TEST_TMP, 'publisher-runner-'));
    const env = { GH_REPO: 'Yanni102x/Zhexii', RELEASE_TAG: 'v2.3.4', RELEASE_RUN_ID: '123', GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF: 'refs/tags/v2.3.4', GITHUB_SHA: 'a'.repeat(40), RUNNER_TEMP: runner,
      UPDATE_METADATA_BASE64: metadata.toString('base64'), UPDATE_SIGNATURE_BASE64: mode === 'missing-signature' ? '' : signature.toString('base64') };
    let tagsRead = 0;
    let published = null;
    /** 仅实现已知 gh 参数数组的内存替身，未知命令立即失败。 */
    function gh(command, args) {
      assert.equal(command, 'gh');
      if (args[0] === 'run') {
        assert.deepEqual(args.slice(0, 8), ['run', 'download', '123', '--repo', 'Yanni102x/Zhexii', '--name', 'zhexii-windows-x64-unsigned-review-15', '--dir']);
        for (const name of fs.readdirSync(f.directory)) fs.copyFileSync(path.join(f.directory, name), path.join(args[8], name));
        return '';
      }
      if (args[0] === 'release') {
        published = args;
        return '';
      }
      assert.equal(args[0], 'api');
      if (args.includes('--paginate')) return mode === 'existing' ? 'v2.3.4\n' : '';
      const endpoint = args[1];
      if (endpoint.endsWith('actions/runs/123')) return JSON.stringify({ id: 123, repository: { full_name: 'Yanni102x/Zhexii' }, event: 'push', status: 'completed', conclusion: 'success',
        path: '.github/workflows/build-windows.yml', workflow_id: 10, head_branch: 'v2.3.4', head_sha: (mode === 'source-wrong-commit' ? 'b' : 'a').repeat(40), run_number: 15, run_attempt: 1 });
      if (endpoint.endsWith('actions/workflows/build-windows.yml')) return '{"id":10}';
      if (endpoint.endsWith('git/ref/tags/v2.3.4')) {
        tagsRead++;
        return JSON.stringify({ object: { type: 'commit', sha: (mode === 'tag-moved' && tagsRead > 1 ? 'b' : 'a').repeat(40) } });
      }
      if (endpoint.endsWith('artifacts?per_page=100')) return JSON.stringify({ artifacts: [{ name: 'zhexii-windows-x64-unsigned-review-15', expired: false }] });
      assert.fail(`Unexpected offline gh API request: ${endpoint}`);
    }
    if (mode === 'success') {
      execute(fs, path, crypto, gh, { env }, f.trust);
      assert.equal(tagsRead, 2);
      assert.ok(published);
      assert.equal(published.includes('--clobber'), false);
      assert.deepEqual(fs.readFileSync(path.join(runner, 'zhexii-release-signed', f.installer)), f.files.get(f.installer));
      assert.deepEqual(fs.readFileSync(path.join(runner, 'zhexii-release-signed', f.metadataName)), metadata);
      assert.deepEqual(fs.readFileSync(path.join(runner, 'zhexii-release-signed', `${f.metadataName}.sig`)), signature);
      assert.equal(fs.existsSync(path.join(runner, 'zhexii-release-signed', 'UPDATE-REVIEW-ONLY.txt')), false);
    } else {
      assert.throws(/* 上下文、信任或签名任一门禁失败都不能抵达发布命令 */ () => execute(fs, path, crypto, gh, { env }, mode === 'empty-trust' ? { schema: 1, keys: [] } : f.trust));
      assert.equal(published, null);
    }
  }
});

test('publisher script compiles offline and retains permission isolation and nonoverwrite publication', /* 只解析完整内联脚本，绝不执行网络、下载或发布命令 */ () => {
  const release = workflow.split('\n  release:\n')[1];
  assert.doesNotMatch(release, /uses:|checkout|secrets\./);
  assert.match(release, /permissions:\n      actions: read\n      contents: write/);
  assert.match(release, /github\.event_name == 'workflow_dispatch'/);
  assert.match(release, /github\.ref_type == 'tag'/);
  assert.match(release, /inputs\.release_tag == github\.ref_name/);
  assert.match(release, /if \(existing.includes\(tag\)\) throw/);
  assert.match(release, /if \(tagCommit\(\) !== context.tagCommit\) throw/);
  assert.match(workflow, /All four signed-publication inputs must be supplied together/);
  assert.match(release, /'--verify-tag', '--latest', '--title'/);
  assert.match(release, /verifyDownloadedRelease\(signedDirectory, tag\.slice\(1\), PUBLISHER_TRUST\)/);
  const script = release.match(/          node --input-type=module <<'NODE'\n([\s\S]*?)\n          NODE/)[1];
  execFileSync(process.execPath, ['--input-type=module', '--check'], { input: script.replace(/^          /gm, '') });
});
