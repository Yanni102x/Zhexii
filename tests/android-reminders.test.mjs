import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { configureAndroidReminders } from '../scripts/configure-android-reminders.mjs';

test('Android reminder integration survives regeneration without duplicate permissions or receivers', /* 验证Android 提醒配置重复生成后权限与接收器保持唯一 */ t => {
  const base = resolve(tmpdir());
  const temporary = mkdtempSync(join(base, 'zhexii-android-config-'));
  t.after(/* 在用例结束后删除本测试创建的临时目录 */ () => { assert.equal(dirname(temporary), base); rmSync(temporary, { recursive: true, force: true }); });
  const project = join(temporary, 'android');
  const manifest = join(project, 'app/src/main/AndroidManifest.xml');
  mkdirSync(dirname(manifest), { recursive: true });
  writeFileSync(manifest, '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application></application></manifest>');
  configureAndroidReminders(resolve('.'), project);
  const first = readFileSync(manifest, 'utf8');
  configureAndroidReminders(resolve('.'), project);
  assert.equal(readFileSync(manifest, 'utf8'), first);
  for (const name of ['SCHEDULE_EXACT_ALARM', 'WAKE_LOCK', 'RECEIVE_BOOT_COMPLETED']) assert.equal(first.split(`android.permission.${name}`).length - 1, 1);
  assert.equal(first.split('android:name=".ReminderReceiver"').length - 1, 1);
  assert.match(first, /android:exported="false"/);
  assert.match(first, /BOOT_COMPLETED/);
  assert.match(first, /TIMEZONE_CHANGED/);
  assert.match(readFileSync(join(project, 'app/zhexii-reminders.pro'), 'utf8'), /ReminderPlugin/);
});

test('native receiver reads current tasks and excludes completed, deleted, stale or already-fired reminders', /* 验证原生提醒 SQL 只筛选仍有效且到期的任务 */ () => {
  const kotlin = readFileSync(new URL('../config/android/ReminderScheduler.kt', import.meta.url), 'utf8');
  const eligible = kotlin.match(/private const val ELIGIBLE = """([\s\S]*?)"""/)[1];
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE lists(id TEXT PRIMARY KEY, name TEXT, deleted_at TEXT);
      CREATE TABLE tasks(id TEXT PRIMARY KEY, list_id TEXT, title TEXT, reminder_at TEXT, reminder_fired_at TEXT, completed_at TEXT, deleted_at TEXT);
      INSERT INTO lists VALUES ('live', 'Live', NULL), ('deleted-list', 'Deleted', '2026-01-01');`);
    const insert = db.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, ?)');
    insert.run('due', 'live', 'Due', '2026-11-30T12:00', null, null, null);
    insert.run('future', 'live', 'Future', '2026-11-30T13:00', null, null, null);
    insert.run('completed', 'live', 'Done', '2026-11-30T12:00', null, '2026-11-30', null);
    insert.run('deleted', 'live', 'Deleted', '2026-11-30T12:00', null, null, '2026-11-30');
    insert.run('hidden-list', 'deleted-list', 'Hidden', '2026-11-30T12:00', null, null, null);
    insert.run('fired', 'live', 'Fired', '2026-11-30T12:00', '2026-11-30', null, null);
    insert.run('stale', 'live', 'Old', '2026-11-30T10:00', null, null, null);
    /** 按原生提醒 SQL 查询当前到期且未失效的任务标识 */
    const due = () => db.prepare(`SELECT t.id ${eligible} AND t.reminder_at <= ? ORDER BY t.id`).all('2026-11-30T11:30', '2026-11-30T12:00').map(/* 把集合项转换为需要核对的标识信息，以核对原生提醒 SQL 只筛选仍有效且到期的任务 */ row => row.id);
    assert.deepEqual(due(), ['due']);
    db.exec("UPDATE tasks SET reminder_at='2026-11-30T14:00' WHERE id='due'");
    assert.deepEqual(due(), []);
    db.exec("UPDATE tasks SET reminder_at='2026-11-30T12:00', title='Changed title' WHERE id='due'");
    assert.deepEqual(due(), ['due']);
    db.exec("UPDATE tasks SET reminder_fired_at='2026-11-30T04:00:00Z' WHERE id='due'");
    assert.deepEqual(due(), []);
  } finally { db.close(); }
});
