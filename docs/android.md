# 安卓版

安卓版沿用 React、Tauri 2 和 SQLite，与桌面端共用任务数据结构和同步协议。手机界面参考现代 Apple 应用的排版与分组方式，使用大标题、圆角分组、半透明底部导航和底部编辑面板。没有引入 Apple 专有字体或图标资源。

## 界面与操作

- **今天**：今日进度、待办、已完成、建议加入今天的任务。
- **计划**：按逾期、今天、明天和之后分组，也可以点选本周日期。
- **清单**：清单与分组、重要任务、新建清单、图标与配色编辑。
- **新建任务**：底部 `+` 打开编辑面板，可设置清单、截止日期、备注和重要标记。
- **任务详情**：编辑标题、步骤、备注、日期、提醒和重复规则。
- **搜索**：搜索所有清单的标题、备注与步骤，同时保留已完成结果。
- **返回**：先关闭当前弹层，再返回上一个页面。

浅色、深色、宣纸及跟随系统均可使用。浏览器窗口宽度不超过 760px 时可预览手机界面；原生安卓版始终使用手机界面。浏览器预览使用独立的 IndexedDB 与引导任务，不能替代安卓安装验收。

## 构建环境

- Node.js 24、pnpm 11.7.0、Rust 1.90+。
- JDK 17 或更高版本，设置 `JAVA_HOME`。
- Android SDK、SDK Platform 36 和 37.0、Build Tools 36.0.0、Platform Tools（匹配当前 Tauri CLI 及插件）。
- Android NDK 27.2.12479018，设置 `ANDROID_HOME` 和 `NDK_HOME`。
- Rust Android ARM64 目标：`rustup target add aarch64-linux-android`。

可通过 Android Studio 的 SDK Manager 安装 SDK 与 NDK，按 SDK 工具提示阅读并接受许可证。环境变量只需在当前终端中可见；不必修改全局设置。

## 命令

```sh
pnpm install --frozen-lockfile
rustup target add aarch64-linux-android
pnpm android:init
pnpm android:dev
pnpm android:build --debug
```

`android:dev` 需要已连接并授权 USB 调试的手机，或正在运行的模拟器。模拟器若使用 x86_64，需另装 `x86_64-linux-android` Rust 目标。

`android:build --debug` 生成带调试签名的 ARM64 APK，可用于本地安装测试。默认最低 Android 8.0（API 26）；请保持 Android System WebView 更新。产物在 `src-tauri/gen/android/app/build/outputs/apk/`。

```sh
pnpm android:build
```

以上生成 release APK，正式分发前需要配置自己的 Android 签名；仓库不保存签名私钥。未签名 APK 不能作为可安装正式版发布。

`scripts/android.mjs` 会在需要时初始化 Tauri Android 工程，并应用受版本管理的 `config/android/MainActivity.kt`：处理系统栏、刘海与软键盘尺寸，同时关闭 Android 自动云备份，避免任务库和同步凭据进入系统备份。应用名显示为“褶隙”，启动图标由现有 `src-tauri/icons/source.png` 生成，使用源文件哈希避免重复生成。生成的 Gradle 工程不进入源码仓库。

脚本优先使用环境变量；也能发现当前工作区 `.local/android/` 下的 `sdk/`、`jdk/<发行版>/` 和 `sdk/ndk/<版本>/`。这些目录都是本机工具，不会导出到公开源码。

## 数据与当前边界

- 安卓原生版将 SQLite 和同步附件保存在应用私有目录，卸载会清除本地数据。可配置 WebDAV、GitHub 或 S3 与桌面同步。
- 文件夹同步依赖桌面文件系统路径，安卓端不提供此入口。
- 同步算法、重复任务和软删除沿用桌面实现；同步凭据仍存于本机设置，未加密。
- 已保存的到期提醒由 Android AlarmManager 和独立广播接收器调度，不依赖界面保持打开或 Rust 轮询线程持续运行。任务修改、完成、删除、导入及同步提交后会重新安排；触发时重新读取任务状态，排除已完成、已删除及已触发的提醒。
- 在设置中允许通知；Android 提供“闹钟和提醒”权限时，可继续允许准时提醒。未允许精准闹钟时使用系统的非精准调度，省电状态下可能延后。系统强行停止应用后需重新打开；部分厂商还可能要求允许后台运行。
- 手机重启、应用更新及系统时间或时区变化后会尝试恢复系统提醒。超过 30 分钟的陈旧提醒不再补弹；自动同步仍只在应用进程运行期间工作，未改为独立后台同步服务。
- 安卓首版可同步附件元数据和受支持提供方的文件，但暂不提供附件的系统文件选择、打开和分享；请在桌面端管理附件。
- 可导入现有 JSON 备份；安卓原生版尚不提供系统文件导出。JSON 备份仍不包含附件文件及其关联。
- 桌面快速捕获、全局快捷键、开机启动与多窗口能力仅在桌面编译和展示。

## 验证

```sh
pnpm test
pnpm build
pnpm version:check
pnpm privacy:check
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib
cargo check --locked --manifest-path src-tauri/Cargo.toml --all-targets
pnpm android:build --debug
```

安装后应检查首次启动、中文输入、增删改任务、重启持久化、返回键、软键盘、横竖屏、系统栏、通知权限，以及使用测试账户的双端同步。只使用合成任务和测试附件，不使用真实用户数据库作夹具。

2026-11-25 已完成前端构建、26 项前端数据测试、86 项 Rust 测试（另有 2 项真实服务测试跳过），以及 Android ARM64 debug/release 构建。浏览器验证覆盖新增与编辑后的持久化、完成与搜索、日期筛选、清单创建、弹层和菜单逐层返回、主题与 320px 窄屏，并检查了桌面布局。当前没有连接安卓设备，实机安装、软键盘、通知与双端真实同步仍需验收。交付的预览 APK 使用测试签名，不作为正式发布签名。

2026-11-30 的开发预览修复将安卓提醒改为系统调度，并补充权限入口、清单/任务状态校验、重复触发保护和 4 项 JVM 时间计算测试。任务列表勾选完成后会先保存，再以约 220 毫秒淡出收起；减少动态效果时跳过动画。桌面及手机尺寸的浏览器检查已覆盖动画中间帧、刷新持久化与减少动态效果。当前未连接安卓设备，普通后台、锁屏、系统回收进程、重启恢复和厂商省电策略下的实际送达仍需实机验收。

2026-12-02 的 V 0.1.1 开发预览修复安卓设置的系统返回层级：在分类内容页先返回分类列表，再按一次才关闭设置。Android ARM64 调试 APK 构建通过；当前未连接安卓设备，尚未实机安装验证。
