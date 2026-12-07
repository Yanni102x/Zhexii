import { decryptBackup } from './crypto';
import { checkBackupSize, portableSnapshot } from './privacy';
import { validateBrowserMemory } from './browserDatabase';

/** 解析明文或加密备份，校验便携格式及浏览器结构，返回筛除非共享设置后的便携 JSON；结构校验的默认值不写回结果。 */
export async function inspectBackup(text: string, password = ''): Promise<string> {
  checkBackupSize(text);
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new Error('不是支持的褶隙备份文件'); }
  if (parsed?.format === 'arclet/encrypted') {
    if (!password) throw new Error('请输入备份密码');
    parsed = JSON.parse(await decryptBackup(text, password));
  }
  const portable = portableSnapshot(parsed);
  validateBrowserMemory(portable, true);
  return JSON.stringify(portable);
}
