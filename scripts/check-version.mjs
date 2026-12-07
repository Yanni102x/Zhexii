import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { projectRoot } from './public-files.mjs';

/** 断言前端、Tauri、Cargo 和可选发布标签版本一致，并返回应用版本。 */
export function checkVersion(root = projectRoot) {
  /** 读取项目内指定 JSON 配置，解析失败直接向上传递。 */
  const json = (file) => JSON.parse(readFileSync(resolve(root, file), 'utf8'));
  const manifest = json('package.json');
  const tauri = json('src-tauri/tauri.conf.json');
  const cargo = readFileSync(resolve(root, 'src-tauri/Cargo.toml'), 'utf8');
  const lock = readFileSync(resolve(root, 'src-tauri/Cargo.lock'), 'utf8');
  const settings = readFileSync(resolve(root, 'src/app/SettingsDialog.tsx'), 'utf8');
  const cargoVersion = cargo.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
  const lockVersion = lock.match(/name = "peoples-todo"\r?\nversion = "([^"]+)"/)?.[1];
  // 设置页与更新模块从 package.json 读取版本，避免增加第二份前端版本常量。
  assert.match(settings, /t\("版本 \{0\}[^\n]+\[APP_VERSION,/, 'Settings must display the shared application version');
  const version = manifest.version;
  assert.match(version, /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/);
  for (const [name, actual] of Object.entries({ tauri: tauri.version, cargo: cargoVersion, cargoLock: lockVersion })) {
    assert.equal(actual, version, `${name} version must match package.json`);
  }
  const expected = process.env.RELEASE_TAG;
  if (expected) assert.equal(expected, `v${version}`, 'Release tag does not match application version');
  return version;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  console.log(`Application versions agree: ${checkVersion()}`);
}
