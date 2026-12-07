# 字体使用与授权记录

核对日期：2026-12-04。本文记录当前源码和构建资源的字体使用方式，不代替字体文件或设备操作系统的许可。

## 当前实现

`src/styles/tokens.css` 只声明本机字体回退栈。源码与清理基线构建中未发现随包的 `.woff`、`.woff2`、`.ttf`、`.otf`、`.eot` 或 `.ttc`，也未发现 `@font-face` 或远程字体下载。

当前没有可删除的随包字体文件。字体文件的删除数量和体积收益均为 **0**；CSS 中的字体名称不表示应用携带了相应字体。

## 各类字体的边界

| 字体候选 | 当前使用方式 | 授权依据与限制 |
|---|---|---|
| Segoe UI Variable Text/Display、Segoe UI、Microsoft YaHei UI、Consolas | 系统已安装时使用 | Windows 系统字体规则；不随包复制或转换 |
| PingFang SC、Hiragino Sans GB、SF Mono | 设备可用时使用 | 适用设备的 macOS 及字体来源许可；不作跨平台分发授权 |
| Cascadia Code | 本机已安装时使用 | 上游许可正文为 SIL OFL 1.1，含保留字体名称 |
| Noto Sans SC | 本机已安装时使用 | Noto CJK Sans 上游许可正文为 SIL OFL 1.1 |
| system-ui、ui-monospace、sans-serif、monospace | 浏览器通用字体族 | 由设备字体环境解析，不是项目附带的字体文件 |

Microsoft 官方 FAQ 说明，应用可使用 Windows 系统范围安装的字体渲染内容，网页也可在 CSS 字体栈中指定这些字体名称。该许可不能直接延伸为复制 Windows 字体文件、转成 Web 字体或随应用再分发的权利。

Apple 的 macOS 软件许可在字体条款中允许按该许可、运行 Apple 软件时使用所含字体显示和打印内容；嵌入还受具体字体的限制。实际适用的是目标设备安装版本及字体来源的许可，不能把系统显示用途或开发者字体下载包理解为向 Windows、Linux 或服务器分发字体的许可。

Cascadia Code 和 Noto Sans SC 的上游正文均标明 OFL 1.1。若将来嵌入它们，应另外核对所选字体版本，保留完整许可和版权信息，并遵守修改、保留字体名称及不得单独销售字体等条件。本项目当前没有分发这些字体文件。

## 一手来源

- [Microsoft Font redistribution FAQ](https://learn.microsoft.com/en-us/typography/fonts/font-faq)：应用显示、CSS 字体栈与文件再分发的区别。
- [Apple 软件许可入口](https://www.apple.com/legal/sla/)：按目标设备选择适用的软件许可。
- [Apple macOS 软件许可样本，字体条款 2.E](https://www.apple.com/legal/sla/docs/macOS27.pdf)：本次读取的官方条款，不据此判断任何设备的实际安装版本。
- [Cascadia Code 上游 LICENSE](https://github.com/microsoft/cascadia-code/blob/main/LICENSE)：正文为 OFL 1.1；GitHub API 返回的 `NOASSERTION` 不能替代阅读正文。
- [Noto CJK Sans 上游 LICENSE](https://github.com/notofonts/noto-cjk/blob/main/Sans/LICENSE)：正文为 OFL 1.1。

## 后续维护

新增字体文件、`@font-face`、CDN 字体或改变字体来源时，应更新本记录并重新检查包体资源。维护者还需确认设备与所安装字体的来源合法；本次核查没有读取用户字体目录，也没有为第三方操作系统或字体授予额外权利。
