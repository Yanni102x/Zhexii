import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** 复制原生提醒实现、资源及时间测试，并按缺失项补入权限和广播接收器；清单结构不完整时抛错。 */
export function configureAndroidReminders(root, android) {
  const source = join(root, 'config/android');
  const java = join(android, 'app/src/main/java/cn/peoples/todo');
  mkdirSync(java, { recursive: true });
  for (const file of ['ReminderPlugin.kt', 'ReminderReceiver.kt', 'ReminderScheduler.kt', 'ReminderTime.kt']) {
    copyFileSync(join(source, file), join(java, file));
  }
  const drawable = join(android, 'app/src/main/res/drawable');
  mkdirSync(drawable, { recursive: true });
  copyFileSync(join(source, 'ic_reminder_notification.xml'), join(drawable, 'ic_reminder_notification.xml'));
  copyFileSync(join(source, 'reminders.pro'), join(android, 'app/zhexii-reminders.pro'));
  const tests = join(android, 'app/src/test/java/cn/peoples/todo');
  mkdirSync(tests, { recursive: true });
  copyFileSync(join(source, 'ReminderTimeTest.kt'), join(tests, 'ReminderTimeTest.kt'));
  const path = join(android, 'app/src/main/AndroidManifest.xml');
  let manifest = readFileSync(path, 'utf8');
  if (!manifest.includes('</application>') || !manifest.includes('</manifest>')) throw new Error('Android manifest is incomplete.');
  for (const permission of ['RECEIVE_BOOT_COMPLETED', 'WAKE_LOCK', 'SCHEDULE_EXACT_ALARM']) {
    const name = `android.permission.${permission}`;
    if (!manifest.includes(`android:name="${name}"`)) manifest = manifest.replace('</manifest>', `    <uses-permission android:name="${name}" />\n</manifest>`);
  }
  if (!manifest.includes('android:name=".ReminderReceiver"')) {
    manifest = manifest.replace('</application>', `    <receiver android:name=".ReminderReceiver" android:enabled="true" android:exported="false">
          <intent-filter>
            <action android:name="android.intent.action.BOOT_COMPLETED" />
            <action android:name="android.intent.action.MY_PACKAGE_REPLACED" />
            <action android:name="android.intent.action.TIME_SET" />
            <action android:name="android.intent.action.TIMEZONE_CHANGED" />
            <action android:name="android.app.action.SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED" />
          </intent-filter>
        </receiver>\n    </application>`);
  }
  writeFileSync(path, manifest);
}
