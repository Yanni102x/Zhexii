# 贡献约定

## 开始之前

先阅读 [开发说明](docs/development.md) 与 [架构说明](docs/architecture.md)。本项目采用 [MIT 许可证](LICENSE)；提交贡献时，应确保有权提供相关代码或素材，并同意以同一许可证分发。

## 提交问题

- 使用合成任务复现，并写明应用版本、Windows 版本、操作步骤、预期和实际结果。
- 截图前遮盖任务、备注、用户名、邮箱、内网地址和本机目录。
- 不上传数据库、JSON 备份、同步文件、真实附件、Token 或完整配置。
- 涉及安全漏洞或已泄漏凭据时，遵循 [安全说明](SECURITY.md)。

## 修改代码

1. 保持变更范围清晰，不把修复混成整体重构。
2. 对数据兼容、重复任务、日期、快捷键和捕获保存补充有意义的回归测试。
3. 不在测试中访问真实用户任务库或真实云端账户。
4. 更新受影响文档；检查无个人路径、凭据和调试产物。
5. 运行下列检查并在 Pull Request 中说明结果与未验证边界。

```sh
pnpm install --frozen-lockfile
pnpm version:check
pnpm privacy:check
pnpm test
pnpm build
```

```sh
cd src-tauri
cargo test --locked --lib
cargo check --locked --all-targets
```

## 提交信息与身份

提交标题描述实际行为变化，正文说明原因、验证和限制。需要隐藏个人邮箱时，请自行配置仓库级公开身份或平台提供的 noreply 邮箱。

维护者不会因一次改动自动改写整个 Git 历史。发现密钥泄漏时应先撤销或轮换，再处理历史和已有副本。
