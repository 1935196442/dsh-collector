# dsh-collector（采集插件）v2.0

把外部来源发布的原始事实，按“先归档、再解析、再校验、最后幂等落库”的顺序收进本地，并给出**三个可用的出口**：插件页看图表、AI 工具查数据、其他插件编程读取。面向 DeepSeek Harness（DSH）桌面版。

1.0 解决“能采”，2.0 解决“采什么、采完怎么用”：

| 环节 | 2.0 的状态 |
| --- | --- |
| 头：数据从哪来 | 8 个真实适配器 + 15 条预置来源模板（Binance / OKX 现货与合约衍生品、东财 K线 / 新闻 / 宏观 / 实时快照） |
| 腰：采进来做什么 | 归档、校验、幂等落库（沿用 1.0，语义未变） |
| 尾：数据给谁用 | 插件页「数据浏览」、`collector_query` / `collector_export` 工具、`ctx.get('collector')` 服务 |

## 采集范围

| 类别 | category | 预置来源 |
| --- | --- | --- |
| 加密货币行情 | `market` | `binance-btc-1h`、`okx-btc-1h`（双源冗余） |
| 加密货币衍生品 | `derivatives` | 资金费率 `binance-funding-btc` / `okx-funding-btc`，持仓量 `binance-oi-btc-1h` / `okx-oi-btc-1h`（双源冗余） |
| 全国股市行情 | `market` / `holdings` | `em-index-000001`（上证指数）、`em-stock-000001-pa`（平安银行）；实时快照 `em-quote-000001`、`em-quote-000001-pa` |
| 全国大事件 | `news` | `em-news-caijing`（财经新闻栏目） |
| 全国经济数据 | `macro` | `em-macro-cpi` / `-ppi` / `-pmi`（月度）、`em-macro-gdp`（季度） |

数据契约 `collector.fact/v1` 未改动；`category` 集合与四类需求本来就匹配（衍生品复用 `derivatives`）。

## 职责边界

做：

- 抓取：适配器发请求（超时、有限重试、站点级最小间隔），URL 只来自代码常量与来源配置。
- 归档：原始响应按内容寻址压缩落盘，归档失败则整批失败，不允许“没存证就落库”。
- 解析：把来源格式映射为统一事实，保留来源时间、统计期、单位与原始字段；`parse` 是纯函数，归档重放复用它。
- 校验：结构无效或明确违反来源约束的记录拒绝；跳变等异常标记 `suspicious` 但照常入库。
- 落库：同一自然键按指纹去重，内容变化追加 revision，旧版本永不覆盖。
- 暴露：7 个工具、1 个服务、2 个页面（采集 / 数据浏览）、11 个 RPC 端点。

不做：

- 不做业务解释、不调用任何 LLM、不做交易决策、不出买卖信号。
- 不做多用户与云同步；单机自用。
- 不在工具参数里接受任意 URL，来源与地址只能来自插件配置。
- 存储边界：不引入 SQLite 或其他外部数据库；查询用的索引只是 `facts/index.ndjson` 这一个可重建的追加式文件，不是独立存储引擎。

## 安装

```powershell
dsh plugin --profile desktop add dsh-collector@file:<本项目所在目录>
# 例如：dsh-collector@file:D:/path/to/dsh-collector
```

重启 DSH，打开“插件 → 采集插件”，先启用采集、再按需打开数据源。预置的 6 个来源默认全部关闭——启用哪个源由你决定，插件不会替你先联网。

配置写入 profile 的 `cordis.patch.yml` 中 `id: collector` 这一行，升级插件包不会覆盖用户配置。

## 配置项

| 字段 | 默认 | 作用 |
| --- | --- | --- |
| `enabled` | `false` | 总开关。关闭时手动与定时采集都拒绝执行，已入库数据不受影响。 |
| `intervalMinutes` | `0` | 插件内置定时器间隔，0 表示不启动定时器。调度权只在本插件，避免与外部定时器双跑。 |
| `defaultTimeoutMs` | `10000` | 单次请求超时。 |
| `maxConcurrency` | `2` | 同时执行的来源数。 |
| `retryLimit` | `2` | 单次请求重试次数；5xx、429 与网络错误才重试。 |
| `maxBackfillDays` | `7` | 单次回补窗口上限，超出直接拒绝。 |
| `archiveRetentionDays` | `90` | 归档保留天数，每次采集结束后清理过期归档。 |
| `archiveRetentionByCategory` | `{}` | 按类别覆盖归档保留天数，如 `{ market: 30 }`；未列出的类别沿用上一条。 |
| `execRetentionDays` | `30` | 执行记录保留天数；只清理运维记录，不影响已入库事实。 |
| `dataSizeWarnBytes` | `2 GiB` | 数据目录磁盘告警阈值（字节）；`0` 表示不告警。 |
| `maxBodyBytes` | `20 MiB` | 单个响应体字节上限，超限即中断并报错。 |
| `proxyUrl` | `''` | 代理地址；留空直连。支持 `http` / `socks5` / `socks5h`，**不支持 `https:` 代理协议**（见下方「代理与凭据」）。 |
| `allowEnvFallback` | `false` | 凭据服务未命中时，是否回退读取 `DSH_COLLECTOR_<ref>` 环境变量；默认关闭。 |
| `dataDir` | `$DSH_HOME/collector` | 数据目录，非易变字段，在 profile 配置里改。 |
| `sources[]` | 见下 | 来源列表，工具只能引用这里存在的 id。 |

来源字段：

```yaml
id: binance-btc-1h             # 唯一 id
label: Binance BTC 1小时 K线
kind: binance                  # demo | http-json | binance | okx | eastmoney | em-news | em-macro | binance-deriv | okx-deriv | em-quote
category: market               # market | news | macro | holdings | derivatives
enabled: false
expectedIntervalMinutes: 60    # 用于缺口提示（超过 3 倍视为缺口）
symbol: BTCUSDT                # binance 交易对 / okx instId
interval: 1h                   # binance 1h/1d，okx 1H/1D
minIntervalMs: 1000            # 该来源最小请求间隔
credentialRef: SOME_KEY        # 可选；先走凭据服务，未命中仅在 allowEnvFallback 开启时读 DSH_COLLECTOR_SOME_KEY
endpoint: https://example.com/api?from={from}&to={to}   # 仅 http-json 必填
secid: '1.000001'              # eastmoney 市场.代码
klt: 101                       # eastmoney 周期：101 日线 / 60 小时线
column: '344'                  # em-news 栏目号
reportName: RPT_ECONOMY_CPI    # em-macro 东财数据中心报表名
dataset: funding               # binance-deriv / okx-deriv：funding（资金费率，8 小时结算点）| openInterest（持仓量，配合 interval）
rules:
  - { id: close-must-be-positive, kind: range, field: close, min: 0.000001 }
  - { id: close-jump-guard, kind: jump, field: close, maxJumpPct: 20 }
  - { id: high-not-below-low, kind: invariant, field: high, other: low, op: gte }
```

规则四种：`required`（必须有值）、`range`（数值区间，超出记为可疑）、`jump`（与上一版比跳变百分比）、`invariant`（两个字段的二元比较，`op` 取 `gte/lte/gt/lt`，违反直接拒收）。`invariant` 的 `field`、`other`、`op` 缺一即被丢弃并告警——方向猜错会让规则变成「恒通过」或「全量拒收」，两种都是静默失效。

### 代理与凭据

**代理协议**：`proxyUrl` 只接受 `http`、`socks5`、`socks5h` 三种协议。`https:` 代理不在白名单内——当前实现用明文 HTTP 连代理端点，对 https 代理会连错端口且不做 TLS，能配上却必然失败，因此在校验阶段直接拒绝。需要走 https 代理时，请改用代理客户端对外暴露的 HTTP CONNECT 端口（通常形如 `http://127.0.0.1:7890`）。

**凭据解析顺序**：先由宿主凭据服务 `credentials.resolve(ref)` 取值；未命中时**默认不读任何环境变量**。只有在配置里显式开启 `allowEnvFallback: true` 后，才回退读取带前缀的环境变量 `DSH_COLLECTOR_<ref>`（例如 `credentialRef: SOME_KEY` 对应 `DSH_COLLECTOR_SOME_KEY`）。错误日志与界面提示只展示协议、主机、端口，不会回显代理地址里的用户名密码。

> **行为变更（升级注意）**：旧版本在凭据服务未命中时会直接读取与 `credentialRef` 同名的进程环境变量。**升级后旧的环境变量写法不再生效**：原先把密钥放在裸 `SOME_KEY` 环境变量里的配置，需要把环境变量改名为 `DSH_COLLECTOR_SOME_KEY`，并显式开启 `allowEnvFallback`，否则凭据解析不到。

自然键口径（决定幂等是否有效，**不能含价格与抓取时间**）：

| 数据 | 自然键 |
| --- | --- |
| 加密 K 线 | `{source, symbol, interval, openTime}` |
| A 股 K 线 | `{source, secid, klt, date}` |
| 新闻 | `{source, newsId}`（缺 id 退化为 `{source, title, publishTime}`） |
| 宏观指标 | `{source, indicatorCode, period}` |
| 合约衍生品 | `{source, symbol, dataset, point}`（`symbol` 是标的币、`point` 是结算/采样时点） |
| 实时快照 | `{source, secid, tradingDay}`（一天一条，同日重复抓取覆盖同一条） |

## 三个出口

### ① 插件页：采集台 + 数据浏览

左侧栏“采集台”是常驻主面板，顶部两个 tab：

**采集**

- 顶部：采集总开关状态、回补天数、刷新、立即采集。
- 四个概览：健康来源数、事实总数与修订数、归档文件数与占用、上次执行状态。
- 来源表：健康、最新数据时间、连续失败次数、最后错误与缺口提示，右侧可单源采集；连续失败 3 次的来源以红色 badge 高亮。
- 最近执行、归档重放、自检（快速 / 连通性）。

**数据浏览**

- 筛选条：类别、标的、来源 id、天数、条数上限。
- K 线图：`fields` 含 open/high/low/close 时绘制蜡烛图，**涨红跌绿**（收 ≥ 开红 `#e04b4b`，收 < 开绿 `#2fa36b`），带最高/最低/最新标注与时间刻度。
- 折线图 + 数据卡片 + sparkline：宏观指标与指数走势；卡片给出最新值、涨跌幅、迷你走势。
- 新闻时间线：按发布时间倒序，标题可悬浮看全文。
- 跨源对账卡片：同一标的、同类别、同统计期存在多个来源时才出现，列出各来源数值与偏差率；一致时只报「全部一致」，分歧超过 8 条会明说还有多少条未展示。单来源不发这次查询。
- 明细表：20 条/页分页，`ok` / `suspicious` 质量徽标，行内展开原始 fields。

页面每 20 秒自动刷新一次（标签页可见时）。页面不发外部网络请求、不读文件、不接触密钥，数据只走 `/collector` RPC。

不重启 DSH 也能先看版式：`npm run preview` 用构建产物里的真实组件加示例数据渲染出 `docs/preview-collector.html`。

### ② AI 工具

| 工具 | 用途 |
| --- | --- |
| `collector_run` | 触发一次采集（`source?` / `from?` / `to?` / `maxItems?`） |
| `collector_status` | 来源健康、连续失败、缺口提示、最近执行、存储占用、告警列表 |
| `collector_selfcheck` | 快速自检；`deep: true` 额外探测已启用来源连通性（不触发采集） |
| `collector_replay` | 按归档 id 重放，只走本地归档 |
| `collector_query` | 按 `category / symbol / source / from / to / limit / order` 查事实，返回 `fields` + `quality` |
| `collector_reconcile` | 跨源对账：按标的把多来源同一统计期的数值放一起比，给出偏差率与分歧点；只读，不触发采集 |
| `collector_export` | 导出 CSV（UTF-8 BOM，Excel 直接打开）或 JSON 到 `<dataDir>/exports/`；返回值带 `total` / `truncated`，被 limit 截断时调用方可感知 |

`collector_query` 只返回每个自然键的**最新 revision**，不会被历史修订撑大结果集。

### ③ 供其他插件调用

```ts
const collector = ctx.get('collector')          // 无需 inject 也可 get
const facts = await collector.query({ category: 'market', symbol: 'BTCUSDT', limit: 20 })
const report = await collector.status()
// 覆盖度：窗口内「应有多少期 / 实到多少期」，用来发现"有数据但漏了半段"
const cover = await collector.coverage({ source: 'binance-btc-1h', from, to })
```

服务面：`version` / `dataDir` / `query` / `reconcile` / `coverage` / `status` / `collect` / `selfcheck` / `archives` / `executions` / `archiveDetail` / `probe`。只暴露读与受控触发，不暴露存储与适配器。

## 数据目录

```text
<dataDir>/
  archives/<source>/<YYYY-MM-DD>/<sha256>.json.gz  # 原始响应（内容寻址）
  archives/<source>/<YYYY-MM-DD>/<sha256>.meta.json
  facts/<category>/<shard>/<keyHash16>-r<N>.json    # 事实，只增不改
  facts/index.ndjson                                # 事实级索引（可重建的追加式缓存）
  keys/<category>/<shard>/<keyHash>/current.json    # 当前修订指针
  keys/<category>/<shard>/<keyHash>/revisions.ndjson
  execs/<YYYY-MM>/<execId>.json                     # 执行记录
  rejects/<execId>.ndjson                           # 被拒绝记录及原因
  state/<source>.json                               # 来源状态
  exports/*.csv|*.json                              # collector_export 的产物
  locks/                                            # 写入串行化锁
```

## 实现要点

- 唯一约束不靠数据库：`factId = keyHash-rN`，同键写入在文件锁内串行，`current.json` 原子重命名，事实文件只新增。
- 指纹包含字段、质量状态、观测时间、统计期与单位；指纹相同即视为同一条事实。
- 归档写入先于解析；归档目录不可写时来源直接失败，不会出现“有事实、无原始响应”。
- 查询优先走事实索引（`facts/index.ndjson`）：一次流式读索引即可按时间窗/类别/来源/标的过滤，同一 `keyHash` 只留最大 revision。索引被判定落后（覆盖的自然键数少于磁盘上的自然键数）或损坏时，自动回退遍历 `facts/` 并顺手重建；回退路径的耗时与数据量线性相关。
- 索引是否落后按**自然键数**比较，不按事实文件数：同一自然键的多个修订各占一个文件，若拿索引覆盖的键数去比事实文件数，只要发生过一次修订，有效索引就会被误判成 stale，每次查询都退化成扫全库 + 重建。
- 限流按站点记账：采 Binance 不会被迫等东财的上一次请求；来源级 `minIntervalMs` 与 `fetchText` 的超时、重试、退避配合。
- 日志、归档元数据里的 URL 查询参数与 Authorization 头统一脱敏；配置页只显示 `credentialRef` 名称。
- Host 构建把 schemastery 等纯 JS 依赖打进 `lib/index.js`，第三方插件不依赖 profile 里能否解析到 `@deepseek-ai/*`；客户端只外置 `react`。

## 构建与测试

```powershell
npm run build      # esbuild 产出 lib/index.js 与 lib/client.js
npm run typecheck  # tsc 检查 Host 半侧
npm test           # 构建 + 20 个离线测试（smoke / adapters / query / export / acceptance / 各 regression-* / ui-render / review-fixes；完整清单见 package.json 的 test 脚本）
npm run soak       # 压缩时长稳定性压测（替代 24h 长跑，输出里明确标注）
npm run live       # 真实接口实采（需要网络），逐源打印结果并落 tmp/live-check/report-*.json
```

离线测试不联网、不写用户目录，使用临时目录并在结束时清理。新增测试文件放在 `test/*.ts`，`build.mjs --test` 会自动打包成同名 `.mjs`。

验收清单与证据见 `docs/v2-验收证据.md`；数据源实测记录见 `docs/数据源实测.md`。

## 已知边界

- **未做 24h 连续实跑**：稳定性以 `npm run soak`（300 轮完整采集链路 + 2400 次修订写入 + 堆内存采样）替代，结论与替代方式都写在输出里。
- 宏观数据走东财数据中心：CPI / PPI / PMI（月度）与 GDP（季度）已预置；统计局 `data.stats.gov.cn` 403、同花顺 `d.10jqka.com.cn` 连接失败，均未接入。社融等指标复制 `em-macro` 来源换 `reportName` 即可，主值列在 `src/sources/emMacro.ts` 的 `PRIMARY_VALUE_COLUMN` 里登记（未登记时取第一个数值列）。
- 衍生品只取资金费率与持仓量两类公开指标（Binance fapi / OKX rubik），未接入逐笔成交与盘口深度。
- 东财接口有反爬与改版风险：归档已保存原始响应，接口变了可以 `collector_replay` 验证解析改动；单次抓取有条数上限与最小间隔。
- **可重放窗口 = 归档保留期**：重放依赖 `archives/` 里的原始响应，默认 90 天（`archiveRetentionDays`）到期即被清理。过期后 `facts/` 里的解析结果仍在、仍可查询，但原始响应已删，**无法再重放验证解析改动**。需要长期可重放的类别（如 `macro`、`news`）请在 `archiveRetentionByCategory` 里单独调大保留天数。
- 采集台的状态与操作来自插件自己的 `/collector` RPC（只接受 owner）；配置编辑仍只在“插件 → 采集插件 → 配置”的卡片里，避免两份配置来源。
- `demo` 来源读包内夹具（日期固定 2026-11-28），只用于离线验证链路。
- 存储层用文件实现，满足单机幂等与 revision 语义；跨机共享或多进程高并发写入需要换数据库实现。
- 定时调度默认关闭（`intervalMinutes: 0`）。打开后调度权归本插件，不要再挂外部定时任务重复触发。
