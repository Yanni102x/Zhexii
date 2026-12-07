import { createHash, createPublicKey, KeyObject, sign, verify } from 'node:crypto';
import { TextDecoder } from 'node:util';

export const MAX_UPDATE_METADATA = 16 * 1024;
export const MAX_UPDATE_INSTALLER = 256 * 1024 * 1024;

/** 限定为与原生更新器相同的稳定三段版本，每段最多九位且禁止前导零。 */
export function validateUpdateVersion(version) {
  if (typeof version !== 'string' || version.trim() !== version || !/^(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})$/.test(version)) throw new Error('Invalid stable update version.');
  return version;
}

/** 精确校验公开配置的字段，拒绝未知字段和非普通对象。 */
function exactFields(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).length !== fields.length || fields.some(/* 确认所有协议字段均为对象自有属性 */ (field) => !Object.hasOwn(value, field))) throw new Error('Invalid update trust fields.');
}

/** 只接受标准带填充 Base64 编码的原始 32 字节 Ed25519 公钥。 */
function decodePublicKey(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(value)) throw new Error('Invalid Ed25519 public key encoding.');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length !== 32 || bytes.toString('base64') !== value) throw new Error('Invalid Ed25519 public key length or encoding.');
  return bytes;
}

/** 将严格的公共信任配置转换成最多两个唯一原始公钥；空配置由验签入口拒绝。 */
export function parseUpdateTrust(config) {
  exactFields(config, ['schema', 'keys']);
  if (config.schema !== 1 || !Array.isArray(config.keys) || config.keys.length > 2) throw new Error('Invalid update trust schema or key count.');
  const ids = new Set();
  const publicKeys = new Set();
  return config.keys.map(/* 校验轮换窗口中每个公钥条目及其唯一标识 */ (entry) => {
    exactFields(entry, ['id', 'publicKey']);
    if (typeof entry.id !== 'string' || entry.id.trim() !== entry.id || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(entry.id) || ids.has(entry.id) || publicKeys.has(entry.publicKey)) throw new Error('Invalid or duplicate update trust key.');
    const bytes = decodePublicKey(entry.publicKey);
    ids.add(entry.id);
    publicKeys.add(entry.publicKey);
    return bytes;
  });
}

/** 解析原始公开配置字节；比较去除串外空白后的 JSON，避免 JSON.parse 吞掉重复字段。 */
export function parseUpdateTrustText(input) {
  if (!Buffer.isBuffer(input) || input.length < 1 || input.length > MAX_UPDATE_METADATA) throw new Error('Invalid raw update trust size.');
  let text;
  let config;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input);
    config = JSON.parse(text);
  } catch { throw new Error('Invalid raw update trust UTF-8 or JSON.'); }
  let compact = '';
  let quoted = false;
  let escaped = false;
  for (const character of text) {
    if (quoted) {
      compact += character;
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') {
      quoted = true;
      compact += character;
    } else if (![' ', '\t', '\r', '\n'].includes(character)) compact += character;
  }
  if (compact !== JSON.stringify(config)) throw new Error('Raw update trust contains duplicate fields or noncanonical values.');
  return parseUpdateTrust(config);
}

/** 校验签名声明的身份和范围，并按固定顺序序列化，始终保留最后一个 LF。 */
function canonicalMetadata(fields) {
  const { schema, product, version, platform, arch, installer, size, sha256 } = fields;
  validateUpdateVersion(version);
  if (schema !== 1 || product !== 'cn.peoples.todo' || platform !== 'windows' || arch !== 'x86_64' || installer !== `Zhexii-${version}-windows-x64-setup.exe`) throw new Error('Invalid update metadata identity.');
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_UPDATE_INSTALLER || typeof sha256 !== 'string' || sha256.length !== 64 || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Invalid update installer size or sha256.');
  return Buffer.from(`${JSON.stringify({ schema, product, version, platform, arch, installer, size, sha256 })}\n`, 'utf8');
}

/** 从实际安装包字节派生长度和摘要，调用方不能注入与实际内容不符的声明。 */
export function buildUpdateMetadata({ version, installerName, installerBytes }) {
  if (!Buffer.isBuffer(installerBytes)) throw new Error('Expected actual installer bytes.');
  return canonicalMetadata({ schema: 1, product: 'cn.peoples.todo', version, platform: 'windows', arch: 'x86_64', installer: installerName, size: installerBytes.length, sha256: createHash('sha256').update(installerBytes).digest('hex') });
}

/** 对全部原始元数据字节验形；重建比较用于拒绝重复字段、未知字段、非规范 JSON 与 BOM。 */
function parseCanonicalMetadata(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > MAX_UPDATE_METADATA) throw new Error('Invalid update metadata size.');
  let fields;
  try { fields = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)); } catch { throw new Error('Invalid update metadata UTF-8 or JSON.'); }
  if (!fields || typeof fields !== 'object' || Array.isArray(fields) || !canonicalMetadata(fields).equals(bytes)) throw new Error('Update metadata is not canonical.');
  return fields;
}

/** 仅接收显式注入的 Ed25519 私钥对象，用原生算法直接签署原始字节而非预先散列。 */
export function signUpdateMetadata(metadataBytes, privateKeyObject) {
  if (!(privateKeyObject instanceof KeyObject) || privateKeyObject.type !== 'private' || privateKeyObject.asymmetricKeyType !== 'ed25519') throw new Error('An injected Ed25519 private KeyObject is required.');
  parseCanonicalMetadata(metadataBytes);
  const signature = sign(null, metadataBytes, privateKeyObject);
  if (signature.length !== 64) throw new Error('Invalid Ed25519 signature length.');
  return signature;
}

/** 先对收到的原始字节验签，再校验规范格式、版本、安装包身份及实际内容。 */
export function verifyUpdateMetadata({ metadataBytes, signatureBytes, trustedPublicKeys, version, installerName, installerBytes }) {
  if (!Buffer.isBuffer(metadataBytes) || metadataBytes.length < 1 || metadataBytes.length > MAX_UPDATE_METADATA) throw new Error('Invalid update metadata size.');
  if (!Buffer.isBuffer(signatureBytes) || signatureBytes.length !== 64) throw new Error('Update signature must be exactly 64 raw bytes.');
  if (!Array.isArray(trustedPublicKeys) || trustedPublicKeys.length < 1 || trustedPublicKeys.length > 2) throw new Error('Trusted update public keys are required.');
  const seen = new Set();
  const keys = trustedPublicKeys.map(/* 用成熟 JWK 导入原始公钥，避免手工拼装或截取 ASN.1 */ (bytes) => {
    if (!Buffer.isBuffer(bytes) || bytes.length !== 32 || seen.has(bytes.toString('base64'))) throw new Error('Invalid or duplicate trusted Ed25519 public key.');
    seen.add(bytes.toString('base64'));
    return createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: bytes.toString('base64url') } });
  });
  if (!keys.some(/* 轮换窗口中任意一个内置信任公钥通过才继续解析声明 */ (key) => verify(null, metadataBytes, key, signatureBytes))) throw new Error('Update signature verification failed.');
  const fields = parseCanonicalMetadata(metadataBytes);
  validateUpdateVersion(version);
  if (fields.version !== version || fields.installer !== installerName) throw new Error('Update metadata version or installer identity mismatch.');
  if (!Buffer.isBuffer(installerBytes) || fields.size !== installerBytes.length || fields.sha256 !== createHash('sha256').update(installerBytes).digest('hex')) throw new Error('Actual installer size or sha256 does not match signed metadata.');
  return fields;
}
