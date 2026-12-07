# V0.1.3 候选：最终离线数据性能结果

测量日期：2026-12-06。本文使用 `idle-final-balanced` 与 `idle-final-reverse` 两轮新样本，对比冻结 V0.1.2 与搜索优化后的当前源码快照。两轮均退出码 0，状态记录 `noConcurrentMainBuild:true`，即主代理未并发编译；**`exclusiveSystemCpu:false`，没有取得全系统 CPU 独占。** 结果提供离线数据路径证据，不构成桌面运行或发布验收。

本轮万项步骤搜索中位数由冻结对照的 213.470 ms 降至当前的 2.343 ms，未命中由 235.343 ms 降至 1.839 ms。这里的比较全部来自本轮相同输入、驱动和配置的 frozen/current 对照。旧阶段存在编译干扰，其原始样本、日志、汇总及更新前本文均保留为历史，**不混入最终统计，也不用于计算公平的优化前后 speedup**。

## 范围、环境和来源

- Windows x64；Node v24.15.0；Intel Core i5-14400，Node 报告 16 个逻辑处理器；物理内存 16,775,610,368 字节。
- TypeScript 5.9.3 内存转译，ES2022/ESNext；fake-indexeddb 6.2.8。两个源码树共用已安装的离线依赖，没有安装或下载依赖。
- 被测对象为真实 `selectors.ts`、`backendBrowser.ts` 和 `BrowserDatabase`。冻结源码通过驱动的 `registerHooks` 解析自身别名及相对引用，不改写基线，也不生成共享 dist/build 输出。
- 冻结来源由交接 `baseline.json` 指定：V0.1.2，293 个文件。本次聚合逐个复算原 manifest 中全部文件的 SHA-256，**293/293 一致，0 不一致**；每份 frozen 结果的 `sourceIdentity` 也与 manifest 及冻结文件实际字节一致。基线只读。
- 每个版本跨两轮、两种规模的 `sourceIdentity` 完全一致。冻结与当前在该身份清单中的差异仅为 `selectors.ts` 和 `state/appState.ts`；backendBrowser、browserDatabase、privacy、repeat、syncProtocol、crypto、date、i18n 的记录摘要相同。测试状态语言固定为 zh-CN，模块加载不计时。本结论锁定原始结果记录的源码快照，不为测量后工作树的变更背书。
- 全部 8 份结果的 `harnessIdentity`、环境和执行模式一致；驱动、生成器、依赖锁已逐项与仓库实际字节核对。历史 `benchmark-data-executed.mjs` 副本的摘要与本轮不同，原样保留，不作为本轮驱动副本。
- 各测量子进程依次运行；两轮反转执行顺序。未锁定 CPU 频率、亲和性或电源模式，系统及其他进程的调度波动仍可能影响样本。本轮只排除了主代理并发编译，不能宣称系统空闲或全系统独占。
- 所有数据库均为 fake-indexeddb 的进程内存对象；没有测量 GUI、SQLite、磁盘、附件文件、真实用户数据库、`.local` 或凭据。最终汇总阶段仅执行既有数据的校验、计算与脚本语法检查，没有重新采样、编译、联网或启动 GUI。

关键身份摘要：

| 对象 | SHA-256 |
| --- | --- |
| 冻结 293 文件 manifest | `42dc771e26f5e1de34099cab4d5c5990a15163e9fa09a4c166b4caeed0c8729b` |
| 本轮驱动 scripts/benchmark-data.mjs | `e725d71ef3b2af4913158a2f76493c12a34205238cc2b2b05aa72217dbd20a51` |
| 生成器 tests/helpers/synthetic-data.mjs | `443c9bb7ae44faa8ac40f97470b68c3bf18f9d9d813a3092a2c7e17873df73d7` |
| 共用依赖锁 pnpm-lock.yaml | `62775417395b6d79db6492927a1e28d19313c90770b6c27a3b3db59ff4ac5293` |
| 冻结 selectors.ts | `68d9237d299e580e4aa165a7973d26402141b9898c6dd0944d43af698d349c8a` |
| 本轮当前 selectors.ts | `994abab1f271591b5ca4d2f5a66580a56ff5bdb8e84449519f54c56fda6ddddf` |

## 输入与快照契约

固定种子 `20261206`，任务日期固定在 2026-01；同一生成器产生 1,000 / 10,000 个任务。输入生成与序列化在计时外。同规模四份结果的 `contract` 和 `selectorCounts` 一致；聚合器还读取两轮输入文件的实际字节，核对其 SHA-256 与 contract 相符。

| 原始任务规模 | 活动 / 删除任务 | 全部 / 活动步骤 | 重复规则任务 | 附件元数据 | 浏览器便携 JSON 字节 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 942 / 58 | 400 / 376 | 91 | 50 | 479,857 |
| 10,000 | 9,412 / 588 | 4,000 / 3,764 | 910 | 500 | 4,801,458 |

生成器的 `schemaVersion:6` 是 Bootstrap 数据版本，不能原样当作浏览器备份版本导入。浏览器 `portableSnapshot` 接受 `peoples-todo/snapshot` 的 version 1–4，本轮实际导入的是派生的 **version 1 活动便携快照**，不是 version 6 浏览器备份。Rust snapshot 支持到 schema 6，本轮没有执行 Rust。

驱动检查任务→清单、步骤→任务、附件→任务关系、重复规则和附件声明大小。活动便携快照保留活动任务、其步骤和共享设置，不带删除任务、附件元数据或文件。真实 `snapshotImport` 后验证活动任务、步骤和重复规则；真实 bootstrap 按产品契约返回空附件数组。另一个低层 BrowserDatabase 数据集保留全部任务、删除记录、全部步骤，以及 `syncState.attachments` 中的 50/500 条元数据，用于完整读取和单项写入。

固定生成器的分布不均匀，默认清单恰好没有任务。驱动选择第一个含未完成活动任务的清单，并断言预期命中的工作负载非空。清单结果为 208/2,091 项，计划为 257/2,574 项，标题搜索为 836/8,365 项，步骤搜索为 167/1,672 项，未命中为 0 项。这是固定夹具，不代表多种真实业务分布。

| 规模 | schema6 原始输入 SHA-256 | 活动便携 v1 输入 SHA-256 |
| --- | --- | --- |
| 1k | `45ea194c548d9f06dbacbeb8e1f93313b3f2f49e61fc28c3f298e38d3e54edd8` | `4f67c9203b51f7e855e85d524dcbdd8e89850f8802037beac8a7bf04e0cec667` |
| 10k | `615bb9dc1f95080261c8d92dc78b5f135c9833175c18cf688adeb512cb288b1b` | `059efbf51f4d10325388790d0c6ebf1ee90cceac9cd11343d4aa52c3e663f8f5` |

## 采样与合并方法

每个版本/规模使用单独 Node `--expose-gc` 进程。每个指标先预热 3 批，再保留 15 批正式样本。清单、计划、三种搜索和 rows100 每批 3 次，counts 每批 30 次，其余每批 1 次。原始文件保留 `elapsedMs`、batch、`msPerOperation`、采样前后完整 `process.memoryUsage()`。

balanced 轮的 1k 为冻结→当前，10k 为当前→冻结；reverse 轮完全反向。聚合器只读取这两轮的 8 份原始结果，以相同规模、版本、metric、batch 合并 **15+15=30** 个 `msPerOperation`。共有 56 组、1,680 个正式批次、6,600 次正式操作调用，不含预热。全部 raw 连同轮次及来源保存在 `combined-idle-final.json`，没有剔除慢样本、截尾、挑选最佳轮次或混入旧阶段数据。

中位数为排序后第 15、16 项的均值；p95 为最近秩第 29 项，max 为第 30 项。单轮 15 样本的最近秩 p95 等于 max，因此必须保留两轮及合并最大值。CPU 小操作的尾部是批次均摊尾部，不能当作单次 GUI 交互 p95，也没有给出统计置信区间。

每批前的显式 GC 在计时外；操作期间发生的 GC、异步等待、fake-indexeddb 结构化克隆和业务验证包含在耗时内。驱动的结果断言、输出写入、输入准备及连接预关闭在计时外。指标单位是完成操作的墙钟毫秒，不是纯 CPU 指令时间。

`bootstrap-active` 是连接已打开时的实际后端读取、过滤与克隆。`bootstrap-reopen-active` 在每次计时前关闭连接，再测打开内存 IDB 连接及读取，不包含模块编译、磁盘冷启动或 GUI 启动。`rows100` 只计算一百个实际任务行选择器，不创建 React 树、DOM 或帧。`tasksPut100` 每次调用产品批量接口一次，提交一百项真实修改，整项结束后核对持久标题和任务总数；不能除以一百后当作独立单任务保存时延。

## 最终耗时结果

每格为 **median / p95 / max，单位 ms/operation**，显示 3 位小数；JSON 保留完整精度，证据报告显示 6 位小数。rows100 和 tasksPut100 的一次 operation 各为整组一百项。

### 1,000 个任务

| 工作负载 | 冻结 V0.1.2 | 当前搜索优化后 |
| --- | ---: | ---: |
| selectors.list | 0.060 / 0.084 / 0.109 | 0.061 / 0.088 / 0.099 |
| selectors.planned | 0.065 / 0.079 / 0.081 | 0.066 / 0.107 / 0.116 |
| selectors.search-title | 0.165 / 0.205 / 0.227 | 0.159 / 0.194 / 0.206 |
| selectors.search-step | 1.771 / 3.137 / 3.181 | 0.275 / 0.328 / 0.342 |
| selectors.search-miss | 1.888 / 2.040 / 2.125 | 0.240 / 0.331 / 0.345 |
| selectors.counts | 0.023 / 0.033 / 0.040 | 0.023 / 0.031 / 0.032 |
| selectors.rows100 | 0.595 / 0.716 / 0.722 | 0.604 / 0.657 / 0.664 |
| database.read-full | 11.413 / 15.646 / 15.994 | 10.943 / 12.405 / 12.748 |
| database.run-one-full | 15.257 / 18.957 / 19.409 | 14.559 / 18.114 / 19.572 |
| backend.snapshotImport-active | 18.735 / 20.802 / 22.262 | 18.234 / 26.800 / 33.832 |
| backend.bootstrap-active | 14.961 / 18.302 / 22.225 | 14.671 / 16.540 / 19.521 |
| backend.bootstrap-reopen-active | 14.367 / 19.260 / 20.099 | 13.884 / 15.839 / 16.188 |
| backend.taskPut-one | 13.180 / 14.559 / 15.890 | 13.420 / 16.095 / 16.408 |
| backend.tasksPut100 | 14.054 / 25.449 / 29.800 | 13.814 / 15.832 / 15.987 |

### 10,000 个任务

| 工作负载 | 冻结 V0.1.2 | 当前搜索优化后 |
| --- | ---: | ---: |
| selectors.list | 0.470 / 0.592 / 0.602 | 0.492 / 0.840 / 1.000 |
| selectors.planned | 0.423 / 0.518 / 0.639 | 0.458 / 0.535 / 0.694 |
| selectors.search-title | 1.352 / 1.448 / 1.521 | 1.069 / 1.203 / 1.312 |
| selectors.search-step | 213.470 / 223.570 / 238.534 | 2.343 / 2.604 / 2.660 |
| selectors.search-miss | 235.343 / 247.910 / 250.469 | 1.839 / 2.758 / 2.959 |
| selectors.counts | 0.232 / 0.304 / 0.309 | 0.238 / 0.317 / 0.331 |
| selectors.rows100 | 5.364 / 6.276 / 6.676 | 5.061 / 7.155 / 7.879 |
| database.read-full | 127.833 / 164.710 / 165.798 | 118.227 / 133.433 / 151.180 |
| database.run-one-full | 164.220 / 173.240 / 183.214 | 166.815 / 178.157 / 622.577 |
| backend.snapshotImport-active | 204.539 / 218.870 / 226.591 | 213.006 / 225.946 / 240.561 |
| backend.bootstrap-active | 333.938 / 355.842 / 370.666 | 334.068 / 352.283 / 383.789 |
| backend.bootstrap-reopen-active | 339.906 / 393.873 / 585.422 | 347.084 / 381.136 / 381.453 |
| backend.taskPut-one | 158.757 / 174.790 / 207.947 | 154.079 / 163.695 / 167.000 |
| backend.tasksPut100 | 158.070 / 178.566 / 186.410 | 150.124 / 167.051 / 177.358 |

慢尾仍存在：万项当前 `database.run-one-full` 的 p95 为 178.157000 ms、max 为 622.576700 ms；冻结 `bootstrap-reopen-active` 的 p95 为 393.872700 ms、max 为 585.422000 ms。千项当前导入 max 为 33.832100 ms。上述样本全部保留；本轮没有记录足以解释这些尾部的调度/GC 追踪，不能将其归因于搜索优化，也不能宣称已经消除卡顿。

## 最小 selector 搜索优化与冻结对照

产品改动限于 `src/data/selectors.ts` 的搜索匹配辅助函数及未完成/已完成两个搜索入口。原算法在标题和备注未命中后，为每个候选任务重新执行 `state.steps.some`。当前实现每次搜索规范化查询，在首次需要步骤匹配时扫描一次全部步骤，将命中的 taskId 放进本次调用的局部 Set，再供任务筛选复用。

保留 trim/lowercase、空查询、标题/备注短路、活动/完成过滤、排序及输出语义；没有跨调用持久缓存，步骤改变后下次调用立即重建。没有改变 rows100、启动组装、数据库格式、冲突协议或全快照持久化模型。

既有独立访问计数显示，万项步骤搜索旧算法检查 30,113,626 次步骤归属，未命中检查 33,460,000 次；优化后两种查询均只访问 4,000 个步骤标题，标题直接命中仍为零次步骤访问。千项对应为一次 400 步扫描。profile 独立执行，不混入正式耗时样本。旧算法的步骤归属访问数与新算法的步骤标题访问数是不同计数，分别说明重复遍历与单次扫描边界。

| 规模 / 搜索 | 本轮冻结中位数 ms | 本轮当前中位数 ms | 冻结 / 当前中位数 |
| --- | ---: | ---: | ---: |
| 1k 标题 | 0.165267 | 0.158867 | 1.04 |
| 1k 步骤 | 1.771200 | 0.275433 | 6.43 |
| 1k 未命中 | 1.888417 | 0.240317 | 7.86 |
| 10k 标题 | 1.351933 | 1.069233 | 1.26 |
| 10k 步骤 | 213.469800 | 2.342517 | 91.13 |
| 10k 未命中 | 235.343133 | 1.838517 | 128.01 |

比值用未舍入的本轮中位数计算，描述固定夹具下冻结与当前的差异；它们不是旧受干扰阶段的前后加速比，也不是所有数据分布、GUI 帧数或整机性能承诺。语义对照与访问计数支持步骤搜索重复扫描减少的结论；未变化的数据库、bootstrap 等路径不能归因于该优化。

既有语义验证覆盖 10 种查询 × 5 种排序 × 未完成/已完成两个入口，包括标题、备注、步骤、中英文、大小写、前后空白、纯空白、未命中、删除记录及步骤更新；另以步骤标题访问次数约束每次至多一次扫描，标题直接命中和空查询不读步骤。历史语义验证日志记录相关测试 56/56 通过；最终汇总没有重跑这些检查，也没有执行基于毫秒阈值的验收。

## 最终内存边界

以下为 worker 完成全部操作、合成夹具及选择器状态仍存活时显式 GC 后的两轮区间，以及全部正式样本结束瞬间采到的最大 RSS。MiB = 1,048,576 字节。

| 规模 / 版本 | GC 后 heapUsed MiB | GC 后 RSS MiB | 样本结束 RSS 最大值 MiB |
| --- | ---: | ---: | ---: |
| 1k 冻结 | 24.520–24.524 | 236.379–237.254 | 241.434 |
| 1k 当前 | 24.526–24.529 | 236.168–236.395 | 240.910 |
| 10k 冻结 | 69.275–71.101 | 373.555–374.484 | 394.824 |
| 10k 当前 | 71.102–71.104 | 375.148–375.539 | 395.434 |

JSON 保存每轮 GC 前/后的完整字节值、合并区间，以及每个 metric 的 rss、heapTotal、heapUsed、external、arrayBuffers 样本结束中位/p95/max 和全部样本前后值。万项当前 GC 后 heapUsed 为 74,556,112–74,558,160 字节，RSS 为 393,371,648–393,781,248 字节；最大样本结束 RSS 为 414,642,176 字节。

RSS 包含 Node、TypeScript 编译器、模块缓存、合成夹具副本、内存 IDB 和测试驱动，不能解释为 WebView/GUI 或安装版内存。结束瞬间采样无法捕获操作内部真正峰值；此处没有“峰值工作集”、长期泄漏曲线或零额外分配的结论。搜索临时 Set 的内部峰值没有采到；冻结万项 GC 后 heapUsed 自身跨轮为 69.275–71.101 MiB，也不支持以这一小组数据承诺稳定内存差值。

## 后续性能边界

万项当前 bootstrap 中位数为 334.067750 ms，而完整数据库读取为 118.227350 ms。两者数据集合不完全相同，不能直接相减当作某个函数的成本。源码中的步骤关系过滤仍有逐项线性查找；后续可在同一次 bootstrap 中先建立活动 listId/taskId Set，再核对删除清单和孤立子项边界。本轮没有实施该建议。

万项当前单任务后端编辑中位数为 154.078750 ms，批量一百项为 150.124400 ms，与 BrowserDatabase 整份读取、验证、序列化及条件提交模型相符。它们是内存 IDB 下的后端路径成本，不能拆成磁盘成本，也没有证明某一次 clone 冗余。快照、冲突、隐私与加密契约未因本轮而更改。

任务修改和 tasksPut100 测到真实 backend 为止，不覆盖 store 动作、订阅发布、恢复队列或 store→waitForWrites。未覆盖 GUI 渲染、帧耗时、GUI 内存、SSR、桌面启动、SQLite/磁盘/附件 I/O、手机设备、长期内存增长和加密数据库；需要这些结论时应另行设计和测量。

## 只读复算与证据

证据根目录和冻结源码根目录由环境变量显式提供。公开文档不携带开发者机器路径；原始合成输入及本机证据不随公开源码提交。以下命令从仓库根目录在 Git Bash 执行，仅使用已安装 Node，不重新采样：

```sh
export PEOPLES_TODO_PERFORMANCE_ROOT='<本次专用性能证据目录的绝对路径>'
export PEOPLES_TODO_BASELINE_ROOT='<冻结源码目录的绝对路径>'
node --check "$PEOPLES_TODO_PERFORMANCE_ROOT/aggregate-idle-final.mjs"
node "$PEOPLES_TODO_PERFORMANCE_ROOT/aggregate-idle-final.mjs" --verify
```

聚合脚本置于证据目录，包含中文说明，且不导入性能驱动或产品模块。首次运行用 `wx` 只新建 `combined-idle-final.json` 和 `idle-final-report.md`，已有输出则拒绝覆盖；`--verify` 完整重算并逐字比对已有输出，不写入。它固定只读取本轮两目录，不遍历搜集历史运行。完整复核还需要交接 `baseline.json`、原 manifest 和对应仓库驱动/生成器/依赖锁字节；文件已变更时会拒绝把它们当作本轮身份。

本轮证据均相对于 `PEOPLES_TODO_PERFORMANCE_ROOT`：

- `idle-final-status.json`：两轮顺序、起止时间、退出码及主代理无并发编译/非全系统独占标记。
- `idle-final-balanced/{frozen,current}-{1000,10000}.json` 与 `idle-final-reverse/{frozen,current}-{1000,10000}.json`：唯一参与最终统计的 8 份完整结果。
- 两目录中的 `input-schema6-{1000,10000}.json`、`portable-v1-{1000,10000}.json`、日志与 `summary.json`：原始输入及单轮记录；聚合重新核对原始 JSON，不依赖单轮摘要代替 raw。
- `aggregate-idle-final.mjs`：固定输入的纯统计与身份校验脚本；`combined-idle-final.json`：完整 56 组统计、1,680 条 raw、内存、文件摘要及身份；`idle-final-report.md`：6 位小数结果和精确内存字节。
- `../baseline.json`、`../baseline-source.manifest.json` 及 `PEOPLES_TODO_BASELINE_ROOT`：交接来源和 293 文件冻结基线；本轮核对结果写在 combined 的 `baselineIntegrity`。
- `search-profile-before.json`、`search-profile-after.json`：独立步骤访问计数；`selectors-validation.log`、`typecheck.log`：既有语义及类型验证记录。

历史证据全部保留：`final-balanced/`、`final-reverse/`、`optimized-balanced/`、`optimized-reverse/` 及其日志，`combined-final.json`、`combined-optimized.json`、`optimization-comparison.json`、旧 `aggregate-results.mjs` 和输出均未覆盖。旧阶段有编译干扰，其中的前后比值不能作为公平 speedup。历史 `benchmark-data-executed.mjs` 摘要为 `8ef25ea8ddb2baaf5dd37b09f325567c7f6af51a253f1b92aa45f92ebfad1f3d`，与本轮驱动不同；这一差异明确记录于新 combined 的 `harnessAudit`。

`public-performance-before-idle-final.md` 保存本次更新前公开文档的逐字副本，便于审计旧表格和旧解释。`probe-3samples/`、`measured-15samples/` 继续保留；后者使用空默认清单，不用于正式结果。历史慢尾与本轮慢尾都没有删除，也没有用新结果覆盖旧样本。
