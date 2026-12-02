import { decryptBackup } from './crypto';
import { checkBackupSize, portableSnapshot } from './privacy';
import { validateBrowserMemory } from './browserDatabase';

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
