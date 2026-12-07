import { spawnSync } from "node:child_process";
import { createHash } from 'node:crypto';
import {
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  cpSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { configureAndroidReminders } from './configure-android-reminders.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const android = join(root, "src-tauri", "gen", "android");
const localTools = join(root, ".local", "android");
const env = { ...process.env };
/** 选择指定目录下按数字自然排序的最后一个子目录；目录不存在时返回空值。 */
function lastDirectory(path) {
  if (!existsSync(path)) return undefined;
  const names = readdirSync(path, { withFileTypes: true })
    .filter(/* 只保留可作为工具版本目录的子目录 */ (entry) => entry.isDirectory())
    .map(/* 提取子目录名供版本排序 */ (entry) => entry.name)
    .sort(/* 按数字自然顺序排列工具版本目录 */ (a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return names.length ? join(path, names.at(-1)) : undefined;
}
env.ANDROID_HOME ||=
  env.ANDROID_SDK_ROOT ||
  (existsSync(join(localTools, "sdk")) ? join(localTools, "sdk") : undefined);
env.JAVA_HOME ||= lastDirectory(join(localTools, "jdk"));
env.NDK_HOME ||=
  env.ANDROID_HOME && lastDirectory(join(env.ANDROID_HOME, "ndk"));
const pathKey = Object.keys(env).find(/* 兼容不同大小写的进程 PATH 环境变量名 */ (key) => key.toLowerCase() === "path") ?? "PATH";
if (env.JAVA_HOME)
  env[pathKey] = `${join(env.JAVA_HOME, "bin")}${process.platform === "win32" ? ";" : ":"}${env[pathKey] ?? ""}`;
// Process-only fallback for SDK downloads on this workspace; no global environment changes.
for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
const command = process.argv[2];
if (!["init", "dev", "build"].includes(command))
  throw new Error(
    "Usage: node scripts/android.mjs init|dev|build [Tauri options]",
  );
if (!env.ANDROID_HOME || !env.JAVA_HOME || !env.NDK_HOME) {
  console.error(
    "Android requires JDK 17+, Android SDK and NDK. Set JAVA_HOME, ANDROID_HOME and NDK_HOME; see docs/android.md.",
  );
  process.exit(1);
}
/** 使用当前进程的工具环境运行 Tauri Android 命令，启动失败抛错，非零退出码向上传递。 */
function run(args) {
  const result = spawnSync(
    process.execPath,
    [
      join(root, "node_modules", "@tauri-apps", "cli", "tauri.js"),
      "android",
      ...args,
    ],
    { cwd: root, env, stdio: "inherit" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
/** 按图标摘要更新 Android 资源，关闭备份并复制活动、应用名称和原生提醒配置。 */
function configure() {
  const iconSource = join(root, 'src-tauri', 'icons', 'source.png');
  const iconOutput = join(android, 'app-icons');
  const iconStamp = join(iconOutput, 'source.sha256');
  const iconHash = createHash('sha256').update(readFileSync(iconSource)).digest('hex');
  if (!existsSync(iconStamp) || readFileSync(iconStamp, 'utf8') !== iconHash) {
    const generated = spawnSync(process.execPath, [join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js'), 'icon', iconSource, '--output', iconOutput], { cwd: root, env, stdio: 'inherit' });
    if (generated.error) throw generated.error;
    if (generated.status !== 0) process.exit(generated.status ?? 1);
    writeFileSync(iconStamp, iconHash);
  }
  cpSync(join(iconOutput, 'android'), join(android, 'app', 'src', 'main', 'res'), { recursive: true });
  const manifestPath = join(
    android,
    "app",
    "src",
    "main",
    "AndroidManifest.xml",
  );
  let manifest = readFileSync(manifestPath, "utf8");
  manifest = manifest.replace(
    /android:allowBackup="true"/,
    'android:allowBackup="false"',
  );
  if (!manifest.includes("android:allowBackup="))
    manifest = manifest.replace(
      "<application",
      '<application android:allowBackup="false"',
    );
  writeFileSync(manifestPath, manifest);
  copyFileSync(
    join(root, "config", "android", "MainActivity.kt"),
    join(
      android,
      "app",
      "src",
      "main",
      "java",
      "cn",
      "peoples",
      "todo",
      "MainActivity.kt",
    ),
  );
  const stringsPath = join(
    android,
    "app",
    "src",
    "main",
    "res",
    "values",
    "strings.xml",
  );
  const strings = readFileSync(stringsPath, "utf8").replace(
    /(<string name="(?:app_name|main_activity_title)">)[^<]*(<\/string>)/g,
    "$1褶隙$2",
  );
  writeFileSync(stringsPath, strings);
  configureAndroidReminders(root, android);
}
if (command === "init" || !existsSync(join(android, "gradlew"))) {
  run(["init", "--ci", "--skip-targets-install"]);
}
configure();
if (command !== "init") run([command, ...process.argv.slice(3)]);
