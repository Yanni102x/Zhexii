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

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(binary);
}
export function fromBase64(value: string, max = MAX_BYTES): Uint8Array<ArrayBuffer> {
  if (typeof value !== 'string' || value.length > Math.ceil(max / 3) * 4 + 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new Error('加密数据格式无效');
  const bytes = Uint8Array.from(atob(value), char => char.charCodeAt(0));
  if (bytes.length > max) throw new Error('加密数据格式无效');
  return bytes;
}
export function validateCipher(value: unknown): CipherBox {
  const box = value as CipherBox;
  if (!box || box.format !== 'arclet/encrypted' || box.version !== 1 || box.algorithm !== 'AES-GCM'
    || box.kdf !== 'PBKDF2-SHA256' || box.iterations !== ITERATIONS
    || fromBase64(box.salt, 16).length !== 16 || fromBase64(box.iv, 12).length !== 12
    || fromBase64(box.ciphertext).length < 16) throw new Error('加密数据格式无效');
  return box;
}
export async function deriveKey(password: string, salt = toBase64(crypto.getRandomValues(new Uint8Array(16)))): Promise<VaultKey> {
  if (!crypto.subtle) throw new Error('加密功能需要 HTTPS 或 localhost');
  if (!password || password.length > 1024) throw new Error('请输入有效密码');
  const material = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: fromBase64(salt, 16), iterations: ITERATIONS, hash: 'SHA-256' },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  return { key, salt, iterations: ITERATIONS };
}
export function requireNewPassword(password: string): void {
  if (password.length < 12 || password.length > 1024) throw new Error('请使用至少 12 个字符的密码');
}
export async function seal(text: string, context: VaultKey): Promise<CipherBox> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = encoder.encode(text);
  if (bytes.byteLength > MAX_BYTES - 16) throw new Error('数据超过加密大小上限');
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, context.key, bytes);
  return { format: 'arclet/encrypted', version: 1, algorithm: 'AES-GCM', kdf: 'PBKDF2-SHA256',
    salt: context.salt, iterations: context.iterations, iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(cipher)) };
}
export async function unseal(value: unknown, context: VaultKey): Promise<string> {
  const box = validateCipher(value);
  if (box.salt !== context.salt) throw new Error('密码错误或加密文件已损坏');
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(box.iv, 12), additionalData }, context.key, fromBase64(box.ciphertext));
    return new TextDecoder('utf-8', { fatal: true }).decode(plain);
  } catch { throw new Error('密码错误或加密文件已损坏'); }
}
export async function encryptBackup(text: string, password: string): Promise<string> {
  requireNewPassword(password);
  return JSON.stringify(await seal(text, await deriveKey(password)));
}
export async function decryptBackup(text: string, password: string): Promise<string> {
  const box = validateCipher(JSON.parse(text));
  return unseal(box, await deriveKey(password, box.salt));
}
