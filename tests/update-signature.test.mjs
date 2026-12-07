import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { buildUpdateMetadata, MAX_UPDATE_METADATA, parseUpdateTrust, parseUpdateTrustText, signUpdateMetadata, validateUpdateVersion, verifyUpdateMetadata } from '../scripts/update-signature.mjs';

/** 在内存中生成隔离 Ed25519 测试钥，私钥不写入文件或环境变量。 */
function keys() {
  const pair = generateKeyPairSync('ed25519');
  return { ...pair, raw: Buffer.from(pair.publicKey.export({ format: 'jwk' }).x, 'base64url') };
}

/** 为实际合成安装包生成规范消息及分离签名，供安全负例独立变异。 */
function evidence() {
  const pair = keys();
  const installerBytes = Buffer.from('synthetic installer bytes\n');
  const version = '2.3.4';
  const installerName = `Zhexii-${version}-windows-x64-setup.exe`;
  const metadataBytes = buildUpdateMetadata({ version, installerName, installerBytes });
  return { ...pair, metadataBytes, signatureBytes: signUpdateMetadata(metadataBytes, pair.privateKey), trustedPublicKeys: [pair.raw], version, installerName, installerBytes };
}

/** 对格式或身份被改变的原始字节重新签名，以区分密码学检查与声明解析检查。 */
function signedMutation(f, bytes) {
  return { ...f, metadataBytes: bytes, signatureBytes: sign(null, bytes, f.privateKey) };
}

test('canonical metadata binds all identity fields and actual installer bytes with one final LF', /* 校验协议顺序、字节签署、真实内容绑定及双钥轮换窗口 */ () => {
  const f = evidence();
  assert.match(f.metadataBytes.toString(), /^\{"schema":1,"product":"cn.peoples.todo","version":"2.3.4","platform":"windows","arch":"x86_64","installer":"Zhexii-2.3.4-windows-x64-setup.exe","size":26,"sha256":"[a-f0-9]{64}"\}\n$/);
  assert.equal(f.signatureBytes.length, 64);
  assert.equal(verifyUpdateMetadata(f).size, f.installerBytes.length);
  assert.equal(verifyUpdateMetadata({ ...f, trustedPublicKeys: [keys().raw, f.raw] }).version, '2.3.4');
  const changed = Buffer.from(f.installerBytes);
  changed[0] ^= 1;
  assert.throws(/* 同长度内容变化即使重新计算外部清单也不满足签名声明 */ () => verifyUpdateMetadata({ ...f, installerBytes: changed }), /Actual installer/);
  assert.throws(/* 不能将旧签名重新用于更高版本 */ () => verifyUpdateMetadata({ ...f, version: '2.3.5' }), /identity mismatch/);
  assert.throws(/* 安装包名称必须与选中的资产完全相同 */ () => verifyUpdateMetadata({ ...f, installerName: 'other.exe' }), /identity mismatch/);
});

test('raw message, signature and trust corruption always fail without fallback', /* 覆盖原始换行、消息篡改、错误公钥、缺签和精确长度边界 */ () => {
  const f = evidence();
  for (const metadataBytes of [Buffer.from(f.metadataBytes.toString().replace('2.3.4', '2.3.5')), Buffer.from(f.metadataBytes.toString().replace('\n', '\r\n')), f.metadataBytes.subarray(0, -1)]) {
    assert.throws(/* 不得归一化或重新序列化原始签名输入 */ () => verifyUpdateMetadata({ ...f, metadataBytes }), /signature verification/);
  }
  const changed = Buffer.from(f.signatureBytes);
  changed[0] ^= 1;
  for (const signatureBytes of [undefined, Buffer.alloc(0), Buffer.alloc(63), Buffer.alloc(65), changed]) assert.throws(/* 缺少或受损签名绝不能回退到摘要验证 */ () => verifyUpdateMetadata({ ...f, signatureBytes }), /signature/);
  for (const trustedPublicKeys of [[], [keys().raw], [Buffer.alloc(31)], [Buffer.alloc(33)], [f.raw, f.raw], [f.raw, keys().raw, keys().raw]]) assert.throws(/* 不可信、重复或超限公钥都必须失败 */ () => verifyUpdateMetadata({ ...f, trustedPublicKeys }), /key|signature/);
  for (const metadataBytes of [Buffer.alloc(0), Buffer.alloc(MAX_UPDATE_METADATA + 1)]) assert.throws(/* 元数据在任何密码学操作前受独立大小限制 */ () => verifyUpdateMetadata({ ...f, metadataBytes }), /metadata size/);
});

test('valid signatures cannot authorize malformed, ambiguous or wrong identity metadata', /* 对已正确签署的畸形消息验证格式和身份约束，避免仅覆盖验签失败 */ () => {
  const f = evidence();
  const original = f.metadataBytes.toString();
  const fields = JSON.parse(original);
  const variants = [
    original.replace('"schema":1', '"schema":1,"schema":1'),
    original.replace('"schema":1', '"schema":1,"unknown":0'),
    original.replace('"schema":1', '"schema":2'),
    `\ufeff${original}`, original.replace('\n', '\r\n'), original.trimEnd(), original + ' ', original + '{}',
    JSON.stringify(fields, null, 2) + '\n',
  ];
  for (const [field, values] of Object.entries({ product: ['other'], platform: ['linux'], arch: ['aarch64'], version: ['01.2.3', '1.2.3-beta', '1000000000.0.0'], installer: ['../setup.exe', 'Zhexii-2.3.5-windows-x64-setup.exe'], size: [0, -1, 1.5, '26', 268435457, null], sha256: ['A'.repeat(64), 'g'.repeat(64), '0'.repeat(63), '0'.repeat(64) + '\n'] })) {
    for (const value of values) variants.push(JSON.stringify({ ...fields, [field]: value }) + '\n');
  }
  for (const text of variants) assert.throws(/* 合法签名仍不得放行协议外的字段、范围或 JSON 表示 */ () => verifyUpdateMetadata(signedMutation(f, Buffer.from(text))), /metadata|version|installer/);
  assert.throws(/* 非法 UTF-8 在签名有效时也必须被拒绝 */ () => verifyUpdateMetadata(signedMutation(f, Buffer.from([0xff]))), /UTF-8/);
});

test('builder and signer accept only stable identities, actual bytes and injected Ed25519 KeyObjects', /* 防止从私钥文本、其他算法或伪造对象隐式构造签名密钥 */ () => {
  const f = evidence();
  for (const version of ['1.2', 'v1.2.3', '01.2.3', '1.2.3\n', '1.2.3-rc', '1000000000.0.0']) assert.throws(/* 与原生稳定版本规则保持一致 */ () => validateUpdateVersion(version), /version/);
  assert.equal(validateUpdateVersion('999999999.0.123'), '999999999.0.123');
  for (const installerBytes of [undefined, 'bytes', Buffer.alloc(0)]) assert.throws(/* 构建器必须由真实非空字节派生长度和摘要 */ () => buildUpdateMetadata({ ...f, installerBytes }), /bytes|size/);
  assert.throws(/* 不能为非该版本的安装包名称构建消息 */ () => buildUpdateMetadata({ ...f, installerName: 'other.exe' }), /identity/);
  for (const key of [undefined, 'private key text', f.publicKey, {}, generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey]) assert.throws(/* 显式 KeyObject 且算法精确为 Ed25519 才能签名 */ () => signUpdateMetadata(f.metadataBytes, key), /Ed25519/);
});

test('public trust config is strict, bounded and production remains deliberately empty', /* 覆盖配置字段、标准 Base64、唯一性和生产测试根隔离 */ () => {
  const raw = keys().raw.toString('base64');
  const good = { schema: 1, keys: [{ id: 'rotation-1', publicKey: raw }] };
  assert.deepEqual(parseUpdateTrust(good), [Buffer.from(raw, 'base64')]);
  assert.equal(parseUpdateTrust({ schema: 1, keys: [] }).length, 0);
  const bad = [null, { ...good, extra: true }, { ...good, schema: 2 }, { ...good, keys: {} }, { schema: 1, keys: [...good.keys, ...good.keys] }, { schema: 1, keys: [...good.keys, { id: 'another', publicKey: raw }] }, { schema: 1, keys: Array(3).fill(good.keys[0]) }];
  for (const publicKey of [raw.trimEnd() + '\n', raw.slice(0, -1), raw.replace('=', '_'), Buffer.alloc(31).toString('base64'), Buffer.alloc(33).toString('base64'), raw.slice(0, -2) + 'B=']) bad.push({ schema: 1, keys: [{ id: 'test', publicKey }] });
  for (const id of ['', ' bad', 'x\n', 'x\r', 'inner space', '中文', '../root', '-leading', 'a'.repeat(65)]) bad.push({ schema: 1, keys: [{ id, publicKey: raw }] });
  bad.push({ schema: 1, keys: [{ ...good.keys[0], extra: true }] });
  for (const value of bad) assert.throws(/* 配置错误不得被宽松解码或忽略 */ () => parseUpdateTrust(value), /trust|public key/);
  const production = JSON.parse(readFileSync(new URL('../config/update-trust.json', import.meta.url), 'utf8'));
  assert.deepEqual(production, { schema: 1, keys: [] });
});

test('raw public trust parsing rejects duplicate fields before collector authorization', /* 原始字节入口必须拒绝 JSON.parse 会覆盖的重复字段、非法编码和 BOM。 */ () => {
  const publicKey = keys().raw.toString('base64');
  const valid = { schema: 1, keys: [{ id: 'raw-test', publicKey }] };
  assert.deepEqual(parseUpdateTrustText(Buffer.from(JSON.stringify(valid, null, 2) + '\n')), parseUpdateTrust(valid));
  const good = JSON.stringify(valid);
  for (const text of [good.replace('"schema":1', '"schema":2,"schema":1'), good.replace('"id":"raw-test"', '"id":"old","id":"raw-test"'), good.replace('"keys":', '"keys":[],"keys":'), `\ufeff${good}`, `${good}{}`, good.replace('"schema":1', '"schema":1.0')]) {
    assert.throws(/* 合法后项不能掩盖非法或重复的先前配置。 */ () => parseUpdateTrustText(Buffer.from(text)), /trust/);
  }
  for (const bytes of [Buffer.from([0xff]), Buffer.alloc(0), Buffer.alloc(MAX_UPDATE_METADATA + 1)]) assert.throws(/* 原始配置同样受编码和大小硬限制。 */ () => parseUpdateTrustText(bytes), /trust/);
  assert.deepEqual(parseUpdateTrustText(readFileSync(new URL('../config/update-trust.json', import.meta.url))), []);
});

test('committed public-only Node fixture verifies raw bytes for cross-language consumers', /* 固定互通向量只持久化公开公钥、消息和签名，不保留随机私钥 */ () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/update-signature-v1.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(fixture).sort(), ['metadata', 'publicKey', 'signature']);
  const metadataBytes = Buffer.from(fixture.metadata, 'base64');
  const fields = JSON.parse(metadataBytes);
  const f = { metadataBytes, signatureBytes: Buffer.from(fixture.signature, 'base64'), trustedPublicKeys: [Buffer.from(fixture.publicKey, 'base64')], version: fields.version, installerName: fields.installer, installerBytes: Buffer.from('Node to ring public fixture installer\n') };
  assert.equal(verifyUpdateMetadata(f).product, 'cn.peoples.todo');
  assert.throws(/* 固定向量的换行是签名原文的一部分 */ () => verifyUpdateMetadata({ ...f, metadataBytes: metadataBytes.subarray(0, -1) }), /signature verification/);
});
