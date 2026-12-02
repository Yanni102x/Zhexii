# 褶隙 · Zhexii 品牌说明

![褶隙图标](../src-tauri/icons/128x128@2x.png)

**收起纷繁，留一道余地。**

2026-11-26 起，应用采用中文名「褶隙」及英文名 **Zhexii**。窗口、设置、手机界面、通知、备份文件名和安装包统一使用该名称。

## 图形与动效

暖纸底板上，两片墨青折面由两级错位留白分开，左下翻出铜色纸角，右上为独立斜切悬片。图形由直接编写的 SVG 路径构成，未导入或描摹第三方图标。色彩、构图和制作记录见 [设计说明](brand/zhexii/README.md)。

动画以 7.2 秒为周期，上折面微微展开，右上悬片浮起，底板和下折面保持稳定。设置页等品牌展示使用动态 SVG；系统图标、侧栏与手机导航使用静态版本。启用「减少动态效果」时自动停止动画。

[动态预览](brand/zhexii/index.html)提供深浅背景、暂停、单色与小尺寸检查。

## 源文件与生成

- [应用 SVG](../src/assets/app-icon.svg)与[动画样式](../src/assets/app-icon-motion.css)来自本次选定的设计源，仅移除了图形标题中的候选标记。
- [动态 SVG](../src/assets/app-icon-animated.svg)、[Windows ICO](../src-tauri/icons/icon.ico)、[高清 PNG](../src-tauri/icons/source.png)及其他桌面图标由脚本生成。
- Android 构建从高清 PNG 生成启动器图标；PWA 图标使用相同图形、暖纸底色与遮罩安全边距。

修改应用图形后运行：

```sh
pnpm icons:generate
pnpm web:icons
pnpm build
```

[独立设计源](brand/zhexii/icon.svg)与[原核查记录](brand/zhexii/review.md)保留初次交付版本，便于追溯。

## 数据兼容与核查范围

应用标识 `cn.peoples.todo`、数据库文件、浏览器存储键、加密备份格式、Agent 工具名与 `PeoplesTodo-Sync/` 同步目录沿用既有值，以继续读取已有数据和客户端配置。跨版本窗口识别兼容 Zhexii、Arclet 与 PeoplesTodo。

当前图形已完成记录中列明的软件样本比较；广泛反向图片检索和图形商标检索仍未完成。接入与本地打包不表示已取得名称或图形的独占权，也不表示已公开发布。
