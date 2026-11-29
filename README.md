# dsh-collector（采集插件）

把外部来源发布的原始事实，按“先归档、再解析、再校验、最后幂等落库”的顺序收进本地，供后续分析与工具读取。面向 DeepSeek Harness（DSH）桌面版，同时带 Host 工具半侧和插件页配置卡片。

本仓库按 `落地方案-01-采集插件-v1.0.md` 与两份 DSH 开发文档实现；接口已对照本机 DSH 0.2.2（cordis 4.1.0、dsh-settings 0.1.7、dsh-tools 0.1.7、dsh-client-ui-plugin-manager 0.2.2）逐项核对。

## 职责边界

做：

- 抓取：来源适配器发请求或读本地夹具，按来源配置的超时/重试/并发执行。
- 归档：原始响应按内容寻址压缩落盘，归档失败则整批失败，不允许“没存证就落库”。
- 解析：把来源格式映射为统一事实，保留来源时间、统计期、单位与原始字段。
- 校验：结构无效或明确违反来源约束的记录拒绝；跳变等异常标记 `suspicious` 但照常入库。
- 落库：同一自然键按指纹去重，内容变化追加 revision，旧版本永不覆盖。
- 暴露：`collector_run` / `collector_status` / `collector_selfcheck` / `collector_replay` 四个工具，以及插件页上的配置卡片。

不做：

- 不做业务解释、不调用任何 LLM、不做交易决策。
- 不在工具参数里接受任意 URL，来源与地址只能来自插件配置。
- 不在页面读取运行状态（当前 DSH 版本没有给第三方插件的 Remote 通道），状态统一走 `collector_status`。

## 安装

```powershell
dsh plugin --profile desktop add dsh-collector@file:<本项目所在目录>
# 例如：dsh-collector@file:D:/path/to/dsh-collector
```

重启 DSH，打开“插件 → 采集插件”，先启用采集、再按需打开数据源。默认只带一个“内置演示行情”来源（关闭状态），它读包内夹具，不发网络请求，适合验证全链路。

配置写入 profile 的 `cordis.patch.yml` 中 `id: collector` 这一行，升级插件包不会覆盖用户配置。

## 配置项

| 字段 | 默认 | 作用 |
| --- | --- | --- |
| `enabled` | `false` | 总开关。关闭时手动与定时采集都拒绝执行，已入库数据不受影响。 |
| `intervalMinutes` | `0` | 插件内置定时器间隔，0 表示不启动定时器。调度权只在本插件，避免与外部定时器双跑。 |
| `defaultTimeoutMs` | `10000` | 单次请求超时。 |
| `maxConcurrency` | `2` | 同时执行的来源数。 |
| `retryLimit` | `2` | 单次请求重试次数，5xx 与网络错误才重试。 |
| `maxBackfillDays` | `7` | 单次回补窗口上限，超出直接拒绝。 |
| `archiveRetentionDays` | `90` | 归档保留天数，每次采集结束后清理过期归档。 |
| `dataDir` | `$DSH_HOME/collector` | 数据目录，非易变字段，在 profile 配置里改。 |
| `sources[]` | 见下 | 来源列表，工具只能引用这里存在的 id。 |

来源字段：

```yaml
id: demo-market          # 唯一 id
label: 内置演示行情
kind: demo               # demo | http-json
category: market         # market | news | macro | holdings | derivatives
enabled: false
expectedIntervalMinutes: 60   # 用于缺口提示
credentialRef: BINANCE_KEY    # 可选；解析顺序 credentials.resolve → 同名环境变量
endpoint: https://example.com/api?from={from}&to={to}  # http-json 必填
rules:
  - { id: close-must-be-positive, kind: range, field: close, min: 0.000001 }
  - { id: close-jump-guard, kind: jump, field: close, maxJumpPct: 20 }
```

## 图形界面：采集台

左侧栏“采集台”是常驻主面板，不用开对话就能看和操作：

- 顶部：采集总开关状态、回补天数、刷新、立即采集。
- 四个概览：健康来源数、事实总数与修订数、归档文件数与占用、上次执行状态。
- 来源表：每个来源的健康、最新数据时间、连续失败次数、最后错误与缺口提示，右侧可直接单源采集。
- 最近执行：触发方式、状态、写入/拒绝条数，失败时展开首条错误。
- 归档：按时间列出原始响应，可一键重放；重放走本地归档，不访问外部来源。
- 自检：快速自检与连通性自检，逐项显示 pass / warn / fail 与说明。

页面每 20 秒自动刷新一次（标签页可见时）。采集总开关关闭时按钮禁用并提示去插件配置里启用。

数据只走 Host 注册在 DSH connection 上的 `/collector` RPC，且只接受 owner Peer；页面不发外部网络请求、不读文件、不接触密钥。

不重启 DSH 也能先看版式：`npm run preview` 用构建产物里的真实组件加示例数据渲染出 `docs/preview-collector.html`，截图见 `docs/preview-collector.png`。预览只是渲染结果，按钮不发请求。

## 工具

- `collector_run`：参数 `source?`、`from?`、`to?`、`maxItems?`，返回执行 id、状态、计数与每个来源的错误。
- `collector_status`：健康度、最近成功/失败、连续失败次数、最新数据时间、缺口提示、最近执行、存储占用。
- `collector_selfcheck`：快速自检；`deep: true` 时额外探测已启用来源连通性，不触发采集。
- `collector_replay`：按归档 id 重放，只走本地归档，不访问外部来源。

## 数据目录

```text
<dataDir>/
  archives/<source>/<YYYY-MM-DD>/<sha256>.json.gz  # 原始响应（内容寻址）
  archives/<source>/<YYYY-MM-DD>/<sha256>.meta.json
  facts/<category>/<shard>/<keyHash16>-r<N>.json    # 事实，只增不改
  keys/<category>/<shard>/<keyHash>/current.json    # 当前修订指针
  keys/<category>/<shard>/<keyHash>/revisions.ndjson
  execs/<YYYY-MM>/<execId>.json                     # 执行记录
  rejects/<execId>.ndjson                           # 被拒绝记录及原因
  state/<source>.json                               # 来源状态
  locks/                                            # 写入串行化锁
```

## 实现要点

- 唯一约束不靠数据库：`factId = keyHash-rN`，同键写入在文件锁内串行，`current.json` 原子重命名，事实文件只新增。一台机器上多个任务并发也不会写出同一 revision。
- 指纹包含字段、质量状态、观测时间、统计期与单位。指纹相同即视为同一条事实，重复采集与重复重放都不会产生新行。
- 归档写入先于解析；归档目录不可写时来源直接失败，不会出现“有事实、无原始响应”的状态。
- 日志、归档元数据中的 URL 查询参数与 Authorization 头统一脱敏；配置页只显示 `credentialRef` 名称，不显示密钥。
- Host 构建把 schemastery 等纯 JS 依赖打进 `lib/index.js`，第三方插件不依赖 profile 里能否解析到 `@deepseek-ai/*` 运行时包；客户端只外置 `react`。

## 构建与测试

```powershell
npm run build      # esbuild 产出 lib/index.js 与 lib/client.js
npm run typecheck  # tsc 检查 Host 半侧（客户端 JSX 由构建保证）
npm test           # 构建 + 离线冒烟 + 界面渲染冒烟
```

冒烟测试不联网、不写用户目录，使用临时目录并在结束时清理。

## 已知边界

- 采集台的状态与操作来自插件自己的 RPC 通道；DSH 没有给第三方插件的通用 Remote，所以没有复用设置页的数据通道，而是注册了 `/collector` 这一个专用通道。
- 配置编辑仍只发生在“插件 → 采集插件 → 配置”的卡片里。采集台只读配置、只做观察与触发，避免出现两份配置来源。
- 存储层用文件实现，满足单机幂等与 revision 语义；跨机共享或多进程高并发写入需要换成数据库实现（`FileStore` 已把读写接口收在一处）。
- `demo` 来源读固定夹具，日期是 2026-11-28，仅用于验证链路；真实来源请按 `docs/接入新来源.md` 增加适配器。
- 定时调度默认关闭（`intervalMinutes: 0`）。打开后调度权归本插件，不要再挂一个外部定时任务重复触发。
