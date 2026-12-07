export interface CipherBox {
  format: 'arclet/encrypted';
  version: 1;
  algorithm: 'AES-GCM';
  kdf: 'PBKDF2-SHA256';
  iterations: number;
  salt: string;
  iv: string;
  ciphertext: string;
}
export interface VaultKey { key: CryptoKey; salt: string; iterations: number }
const ITERATIONS = 600_000;
const MAX_BYTES = 32 * 1024 * 1024;
const encoder = new TextEncoder();
const additionalData = encoder.encode('arclet/encrypted/v1');

/** 将字节分段转成二进制字符串后编码为 Base64，避免大数组展开超出参数上限。 */
export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(binary);
}
/** 校验 Base64 字符串及解码后大小上限；格式或容量不合规时拒绝输入。 */
export function fromBase64(value: string, max = MAX_BYTES): Uint8Array<ArrayBuffer> {
  if (typeof value !== 'string' || value.length > Math.ceil(max / 3) * 4 + 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new Error('加密数据格式无效');
  const bytes = Uint8Array.from(atob(value), /* 将每个二进制字符转换为对应字节值 */ char => char.charCodeAt(0));
  if (bytes.length > max) throw new Error('加密数据格式无效');
  return bytes;
}
/** 验证加密备份的协议字段、KDF 参数及盐、IV、密文长度，返回已校验对象。 */
export function validateCipher(value: unknown): CipherBox {
  const box = value as CipherBox;
  if (!box || box.format !== 'arclet/encrypted' || box.version !== 1 || box.algorithm !== 'AES-GCM'
    || box.kdf !== 'PBKDF2-SHA256' || box.iterations !== ITERATIONS
    || fromBase64(box.salt, 16).length !== 16 || fromBase64(box.iv, 12).length !== 12
    || fromBase64(box.ciphertext).length < 16) throw new Error('加密数据格式无效');
  return box;
}
/** 用密码和 PBKDF2 派生 AES-GCM 密钥；检查 WebCrypto、密码长度及盐格式。 */
export async function deriveKey(password: string, salt = toBase64(crypto.getRandomValues(new Uint8Array(16)))): Promise<VaultKey> {
  if (!crypto.subtle) throw new Error('加密功能需要 HTTPS 或 localhost');
  if (!password || password.length > 1024) throw new Error('请输入有效密码');
  const material = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: fromBase64(salt, 16), iterations: ITERATIONS, hash: 'SHA-256' },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  return { key, salt, iterations: ITERATIONS };
}
/** 校验新建加密备份密码长度，不合规时抛出面向用户的错误。 */
export function requireNewPassword(password: string): void {
  if (password.length < 12 || password.length > 1024) throw new Error('请使用至少 12 个字符的密码');
}
/** 为明文生成随机 IV 并以 AES-GCM 加密；超出字节上限时拒绝，返回含 KDF 元数据的密文盒。 */
export async function seal(text: string, context: VaultKey): Promise<CipherBox> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = encoder.encode(text);
  if (bytes.byteLength > MAX_BYTES - 16) throw new Error('数据超过加密大小上限');
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, context.key, bytes);
  return { format: 'arclet/encrypted', version: 1, algorithm: 'AES-GCM', kdf: 'PBKDF2-SHA256',
    salt: context.salt, iterations: context.iterations, iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(cipher)) };
}
/** 验证密文盒及盐后解密；认证、UTF-8 或密钥错误统一报告为密码错误或文件损坏。 */
export async function unseal(value: unknown, context: VaultKey): Promise<string> {
  const box = validateCipher(value);
  if (box.salt !== context.salt) throw new Error('密码错误或加密文件已损坏');
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(box.iv, 12), additionalData }, context.key, fromBase64(box.ciphertext));
    return new TextDecoder('utf-8', { fatal: true }).decode(plain);
  } catch { throw new Error('密码错误或加密文件已损坏'); }
}
/** 校验新密码、派生随机盐密钥并将 AES-GCM 密文盒序列化为备份字符串。 */
export async function encryptBackup(text: string, password: string): Promise<string> {
  requireNewPassword(password);
  return JSON.stringify(await seal(text, await deriveKey(password)));
}
/** 解析并验证加密备份，按文件盐派生密钥后解密出原始备份文本。 */
export async function decryptBackup(text: string, password: string): Promise<string> {
  const box = validateCipher(JSON.parse(text));
  return unseal(box, await deriveKey(password, box.salt));
}
