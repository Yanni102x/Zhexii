import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { DEFAULT_LANGUAGE, displayListName, getLanguage, normalizeLanguage, setLanguage, subscribeLanguage, systemMessage, t } from '../src/lib/i18n.ts';
import { EN } from '../src/lib/en.ts';
import { SYSTEM_MESSAGES } from '../src/lib/systemMessages.ts';
import { formatDueLabel, formatFullDate, formatMonth, formatReminder, weekdayLabel } from '../src/lib/date.ts';
import { describeRepeat } from '../src/data/repeat.ts';
import { UPDATE_INTERVALS, UPDATE_SOURCES } from '../src/data/updates.ts';
import { KEY_LABELS, FIXED_KEYS } from '../src/lib/keys.ts';
import { LIST_EMOJI_GROUPS } from '../src/data/listEmojis.ts';
import { PROVIDERS } from '../src/data/sync.ts';
import { browserBackend } from '../src/data/backendBrowser.ts';
import * as store from '../src/data/store.ts';

const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, value),
};
afterEach(() => setLanguage(DEFAULT_LANGUAGE));

test('Chinese is the default and unsupported or imported language values fall back to Chinese', () => {
  assert.equal(getLanguage(), 'zh-CN');
  for (const value of [undefined, null, '', 'en', 'en-GB', 'fr', {}, 1]) assert.equal(normalizeLanguage(value), 'zh-CN');
  assert.equal(normalizeLanguage('en-US'), 'en-US');
  assert.equal(t('设置'), '设置');
});

test('language changes notify every subscribed window exactly once and can be unsubscribed', () => {
  const values = [];
  const stop = subscribeLanguage(() => values.push(getLanguage()));
  setLanguage('en-US');
  setLanguage('en-US');
  setLanguage('zh-CN');
  stop();
  setLanguage('en-US');
  assert.deepEqual(values, ['en-US', 'zh-CN']);
});

test('interpolation preserves user text, braces and markup without translating them', () => {
  setLanguage('en-US');
  const title = '<b>今天 {1} $&</b>';
  assert.equal(t('提醒：{0}', [title]), `Reminder: ${title}`);
  assert.equal(t('已保存到「{0}」：{1}', ['中文清单', title]), `Saved to “中文清单”: ${title}`);
  assert.equal(t('未收录的消息'), '未收录的消息');
  assert.equal(t('constructor'), 'constructor');
  assert.equal(t('__proto__'), '__proto__');
});

test('only the built-in default list label is translated, never custom list names', () => {
  setLanguage('en-US');
  assert.equal(displayListName({ name: '任务', isDefault: true }), 'Tasks');
  assert.equal(displayListName({ name: '任务', isDefault: false }), '任务');
  assert.equal(displayListName({ name: '我的工作', isDefault: true }), '我的工作');
});

test('date, month, weekday, reminder and repetition labels follow the active language', () => {
  assert.equal(formatDueLabel('2026-11-26', '2026-11-25'), '明天');
  assert.equal(formatMonth(2026, 10), '2026年11月');
  assert.equal(describeRepeat({ kind: 'weekly', interval: 1, weekdays: [1, 3] }), '每周一、三');
  setLanguage('en-US');
  assert.equal(formatDueLabel('2026-11-26', '2026-11-25'), 'Tomorrow');
  assert.equal(formatDueLabel('2026-11-27', '2026-11-25'), 'Fri');
  assert.equal(formatDueLabel('2027-01-20', '2026-11-25'), 'Jan 20, 2027');
  assert.equal(formatMonth(2026, 10), 'November 2026');
  assert.equal(formatFullDate('2026-11-25'), 'Wed, November 25, 2026');
  assert.equal(formatReminder('2026-11-26T18:30', '2026-11-25'), 'Tomorrow 6:30 PM');
  assert.equal(weekdayLabel(0, true), 'Sun');
  assert.equal(describeRepeat({ kind: 'weekly', interval: 2, weekdays: [1, 3] }), 'Every 2 weeks · Mon, Wed');
  setLanguage('zh-CN');
  assert.equal(formatReminder('2026-11-26T18:30', '2026-11-25'), '明天 18:30');
});

test('module-level option labels change immediately instead of retaining the startup language', () => {
  setLanguage('en-US');
  assert.equal(UPDATE_SOURCES[0].label, 'Original repository');
  assert.equal(UPDATE_INTERVALS[3].label, 'Daily');
  assert.equal(KEY_LABELS[0].label, 'Search');
  assert.equal(PROVIDERS[1].label, 'Folder');
  setLanguage('zh-CN');
  assert.equal(UPDATE_SOURCES[0].label, '源库');
  assert.equal(KEY_LABELS[0].label, '搜索');
});

test('native errors and persisted sync statuses are translated while paths and names stay intact', () => {
  setLanguage('en-US');
  assert.equal(systemMessage(new Error('附件不存在')), 'Attachment not found');
  assert.equal(systemMessage('连接正常，远端文件 123 字节'), 'Connection successful. Remote file size: 123 bytes.');
  assert.equal(systemMessage('上传附件「中文报告」（中文目录/report.pdf）失败：HTTP 403'), 'Could not upload attachment “中文报告” (中文目录/report.pdf): HTTP 403');
  assert.equal(systemMessage('ok | 远端变化 2 条 | 已推送 | 附件↑3'), 'ok | Remote changes: 2 | Uploaded | Attachments uploaded: 3');
  assert.equal(systemMessage('检测到 2 个其他版本的待办窗口；「Ctrl+Alt+N」可能由旧窗口提供。请退出旧窗口，本窗口会自动接管快捷键。'), 'Found 2 other app windows. “Ctrl+Alt+N” may belong to an older instance. Close the old windows; this instance will take over automatically.');
});

test('language persists across bootstrap and backup restore without changing tasks, lists or steps', async () => {
  await store.init();
  const before = await browserBackend.bootstrap();
  assert.equal(store.getState().settings.language, 'zh-CN');
  await store.saveSetting('language', 'en-US');
  assert.equal(getLanguage(), 'en-US');
  assert.equal((await browserBackend.bootstrap()).settings.language, 'en-US');
  const backup = await browserBackend.snapshotExport();
  setLanguage('zh-CN');
  await store.init();
  assert.equal(getLanguage(), 'en-US');
  await store.saveSetting('language', 'zh-CN');
  await store.importSnapshot(backup);
  assert.equal(getLanguage(), 'en-US');
  const after = await browserBackend.bootstrap();
  assert.deepEqual(after.tasks, before.tasks);
  assert.deepEqual(after.lists, before.lists);
  assert.deepEqual(after.steps, before.steps);
  await store.saveSetting('language', 'zh-CN');
});

test('failed language persistence restores both settings and displayed language', async () => {
  await store.init();
  await store.saveSetting('language', 'zh-CN');
  const save = browserBackend.settingsPut;
  browserBackend.settingsPut = async () => { throw new Error('write failed'); };
  try {
    await assert.rejects(store.saveSetting('language', 'en-US'), /write failed/);
    assert.equal(getLanguage(), 'zh-CN');
    assert.equal(store.getState().settings.language, 'zh-CN');
  } finally { browserBackend.settingsPut = save; }
});

test('every translated UI literal, icon and shortcut has English text with matching placeholders', () => {
  const root = resolve(import.meta.dirname, '../src');
  const keys = new Set();
  function walk(dir) {
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      const path = resolve(dir, file.name);
      if (file.isDirectory()) { walk(path); continue; }
      if (!/\.tsx?$/.test(path)) continue;
      const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
      function visit(node) {
        if (ts.isCallExpression(node) && node.expression.getText(source) === 't' && ts.isStringLiteralLike(node.arguments[0])) {
          keys.add(node.arguments[0].text);
        }
        ts.forEachChild(node, visit);
      }
      visit(source);
    }
  }
  walk(root);
  for (const group of LIST_EMOJI_GROUPS) {
    keys.add(group.label);
    for (const [, label] of group.items) keys.add(label);
  }
  for (const [key, label] of FIXED_KEYS) {
    if (/\p{Script=Han}/u.test(key)) keys.add(key);
    keys.add(label);
  }
  for (const key of keys) assert.ok(Object.hasOwn(EN, key), `Missing English text: ${key}`);
  const slots = text => [...text.matchAll(/\{\d+\}/g)].map(match => match[0]).sort();
  for (const [key, english] of Object.entries({ ...EN, ...SYSTEM_MESSAGES })) {
    assert.ok(english.trim(), `Empty translation: ${key}`);
    assert.deepEqual(slots(english), slots(key), `Placeholder mismatch: ${key}`);
  }
});
