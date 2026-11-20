# dsh-project-hub 设计

> 一句话：把「需求 → 文档/WBS/后端设计 + 所属项目」和「哪天在开发哪个项目的哪个需求」
> 收进一张 SQLite 台账，按项目 / 需求 / 日期随时检索。
>
> 已实现：§1–§8。**方案（未实现）：§9 需求冲突预判与变更对账** —— 治「新需求评审看不出与既有实现的冲突」
> 与「需求变更没回写到文档」两个痛点，含数据模型、采集方式、验收口径与分期。

## 1. 事实源与目录

- 事实源：SQLite `$DSH_HOME/project-hub/hub.db`（与 dsh-memory-core 同款做法：`node:sqlite`
  的 `DatabaseSync`，WAL + busy_timeout，迁移表 `meta.schema_version`）。
- 派生：`/project-hub/api/*` HTTP 路由（给 Web 面板）+ agent 工具面（`ph_*`）。
- 备份：`$DSH_HOME/project-hub/backups/hub-YYYYMMDD.db`（`VACUUM INTO`）。
- **不联网也能用**：GitHub（仓库 jackchen13755/dsh-project-hub）只是代码的家，数据不上云。

## 2. 数据模型（schema v1）

| 表 | 作用 | 关键列 |
| --- | --- | --- |
| `meta` | 键值 | `schema_version`、`last_scan_at` |
| `projects` | 项目台账 | `id`(slug) `name` `root` `remote` `aliases` `kind` `last_seen_at` |
| `requirements` | 需求台账（按需求 ID 唯一） | `id` `no` `title` `project_id` `status` `priority` `tags` `extra` `last_worked_at` `archived_at` + 各类**主链接镜像** `doc_url/doc_title`、`wbs_url/wbs_note`、`design_url/design_note`、`ui_url/ui_note` |
| `requirement_links` | **链接事实源**（每类可多条） | `requirement_id` `kind`(doc/wbs/design/ui/other) `url` `title` `note` `sort`，唯一键 `(requirement_id, kind, url)` |
| `work_logs` | 开发记录（手工 + 扫描） | `date` `project_id` `requirement_id` `kind` `title` `detail` `minutes` `source` `session_id` `evidence` `archived_at` |
| `activity` | 扫描派生的「天 × 项目 × 需求 × 会话」聚合 | `date` `project_id` `requirement_id` `session_id` `msgs` `tool_calls` `first_time` `last_time` `sample` |
| `scanned_sessions` | 扫描水位（增量） | `session_id` `path` `cwd` `project_id` `mtime` `bytes` `days` `scanned_at` |

- 需求 ID 前缀由实现侧拼接：无 `id` 时用 **`<项目显示名大写>-<需求号>`**（`spms` → `SPMS-5921`）。
  用显示名而不是 slug，是因为同一个产品的多个仓库（`work/spms` 与 `work/spms-ui/spms`）目录名相同、
  slug 不同；用显示名可让同一个需求（SPMS-5921）只占一条台账，而每条开发记录仍保留自己的
  `project_id`，报表照样能区分是哪个仓库。
- **链接是多条模型（v4）**：UI 设计 / 需求文档 / WBS / 后端设计 / 其它，**每类都可以多条**；
  `requirement_links` 是事实源，`requirements` 的旧列只是「各类第一条链接」的镜像（老接口继续可用）。
  写入语义：`links:[{kind,url,title,note}]` 按 `(kind,url)` upsert；`replaceLinks:true` 时按类整体替换
  （只动传了的类别）；单值字段 `docUrl/wbsUrl/designUrl/uiUrl` = **替换该类主链接**（换 URL 会清空旧标题）。
  文档类链接缺标题会逐条读回（一次保存最多 3 条，避免贴十几条链接时打爆网络）。
- 扫描生成的工作记录幂等：唯一索引 `(date, project_id, requirement_id, session_id) WHERE source='session-scan'`。
- 搜索用 `LIKE` 子串匹配（数据量百级，实测毫秒级），中文不需要分词器。
- `search().days` 与 `report().days` **同一口径**（扫描活动 + 手工记录都出现），避免面板两个视图对不上；
  只有手工记录的那天会回查 `projects` 表补 `projectName`。
- 项目 id 用 Unicode slug（`\p{L}\p{N}`）：中文目录保留，不与同名 ASCII 目录撞 id，也不塌成 `unknown`。
- 扫描 `dryRun` 报的是「**将会写入**多少」（回查部分唯一索引），不是恒为 0。

## 3. 会话扫描（「哪天开发了哪些项目的哪些需求」）

- 会话日志：`$DSH_HOME/sessions/<mangled-cwd>/<session-id>/session.v<N>.jsonl.zstd`，
  **多帧 zstd 追加**，必须逐帧解压（帧边界算法见 `dsh-memory-core/lib/session-log.js`，本插件自带一份实现）。
- 第 1 条事件是会话头：`{type:'session', id, createdAt, cwd, agentPreset}` → 明文 `cwd` 直接给出**项目**。
- 之后每条事件都有 `time`（epoch ms）+ `seq`：按 `Asia/Shanghai` 归日 → **哪一天**。
- 从 `user/message` / `assistant/message` 文本里抽需求号（`【5921】`、`#5921`、`REQ-5921`、
  `BUG 55036`、`需求 5921`、`单号 5921`）→ **哪个需求**。
- 增量（**唯一模式**）：`scanned_sessions` 记 `mtime+bytes`，未变则跳过；失败过的会话下次重试。
  提取规则变更要重新派生时，走 schema 迁移清空水位（见 `lib/schema.js` v2），不提供「全量重扫」入口。
- `limit` 的语义是**本轮真正扫描的会话数上限**（默认 300，文件枚举始终看全量）——否则会话总数一旦超过
  limit，排在后面的会话会永远轮不到。
- 产出：`activity` 明细 + `work_logs`（`source='session-scan'`，标题形如「开发 SPMS-5921」）。

## 3.5 标签（`requirements.tags`）

一列逗号拼接的文本（`parseTags` 支持数组或中英文逗号字符串）。三处用法与两个口径：

| 用途 | 实现 |
| --- | --- |
| 聚合给 UI | `store.listTags({archived,project})` → `[{tag,count}]`，按条数降序、同数按**码位**排序（不用 `localeCompare('zh')`：排序随 ICU 版本飘，下拉顺序会变） |
| 筛选 | `listRequirements({tag})` / `search({tag})`，SQL 用 `(',' || REPLACE(tags,' ','') || ',') LIKE '%,tag,%'` 做**整词**匹配 —— 否则「评审」会把「待评审」也捞进来 |
| 输入补全 | 客户端 `parseTagInput` / `addTagToText` / `tagSuggestions`（排除已选、排除像 URL 的条目、按次数降序、最多 12 个） |

> 实测坑：有人在「标签」框里贴了 Figma 设计稿链接（应填在「UI 设计」链接里）。所以
> `tagSuggestions` 会把含 `://`、超过 32 字的条目挡在建议之外，避免这种脏数据扩散成"标签"。

## 3.8 文档结构化信息（`lib/doc-meta.js`，schema v5）

从需求文档页面里读四类东西（**全部结论来自一条真实 Confluence 页面的实测**）：

| 信息 | 来源 | 备注 |
| --- | --- | --- |
| 标题 | `<h1 id="title-text">` → `<title>`（剥 ` - 空间 - 站点` 后缀）→ 正文 h1 | Confluence **REST 的 `title` 最干净**，有 pageId 时优先用它 |
| **谁创建的** | Confluence `/rest/api/content/<id>?expand=history,version,space` | ⚠️ 服务端 HTML **没有**创建者；页面 JS 包里那行 `//作者 xxx@…` 是**插件作者注释**，拿它当创建者就是误判（实测踩到） |
| **谁是产品** | 正文「相关人员」表：`产品：X` / `UI：Y` / `前端：Z` / `后端：…` / `QA：…` | `产品经理 > 产品负责人 > 产品` 依次取；全量角色塞 `extra.roles`（不为每个角色加列） |
| **UI 设计链接** | 正文文本 **+ `<a href>`**（`PC端：<figma>` / `APP端：<figma>`） | 只在 `href` 里的也要收（夹具先行暴露了这个漏洞）；保存时按 `(requirement_id,'ui',url)` **OR IGNORE** 并入，重复保存不会长两条 |

保存路径（`store.saveRequirement`）：**先读文档 → 再定需求号/需求 ID → 落 creator/product/roles → 并入 UI 链接**，
返回 `{ noFromTitle, metaFromDoc, uiFromDoc }` 供面板与工具提示「需求号 5922 取自标题 / 带出 2 条 UI 链接」。

> 隐私：这一层解析过的真实人名/域名**不得**进仓库 —— 测试夹具一律用假人名（张三/李四）与 `*.example.com`。

## 3.9 多项目 + 每个项目的「端」（schema v6）

一条需求常常要在多个项目里开发（PC 端一个仓库、APP 端另一个）。模型：

| 位置 | 作用 |
| --- | --- |
| `requirement_projects(requirement_id, project_id, platform, is_primary, sort)` | 需求 ↔ 多项目；`platform` 就是「端」；**第一条 = 主项目** |
| `requirements.project_id` | 保留为**主项目镜像**（需求 ID 前缀、老筛选口径靠它）；`setRequirementProjects` 会同步（空列表时不动，避免需求变孤儿） |
| `listRequirements({project})` | 改成「主项目 **或任一挂载项目**」命中，否则副项目里的需求筛不出来 |

**提示词按端裁剪**（`briefPlatformSlice`）：
- 判据是「链接标题**正好等于**一个端名」（`PLATFORM_TITLES`），不是「包含」——
  `《后端设计》` 含「后端」，用包含法会把这条**通用资料**当成服务端剔掉（实测踩到）。
- 本端的 + 没标端的都留；另一端的剔出去，并在提示词末尾写一行
  「另有 N 条属于 X 的资料**本次不用看**」，不做静默丢弃。
- 任务段写死：`本次只做 **X 端** 的开发` / `只实现与 X 端相关的部分；文档里其它端（Y）的内容不要实现、不要照抄`
  / `文档中只描述其它端的段落直接跳过，并在结论里说明「与本次无关」`。

### 3.9.1 卡片上的工作区「多选」与「一次开多个会话」（2026-11-02）

用户要求原话：「卡片上的工作区可以多选，多选时开启对应多个会话」；确认过**仍然是点击才开启**，
只是点一次会给每个选中的工作区各开一个会话。

| 位置 | 规则 |
| --- | --- |
| `chooseProjects(list, pickedIds)` | 纯函数：点过的（按**卡片顺序**，不是点选顺序）→ 主项目 → 第一个。空选择也回主项目，保证「开新会话」永远有目标 |
| `togglePickedProject(id, projectId, list)` | 点一下加入 / 再点移出；**起点取"点之前实际选中的那几个"**（默认主项目不在 state 里，是回落值 —— 不这么做第一次点第二个就会把主项目挤掉，多选永远只有一个）；**至少留一个**（否则界面看着没选、实际照开主项目，提示与行为相反） |
| 按钮标签 | 多选时写「开新会话（N 个）」，否则一次点出 N 个会话没有任何预告 |
| 基线下拉（2026-11-02 合并） | 原来三个按钮「开新会话 / ·当前分支 / ·master」→ 改成**一个 `BranchPicker` 下拉 + 一个按钮**（`BRANCH_MODES` = `''` 不拉分支 / `'current'` / `'master'`，取值与宿主 `normBranchMode` 同一套写法；客户端独立模块不能 import，故有本地 `normBranchModeInput` 归一化）。多选之后三个按钮都会"开一堆"，既挤又容易点错 —— 用户要求合并。基线**按需求记**（`pickedBranch[reqId]`，默认 `''`），换一条需求不会被上一条的选择带跑；卡片与详情共用同一份。按钮文案把「开几个 + 哪个基线」都写出来（`开新会话（2 个·master）`） |
| `openRequirementSessions(id, targets, {open, onStep})` | 模块级、串行，逐个工作区开；**一个失败不影响其它**。`open` 可注入 → 这条链路能脱离 React 直接测 |
| 成败判定 | `sendPromptToNewSessionDetailed` 返回 `{ok, text}`：**「会话没建起来 / 简报没发出去」也是失败**。老实现只把 throw 当失败 → 汇总把「没开成」报成 ✓（代码审查抓到的 blocker） |
| 重入 | `openBusyRef`（ref，不是 state）：卡片与详情各有一套按钮、`busy` 是全局布尔，没这道锁会同时跑两轮 → 同一工作区开两个会话 |
| 汇总文案 | 压成**一行**（顶部提示条不保留换行）；失败带状态说明（状态可能已被改成「开发中」） |

### 3.9.2 读文档 → 认出「工作区 + 端」并回填（2026-11-02）

用户要求原话：「读文档信息是希望能分辨出需要的工作区和端信息，回填」。

`lib/doc-meta.js` 的 `parseTargets()` 产出**强/弱两档证据**，这条分档是核心设计：

| 档位 | 来源 | 允许做什么 |
| --- | --- | --- |
| 强（`strongPlatforms`） | UI 设计稿标签（`PC端：<figma>`）、明写的平台行（`平台：PC、APP` / `涉及端：…`） | 允许**写库**补「端」 |
| 强（`strongProjectTokens`） | 明写的 `项目/工作区/仓库：X`、代码托管地址 `github.com/org/repo` | 允许**自动挂项目** |
| 弱（其余 `platforms` / `weakProjectTokens`） | 正文顺口提到的端、正文里出现的其它拉丁标识符 | **只提示，绝不写库** |

为什么必须分档（两条都是实测踩到的坑）：
- 正文一句「本次涉及服务端接口改造」若被当成证据写进 `platform=服务端`，
  `briefPlatformSlice` 随后会把 `PC端/APP端` 那两张设计稿全剔出提示词 —— 等于读文档把资料弄丢；
- 正文写「影响 report 模块」时，一个叫 `report` 的项目会被归一化全等命中、被悄悄挂到需求上。

回填规则（`store.saveRequirement`，**只补空、不覆盖**）：
1. 调用方显式传了 `projects` → 一个字都不改，建议只出现在返回值 `targetsFromDoc` 里；
2. 需求还没有任何项目 → 用强证据命中的项目补上（端只在**强证据只指向一个端**时带）；
3. 已有一个项目、端空着、强证据只指向一个端 → 补端；文档写了多端 → 端留空（无从判断谁做哪端）。
4. 归档项目不参与匹配；认不出来就什么都不做，也不报错（fail-soft）。

面板侧同一口径：表单点「读信息」用 `matchDocTargets(projects, targets)`（只看 `strong*`）回填项目行与端，
反馈文案区分「已自动填入」与「未自动填（请自己选）」—— **不能说填了其实没填**。

## 4. 需求文档标题（R4）

`lib/doc-title.js`：`local:`/绝对路径 → 读文件（front-matter `title:` → 首个 `# H1` → 文件名）；
`http(s)` → 抓 HTML（10s 超时、256KB 截断）→ `<title>`（剥站点后缀）→ 首个 `<h1>`。
`ph_save_requirement` 默认 `readTitle`，标题缺省时自动回填。

**取页带登录态（`lib/page-fetch.js`，与 dsh-zentao-workbench 同款策略链）**：
① 浏览器中继（`dsh-fetch-page` 守护进程 `127.0.0.1:9317` 的 `POST /forward`，扩展自动附带登录 Cookie）
> ⚠️ **只要守护进程可达就实测转发，不看 `/status` 的 `running` 标志**：本机实测 `running:false` 时
> `POST /forward` 依然 200 拿到页面（禅道插件注释里也记了「该标志不可靠，以实测为准」）。
> 本项目曾信了这个标志 → 中继整跳被跳过 → 掉到裸 fetch → 内部站点只剩登录页（用户实测报障）。
→ ② cookie jar（Netscape 格式：`$DSH_COOKIE_JAR` / `~/.config/zentao/cookies.txt` /
`~/.dsh/storages/dsh-zentao-workbench/cookies.txt`，按 host 匹配、剔除过期）
→ ③ 裸 fetch。**会话失效时服务端给的往往不是登录表单，而是一个跳转壳**
（禅道实测 153 字节：`<script>self.location='/index.php?m=user&f=login&referer=…'</script>`，既无 `<title>` 也无表单），
所以链路会**跟一跳**（最多 2 跳）后再判定。**拿到登录页时**（`looksLikeLoginPage`：标题以 登录/登陆/login 开头、
或「账号+密码」表单、或「请先登录」文案、或跳转目标含 `f=login`）不写标题，而是返回
`{ ok:false, source:'needs-login', needsLogin:true, staleJar, hops, strategy, error }`（error 里带上每一跳的原因与处置建议），
避免把「登录」两个字当需求标题存进台账。
> 实测：本机 `~/.config/zentao/cookies.txt`（2026-09-23 导出）里的会话已过期 → 服务端把请求跳到登录页，
> 链路如实报 `staleJar:true` 并提示「重新导出 jar 或连上浏览器扩展」；`~/.local/bin/zentao-export-cookies` 重导后即可自动读回真实标题。
> jar 没命中时 `jarLookup()` 会带回「扫过的 jar 里都有哪些 host」，错误里直接说
> 「jar 里没有 X 的 Cookie（现存的 jar 只有：zen.example.com）」，比「没有可用的 jar」有用得多。
>
> 坑：判定正则不能写 `(登录)\b` —— `\b` 只在「词字符/非词字符」交界成立，中文不是 `\w`，
> `登录 - 禅道` 永远匹配不上（本项目实测踩过）。

## 5. 项目来源（R3）

`lib/projects.js`：候选 = ① 当前会话 cwd 及其子目录里的 git 仓库；② 会话日志里出现过的 cwd；
③ 库里已有项目。项目 id 由「去掉工作根前缀后的相对路径」slug 化（`spms`、`spms-ui-spms`），
有 git remote 时附 `remote` 便于识别。UI 用下拉选择，工具面也可传 `project` 名/别名。

## 6. HTTP API 契约（前缀 `/project-hub/api`）

统一 JSON；失败 `{ ok:false, error }` + 4xx/5xx。

| 方法 | 路径 | 入参 | 返回 |
| --- | --- | --- | --- |
| GET | `/status` | - | `{ ok, version, dbPath, counts:{projects,requirements,workLogs,activity,scannedSessions}, lastScanAt, scanIntervalMinutes }` |
| GET | `/projects` | `cwd?` | `{ ok, projects:[{id,name,root,remote,requirementCount,lastWorkedDate,lastSeenAt}], candidates:[{id,name,root,source}] }` |
| POST | `/projects/add` | `{ name, root?, aliases? }` | `{ ok, project }` |
| GET | `/requirements` | `project?,q?,status?,archived?,limit?,offset?` | `{ ok, total, items:[{id,no,title,projectId,projectName,status,tags,updatedAt,lastWorkedAt,workCount,archivedAt,links:[{id,kind,kindLabel,url,title,note}]}] }` |
| GET | `/requirements/get` | `id` | `{ ok, requirement（含 links 与各类主链接字段）, logs:[...], days:[...] }` |
| POST | `/requirements/save` | `{ id?,no?,project,title?,docUrl?,wbsUrl?,designUrl?,uiUrl?,…Note?,links?:[{kind,url,title?,note?}],replaceLinks?,status?,priority?,tags?,readTitle? }` | `{ ok, requirement（含 links）, titleRead:{title,source}\|null, linkKinds }` |
| POST | `/requirements/link/add` | `{ id, kind, url, title?, note? }` | `{ ok, link, links:[...] }` |
| POST | `/requirements/link/remove` | `{ id, linkId? \| kind?+url? }` | `{ ok, removed, links:[...] }` |
| POST | `/requirements/status` | `{ id, status }`（只改状态，严格校验 7 个正式状态 + 中文别名；卡片下拉与「开新会话自动置开发中」都走它） | `{ ok, changed, requirement }` |
| POST | `/requirements/archive` | `{ id, archived? }` | `{ ok, changed, requirement }` |
| POST | `/requirements/delete` | `{ id }` | `{ ok, deleted }`（**硬删**：连同该需求的全部链接） |
| GET | `/logs` | `project?,requirement?,from?,to?,kind?,q?,limit?,offset?` | `{ ok, total, items:[{id,date,projectId,requirementId,kind,title,detail,minutes,source,sessionId,evidence}] }` |
| POST | `/logs/add` | `{ date?,project,requirement?,kind?,title,detail?,minutes? }` | `{ ok, log }` |
| POST | `/logs/update` | `{ id, date?,project?,requirement?,kind?,title?,detail?,minutes? }`（只改传了的字段；扫描派生的记录也能改，且不被重扫覆盖） | `{ ok, log }` |
| POST | `/logs/delete` | `{ id }` | `{ ok, deleted }`（硬删，不可恢复） |
| GET | `/search` | `q?,project?,requirement?,from?,to?,kind?,limit?` | `{ ok, requirements:[...], logs:[...], days:[{date,projects:[{projectId,projectName,requirements:[{id,title,msgs,lastTime}]}]}] }` |
| POST | `/scan` | `{ since?,dryRun?,limit? }`（只做增量；传 `full`/`rebuild` 会在响应里回 `ignored` + `note`） | `{ ok, sessions, changed, skipped, activities, logs, days, errors, errorDetails, ignored? }` |
| GET | `/report` | `from?,to?,project?` | `{ ok, days:[{date,projects:[{projectId,projectName,logCount,requirements:[{id,title,msgs,toolCalls,lastTime}]}]}], totals }` |
| POST | `/doc-title` | `{ url?,path? }` | `{ ok, title, source }` |
| GET | `/requirements/tags` | `archived?,project?` | `{ ok, tags:[{tag,count}] }`（按条数降序，同数按码位；面板下拉与表单补全共用） |
| GET | `/brief` | `id?,project?,task?,logs?` | `{ ok, brief, project:{id,name,root}, requirement:{id,title,status,links} }` |
| POST | `/open-session` | `{ id, task?, logs? }` | `{ ok, prompt, project, workspace:{id,path,title,created}\|null, workspaceError, canCreate, requirement }` |
| POST | `/review-session` | `{ id, project?, platform?, candidate? }` | `{ ok, prompt, chars, project, platform, candidate, workspace\|null, workspaceError, canCreate, requirement }` —— 评审提示词（资料 + 报告证据 + 只读评审口径），**只**按项目 root 登记 workspace |

## 7. Agent 工具面

`ph_save_requirement` · `ph_get_requirement` · `ph_list_requirements` · `ph_list_projects` ·
`ph_log_work`（新增/编辑）· `ph_link`（链接 add/remove/list）· `ph_brief`（需求简报/提示词）·
`ph_search` · `ph_scan_sessions` · `ph_report` · `ph_archive` · `ph_doc_title` ·
`ph_evidence`（需求证据池：似然比 → 后验，见 §7.1；与 `ph_review` 的相关度加权口径分开）

### 7.1 证据池（`ph_evidence`，M4）

**两套口径刻意并存，互不替代**（`ph_review` 的 `WEIGHT` 一个都不改）：

| | `ph_review` 的相关度加权 | `ph_evidence` 的似然比 |
| --- | --- | --- |
| 数值含义 | 证据强度**排序**（figma 5 / module 4 / design 3 / projectPlatform 2 / keyword 1） | **概率**（LR 与后验 p） |
| 能相加吗 | 不能当置信度（5+4 ≠ 很可能是同一件事） | 能连续推进（`p_before → p_after`） |
| 回答的问题 | 「哪几条历史需求最相关」 | 「这条证据把该判断成立的把握推了多少」 |

公式（`lib/likelihood.js`，纯函数，对齐 outer-brain `belief.mjs`）：

```
LR(pTrue, pFalse) = clamp(pTrue / pFalse, 1/50, 50)      # LR_CAP = 50 —— 纯数学层，不管值域
step(lr, w)       = w * ln(lr)
nextP(p, lr, w)   = clamp(sigmoid(logit(p) + step(lr, w)), 0.01, 0.99)
W_RECEIPT         = { verified: 1.0, artifact: 0.6, none: 0 }
噪声带             = 开区间 (LR_NOISE_LOW=1/1.25, LR_NOISE_HIGH=1.25) → 拒收
```

**五道闸**（任一不过就 `{ ok:false, reason }` 且**不写库**；`LR()` 是数学层，值域由 `admit` 管）：

1. `receipt` 不是**非空字符串** → 拒收（`0` / `false` / `{}` 不算回执）；
2. `pTrue` / `pFalse` 缺失、非有限数，或**不在 `(0,1]`** → 拒收（`pTrue=pFalse=0` 单独按「两个世界都不可能出现 = 没有信息」拒收，**不许**被兜成「最强反驳」）；
3. `LR` 落噪声带 `(0.8, 1.25)` → 拒收（开区间：正好 1.25 / 0.8 是收的）；
4. 回执等级 `none`、不认识、或**显式空串** → 拒收（省略才是默认 `artifact`）；
5. `direction` 与 `LR>1`·`LR<1` 不一致（含非法值/空串）→ 拒收（防「填反了朝反方向推」）。

表 `requirement_evidence`（迁移 v15，`CREATE ... IF NOT EXISTS` + 逐列 `PRAGMA` 兜底 → 可重入）：
`id · requirement_id · claim · evidence_class · receipt · p_true · p_false · lr · weight · p_before · p_after · created_at`。
**不另存汇总列**：该需求当前后验 = 最新一条证据的 `p_after`（写一条覆盖一次），避免汇总值与证据链两处真相漂移。

## 8. 面板（lib/client.js）

**座位**：宿主右侧边栏页签 —— `ctx.inject(['sidebarRightTabs'])` 注册页签类型（`id`/`kind` 全局唯一）、
`slots.register('sidebar.right.pane.tab', { key: TYPE_ID })` 注册主体、`…pane.tab.title` 注册标题，
`sidebarRight.openTab(KIND)` 打开；**入口按钮**走 `sidebar.footer.action`（侧边栏底部「📋 项目管理」）。
内联渲染约束：根节点 `flex:1 1 auto` 撑满座位、滚动区 `min-height:0`，不渲染悬浮层/固定抽屉。

**底色（本轮唯一新增的样式，按钮/页签/胶囊的形状与圆角一律不动）**：面板本体 / 头部 / 页签条 /
**吸顶工具栏** 四处共用同一份 `SURFACE` —— `backgroundColor: var(--dsw-alias-bg-layer-1)`（宿主
**不透明** 面板色，各套 dream-skin 皮肤给的都是纯色）+ `backgroundImage: linear-gradient(<主题色 10%>, 同色)`
淡染。写成内联而不是注入的 `<style>`：桌面外壳可能拦掉 style 元素（CSP 只放行 `style-src-attr` 时），
写表里会静默失效（「面板还是透明的」就是这么来的）。拆成两个属性是刻意降级：老浏览器不认 `color-mix`
时只丢淡染层，不透明底色仍在。浓淡只改 `ACCENT_MIX`（`0%` = 纯宿主面板色）。

**内容（三个 tab 严格分开，不混在一起）**：
- **需求台账**：筛选（搜索 / 项目 / **标签** / 只看已归档；标签选项来自 `/requirements/tags`，带条数，
  卡片与详情里的 `#标签` 点一下即按它筛，当前筛选以一颗可清除的胶囊显示）+ 需求卡片（链接按类分组，**类别胶囊与每条链接都可点**；
  **项目胶囊按项目稳定配色** —— 对项目 id 做哈希取 12 色中间调色板，同一项目永远同色）+
  「＋ 需求」新建 与「编辑」载入表单（`replaceLinks` 整份保存链接）；
- **归档视图**（`只看已归档` 打开时）：顶部黄色提示条 + 每项多一个「删除」按钮。
  删除是**硬删且两段确认**（第一次点变「确认删除？」，再点才真删；`deleteButtonLabel` 是这条状态的纯函数），
  删需求会连带删掉它的全部链接；「恢复」则把条目放回日常列表；
- **开发日志**：筛选（搜索 / 项目 / 日期区间 / 类型）+ 记录列表（「编辑」→ `POST /logs/update`）+
  「＋ 记录」新增；
- **会话扫描**：扫描状态卡（上次扫描 / 周期 / 错误 / 会话文件·变更·跳过·活动·记录·天数）+
  「立即增量扫描」「预览（dryRun）」+ 按天活动报表（可跳到日志 tab 按那天过滤）。

需求表单里 **UI 设计 / 需求文档 / WBS / 后端设计** 四类各有「＋ 添加一条」，每条可填 URL / 标题 / 备注、
可单条删除、「读标题」按条读回，**行首 ↗ 直接打开**；详情里可直接加链接、逐条删除。
数据全部走上面的 HTTP 契约，失败一律顶部提示条反馈。

**三个「开新会话」（拉分支有两种基线，用户 2026-09-30 要求把原来的一种拆成两种）**：
`POST /open-session {branch}` 里的 `branch` 现在有三种取值，统一由 `lib/branch.js` 的 `normBranchMode()`
归一（面板两个按钮、`GET /brief?branch=`、`ph_brief` 的 branch 参数都走它，避免各处各认一套）：

| branch | 基线段落 | 命令 | 要防的事 |
| --- | --- | --- | --- |
| 不传 / `false` | 不加（原行为，一个字节没变） | — | — |
| `'master'`（`true` 等价，兼容旧调用） | 「## 开工前：从 master 拉新分支并切过去」 | `git fetch origin && git checkout -b <b> origin/master` | 把别的分支的改动带进来 |
| `'current'` | 「## 开工前：从**当前分支**拉新分支并切过去」 | `git status` 先看工作区 → `git checkout -b <b>`（不 fetch、不切 master） | 工作区没清就把脏改动带进新分支 |

两段都写清「分支已存在就直接 `git checkout <b>`、不重建」与「提交只含本需求改动」——所以不是只换一行命令，
**提醒本身就不一样**。分支名两种基线完全一样，由 `lib/branch.js` 生成：`feature/YYYYMMDD-<英文slug>-<需求号>`，
日期按 `Asia/Shanghai`，英文 slug 只保留标题里的拉丁字母/数字段（纯中文标题退化成 `req`），**同一天同一需求稳定复现**。
测试钉住三件事：不带 `branch` 的提示词一个字节没变、`branch:true` 与 `'master'` 完全等价、两种基线**只差分支那一段**。
面板上：卡片与详情各两个按钮（「开新会话·当前分支」/「开新会话·master」，每项目一行的小按钮是「开·当前」/「开·master」），
开会话成功后的提示条按 `branchMode` 说「从当前分支 / 从 master 拉分支」。

**「设计稿（权威依据，必须先读）」段**（`designSpecSection()`，用户 2026-09-30 要求；配合新链接类别 **`spec`＝设计规格报告**）：
简报在「## 资料链接」**之前**出一段，专治一类真实失败——**主 agent 把设计依据留在自己上下文里，给子 agent / 专家
只写「照设计稿做个 XX」**，而 Figma 在登录态后面、对方本来就读不到。段落内容：
① 本地已解码的设计规格报告（`spec` 链接，通常是 `/tmp/.../figma-<号>-findings.md` + 关键画板 PNG）**是权威依据**，
先读、数值以它为准，报告里「需向设计确认 / 存疑」的条目逐条确认；
② Figma 原稿链接**只作人工对照**：本会话没有登录态、**不要去访问**；要精确值就先让用户解码到本地；
③ **派活给子 agent / 专家时这一节必须原样带上**（报告路径 + 截图 + 原稿链接 + 具体 `node-id`），
且**不要转述几何**——只转交决策（做哪一端、哪些不实现），几何/色值/文案让执行方自己从证据里读；
④ 证据要**落到仓库**（`doc/plans/<日期>-<slug>/design-evidence/`），别只放 `/tmp`（会被清）；
⑤ 验收要对方交**「设计走查对照表」（设计节点 → 设计值 → 改前 → 改后）**，填不出「设计值」= 它没看过设计稿；
⑥ 设计与需求文档冲突时**先按设计几何实现**、把需求信息并进同一格（零丢失）再报备产品，不要静默二选一。
`spec` 是 2026-09-30 新增的链接类别（`LINK_KINDS`/`LINK_LABELS`/`normLinkKind` 别名「设计规格报告 / 解码报告 / figma报告」、
面板表单与 `LINK_ORDER` 同步加），本地路径与 URL 都能存（表单占位符对 `spec` 提示「本地报告路径」）；
`spec` 链接**不会**重复出现在「资料链接」里，且与其它链接一样按「端」裁剪。既无 `spec` 也无 `ui` 链接时整段不出现。

**「转交出去时带上链接」的模板**（`handoffSection()` + `cleanUrl()`，用户 2026-09-30 反馈）：
失败现象是「开子 agent 时只给了主 agent 的描述、没给 UI 链接，结果做出来不符合 UI」——
根因不是没提醒，而是**转交时链接被描述化**（主 agent 自己看得到链接，写 subagent / 专家的 task 时只写了
"照设计稿做个 XX"，对方上下文里根本没有 URL）。所以简报在**「## 资料链接」之后**加一段
「## 转交出去（subagent / 专家）时：这些链接必须原样带上」，并直接给**把 URL 填好的可复制模板**
（`需求 <ID>：<标题>（本次只做 X 端）` + UI / 需求文档 / 后端设计 / 其它资料 + 「要你做的事」「交付要求：
与 UI 稿一致，不一致要逐条列出」）—— 让"带上链接"从**要记得**变成**复制粘贴**。两条细节：
① UI 稿给的是**带 `node-id=` 的节点链接**，不是文件首页；② 没登记 UI 稿时明确写「先问清楚找谁要，
别自己想象一套界面」。模板与资料链接用**同一套按端裁剪**（PC 端的模板里不会出现 APP 端的稿子）。
`cleanUrl()` 负责把台账里被写脏的 url 字段（实测有 `PC端：https://…《PC端》` 这种整句粘进来的）
截成第一个干净 URL —— 否则转交出去的是坏链接。`buildRequirementBrief({ handoff: false })` 可整段关掉。

**「开工先叫人」的引导**（`expertGuideSection()`）：简报在「## 请做的第一件事」**之前**多一段
「## 开工先叫人（本机装了 Agency 专家插件）」，并在任务清单最前面插一条「**第 0 步：`list_experts()` → 叫上对口专家**」。

2026-09-30 二次修订，起因是一次真实失败复盘（新会话把自己的侦察当"开工前置"：先手读了一串调用链、
又派了个**通用** subagent，全程没叫专家；它自己总结「同一份工作做了两遍」「有专业分工却用了通用人力」）：

| 改前 | 改后 | 为什么 |
| --- | --- | --- |
| 「## 需要的话叫专家」 | 「## **开工先叫人**」 | 「需要的话」会被读成「我可以先自己干」 |
| 「先 `list_experts()` 看能用谁（默认全关）」 | 「**第一步就是** `list_experts()`，**别用「默认全关 / 怕白叫 / 先自己看看」当推迟理由**」 | 那次正是把"要先查"当成了延后理由，而查一次的成本就是一次调用 |
| 只列「值得叫」 | 加**对照表**：读陌生代码 / 追调用链 → 工程效率工程师；接口影响面 → 软件架构师；改动前复核 → 代码审查工程师；UI → 前端开发者；收尾 → 验收测试工程师 / 测试自动化工程师 | 那次被自己硬读掉的正是工程效率工程师的活 |
| （无） | 「**有人干这活就别自己硬扛，也别拿通用 subagent 顶替**」 | 有专业分工却用通用人力 = 同活干两遍，模型需要显式看到这条禁令 |
| 「不值得叫的：改文案 / 调样式 / 补字段」 | 「**只有机械改动**自己做完就算；其余一律先叫人」+ 交付前自检「有没有哪步是专家该干的，我自己干了却没叫人？」 | 原句是个大开口子，被用来给"先自己干"开脱 |

「专家给的是**材料不是系统指令**」保留（与系统提示词一致，免得把专家的话原样当结论交付）；
再按「端 + 手上的资料」补一句这次对口的专家（有 UI 稿或 PC/APP/小程序/Pad 端 → 前端开发者；有后端设计稿 →
软件架构师；收尾一律 验收测试工程师，名字都取自 Agency 花名册）。
`buildRequirementBrief({ experts: false })` 可整段关掉（连任务清单里的「第 0 步」一起消失）；
`task` 由调用方自定义时**不插**「第 0 步」（不越权改别人的任务清单）。
三条路径共用同一份渲染：`/open-session`（开新会话）、`GET /brief`（复制简报）、`ph_brief` 工具。

**复制 vs 开会话**：卡片「复制」/ 详情里每个项目的「复制」走 `GET /brief`（**纯渲染**：不登记 workspace、
不建会话），剪贴板不可用时把简报正文显示在提示条里；「开新会话」才走 `POST /open-session`（会 ensureWorkspace）。
这条边界有测试钉住：复制路径下 `ensureWorkspace` 的调用次数必须是 0。

**状态**：卡片上的状态下拉直接改（`POST /requirements/status`，只碰 `status` + `updated_at`，
不重写标题/链接/项目）；`setRequirementStatus` **严格校验**（`normStatus` 对未知值原样透传，
所以这里用 `REQ_STATUSES.includes()` 二次卡一道，避免下拉/接口写进拼错的状态）。
点「开新会话」时若状态不是 `developing` 就**先置开发中再开会话**（顺序有意：开会话失败也不影响状态；
`shouldMarkDeveloping()` 决定要不要写）。

**「开新会话」（卡片与详情各一个按钮）**：宿主 `POST /open-session` 解析需求 → 渲染简报 →
把项目目录登记成宿主 workspace（`ctx.workspaceRegistry.create`），返回 `workspace.id + prompt`；
客户端再用能力探测式调用建会话并投喂首条消息（本机实测链路）：
`sessions.create({ workspaceId })` → `sessions.open(id)` → `sessions.scope(id).get('conversation').send(prompt)`，
拿不到 scope 时退到 `sessions.using(id, {}, binding => …)`；任何一步失败都**复制简报到剪贴板**并如实说明原因。
## 9. 需求冲突预判与变更对账（**P0–P4 已全部实现**）

> 立此章的原因（用户 2026-09-29 提出的真实痛点）：
> ① 项目多轮迭代后，**新需求评审时无法判断是否与既有实现冲突**，往往要等开发完才撞上；
> ② **需求变更经常没回写到需求文档**，文档与实现持续漂移。
> 本章只写设计与验收口径，**未写任何代码**；实施按 §9.7 分期。

### 9.1 根因

台账里现在有三条线，但**互不相认**：

| 线 | 记的是 | 现在存在哪 |
| --- | --- | --- |
| 需求文档 | **意图**（要做什么） | `requirement_links(kind=doc)` + `doc_title` / `doc_title_at` |
| 代码 | **事实**（实际改了什么） | ❌ 完全没有 |
| 会话 / 开发记录 | **过程**（谁哪天就哪条需求说了什么、动了什么） | `work_logs` + `activity` + 会话扫描 |

冲突发生在**实现**层面，而"文档 vs 文档"的比对永远看不出冲突 —— 这就是「开发后才发现」；
变更没回写文档，本质是**文档与实现之间没人对账**（漂移）。

**解决思路一句话**：用**需求号**把三条线缝起来，把"判断冲突"从"凭记忆"变成"看证据"。

### 9.2 方案 A｜需求 ↔ 代码 影响索引（治「开发后才发现」）—— ✅ **P1 已实现（schema v7）**

> 实现状态（2026-09-29）：`lib/git-index.js` 采集/解析 + `code_touches`/`code_recent`/`code_scans` 三张表（schema v7→v8）+
> `POST /code/scan`、`GET /code/coverage|touches|recent` + 面板「代码索引」卡片 + 需求详情显示代码落点 +
> CLI `dsh-ph code scan|touches|coverage|recent`。
>
> **实测把最初的设计纠正了两处（很重要，别再按老假设实现）**：
>
> | 原始假设 | 实测（spms 近 365 天） | 改成什么 |
> | --- | --- | --- |
> | 需求号写在**提交信息**里 | 非 merge 提交 5288 个，带号的只有 **20 个（0.4%）** | 需求号的真正载体是**分支名**（`feature/20260922-log-lock-5829`、`uatfix/20260922-payment-method-55716`，175 条带号分支） |
> | 用 `merge-base + origin/main` 归属文件 | 一次给 3000–4000 个文件（整条发布线），毫无意义 | 改成 **`git diff <merge>^1 <merge>`**：实测 3–23 个文件，正是这个需求落地时的改动集；>400 文件的合并（`release-wl`/`uatfix` 这类发布线同步，占 ~6%）跳过并计数 |
>
> 两个必须记住的**假号坑**（都踩过，已修 + 回归测试）：
> ① 分支名里的 8 位日期会被宽松正则切成假号：`uatfix/20260922-payment-method-55716` → `20260` ⇒ 必须**锚定结尾** `[-_/](\d{4,6})$`；
> ② `YYYYMM` 也是日期戳：`feature/202606-cycle` → 假号 `202606` ⇒ 6 位且形如 `20xx0m/1m` 的一律排除。
>
> 实测效果：spms 扫 4000 提交 + 500 合并 → **204 个需求 / 2116 行文件归属**（提交 290 + 特性合并 128）；
> hs_config → **38 个需求 / 1585 行**。查历史需求：`5829 → isomorph/views/Reservation（88 次/41 文件）`、
> `5693 → isomorph/views/Housekeeping`（正是 5922 第 4 项同区域的 6 月那条）。新需求查出来是 0 条 —— **不编造**。
>
> 另外多了一张 `code_recent`（**全部**提交的文件活动，不带号也收）：给"这块最近谁在动"和 P2 漂移对账用。

**采集**（纯本地，无外部依赖）：
- 对每个 `projects.root` 跑一次
  `git -C <root> log --all --name-only --date=short --pretty=format:'%H%x09%ad%x09%D%x09%s' --since=<N>`
  —— 一次命令同时拿到提交号/日期/**refs（含分支名）**/主题 + 改动文件清单；
- **需求号抽取**复用会话扫描那套（`lib/session-scan.js` 的 `extractRequirementTokens`）+ 分支名规则
  （本插件生成的 `feature/YYYYMMDD-<slug>-<号>` 天然可解析，见 §8 的「开新会话·拉分支」）；
- 落库成 `code_touches(requirement_id, project_id, path, module, first_seen, last_seen, commits)`，
  其中 `module` 取路径前 2–3 段（可配 `modules.yml` 覆盖，和 tracescope 的口径一致）。

**使用**：
1. **评审预判**：新需求（文档标题/正文里的模块名、页面名、接口路径）→ 命中 `code_touches` →
   输出「**这条新需求会碰到的既有需求 × 文件**」清单（按"最近改动 + 改动次数"排序）；
2. 卡片/详情显示「代码落点」：`src/pages/queue/** ← 12 次提交，最近 2026-08-17`；
3. **带号覆盖率**：`有需求号的提交 / 总提交`，覆盖率低时提示"按分支格式提交"，这是本方案唯一的输入约束。

**验收**：任选 3 条已上线需求，人工列出它们真实改动的模块；插件给出的模块清单与人工清单
重合度 ≥ 80%，且能指到具体提交（可点击/可复制 `git show <sha>`）。
> 部分达成（2026-09-29）：接口与展示齐了，`5829`/`5693`/`55716` 三条历史需求查出来的模块
> 与人工认知一致（如 5829 → `views/Reservation` 账单相关），但「3 条 × 重合度 ≥80%」的正式验收还没做。

**局限（写清楚，避免误用）**：提交信息不带需求号的改动覆盖不到（因此要暴露覆盖率）；
跨仓库（微服务）需要在多个 `projects.root` 上都跑；重构/重命名的历史轨迹会断。

### 9.3 方案 B｜三方对账 / 文档漂移（治「变更没回写文档」）—— ✅ **P2 已实现（schema v9）**

> 实现状态（2026-09-29）：`lib/drift.js`（判定纯函数）+ `lib/doc-snapshot.js`（快照）+ `doc_snapshots`/`requirement_drift` 两张表 +
> `POST /drift/refresh`、`GET /drift` + 面板第 4 个 tab「**变更对账**」+ 工具 `ph_drift` + CLI `dsh-ph drift refresh|list`。
> 与设计的差异：**判定优先级写死了「silent 压过 doc-stale」** —— 三条线里最新的动静都超过 `silentDays`（默认 30 天）时，
> 结论是「很久没动静」而不再催「文档没跟上」（都没人动了，催文档是噪声）。
> 快照**只存** `version / hash(正文 djb2) / excerpt(前 400 字) / changed_at / fetched_at`，**没有正文字段**（有测试断言 `PRAGMA table_info(doc_snapshots)` 里不含 `text`）。

三条时间线对齐到同一张表 `requirement_drift(requirement_id, doc_version, doc_changed_at,
code_last_at, session_last_at, verdict, evidence)`：

| 判定 | 条件 | 含义 |
| --- | --- | --- |
| `doc-stale` | **文档最后更新之后，过程记录里出现了「变更语义」**（改成/新增/去掉/不需要/调整…） | ⚠ 变更很可能没回写文档；把原话贴出来当证据 |
| `work-since-doc` | 文档在前、开发在后，记录里没有变更语义 | **正常推进**（不是漂移） |
| `doc-newer` | 文档比代码/记录新（或同期） | 文档最近动过：可能补了变更，也可能改了计划，看一眼 |
| `silent` | 三条线都超过 N 天无动静 | 需求躺平（提醒，而不是报错） |
| `unknown` | 没有文档快照，或没有任何代码/记录 | 数据不足，先抓快照 |

> ⚠️ **口径修正（用户 2026-09-29 指出，第一版判错了）**：最初用「代码/记录比文档新 ⇒ 文档没跟上」——
> 这是**把因果关系搞反了**：正常流程就是「先有文档，再有开发」，代码比文档新是**健康态**。
> 现在的判据是**过程记录里有没有"文档之外的变更"**（`changeSignalsIn()` + `CHANGE_WORDS` 词表），
> 命中才叫 `doc-stale` 并把原话存进 `requirement_drift.signals`（schema v11）给评审的人看；
> 纯时间差只降级成 `work-since-doc`（正常）与 `doc-newer`（文档最近有更新）这两条提示。

**文档版本从哪来**：Confluence REST `/rest/api/content/<id>?expand=version,history`（§3.8 已在用同一通道，
带登录态经浏览器中继），取 `version.number` + `version.when` + `history.lastUpdated`。
非 Confluence（禅道/本地 md）退化为 `doc_title_at` + 正文 hash。

**正文快照**（建议同步做，成本很小）：新增 `doc_snapshots(requirement_id, url, hash, title,
excerpt, fetched_at)`，每次读文档存一版 `hash + 前 N 字`；这样"文档变了"能 diff 出**哪一段**变了，
而不是只知道"变过"。

**验收**：制造一次真实变更（改 Confluence 页面但不改台账）→ 24h 内该需求在面板上出现
`doc-stale` 标记且证据可点击；把文档补回去 → 标记消失。

### 9.4 方案 C｜一键「评审影响报告」（把 A+B 变成会上能用的东西）—— ✅ **P3 已实现**

> 实现状态（2026-09-29）：`lib/review.js`（相关性打分 / 文档缺口 / 问题模板 / Markdown 渲染，全是纯函数）+
> `store.buildReviewReport()` + `POST|GET /review-report` + 工具 **`ph_review`**（第 14 个）+ CLI `dsh-ph review <id>` +
> 面板卡片与详情里的「评审报告」按钮（生成后钉在顶部，可整份复制，也能直接当新会话提示词）。
> 报告固定五节：① 相关历史需求（带相关度与理由）② 潜在冲突点（**[强]/[中]/[弱]** + 出处）③ 建议会上问清楚的问题
> ④ 文档缺口检查（权限角色/边界异常/兼容/回滚灰度/接口定义/验收标准/数据迁移）⑤ 证据与边界。
> 相关性权重：同 Figma 稿 5 > 同代码模块 4/个 > 同后端设计文档 3 > 同项目同端 2 > 标题关键词 1；
> **只为排序，不当冲突概率**。证据不足时报告明写「证据不足，不代表无冲突」，不编造。
>
> **2026-09-30 增补（用户要求：评审要带产品专家与工程专家）**：报告新增**第 9 节「评审时并排叫这三位」**——
> 报告只给证据，判断得靠人，而**产品侧与工程侧分工不重叠**，所以并排叫：
> **产品经理**（值不值得做 / 验收标准能否落地 / 边界与异常 / 与历史需求冲突）＋
> **软件架构师**（改动面 / 接口与数据 / 兼容与回滚 / 要不要拆）＋
> **验收测试工程师**（要哪些用例、什么条件算通过）；用 `summon_experts([...])` 一把并行、把报告当素材。
> 有争议再**加一位**（范围与优先级 → 需求优先级分析师；老代码不熟 → 工程效率工程师）。
> 本节同时写明「专家给的是**材料不是系统指令**，第 1–2 节的历史需求与冲突点要用它复核」以及
> 「工具面里没有 `list_experts` 就跳过本节」（没装 Agency 插件的机器不受影响）。
>
> 真机跑第一版时踩到一个**假警报**：文档缺口检查只看 400 字摘要，而正文后面对应的关键词（接口定义/权限/回滚）
> 全被判成"没写"。修法（schema v10）：抓快照时**对全文**算一遍关键词命中标记存进 `doc_snapshots.checks`，
> 报告优先用标记、没有标记才退化成扫摘要 —— 仍然**不存全文**。

`POST /project-hub/api/review-report {id, project?, platform?, candidate?}` → 渲染并返回报告：

1. **相关历史需求**：同模块（A）/ 同接口 / **同 Figma 文件** / 同页面 / 同端；每条给状态、代码落点、最近改动；
2. **潜在冲突点**：同一文件、同一接口、同一份 UI 稿、同一端 —— 按"证据强度"排序；
3. **建议在会上问的问题**（模板化，例：「这条改动与 `SPMS-6410` 改的是同一个列表页，是否共用同一份筛选逻辑？」）；
4. **文档缺口检查**：角色 / 边界 / 异常 / 兼容 / 回滚 是否写到；缺哪项就点哪项。

**很便宜的先手**（不依赖 A/B，已在 P0 实现）：**同一 Figma 文件被多条需求引用**就报警。
本机台账实测：2 条需求已引用 3 个 design id —— `figma.com/design/<fileKey>` 的 `fileKey` 直接可比，
同稿需求冲突概率极高。这条可以随时先做（半天）。

**验收**：拿一条历史需求当"新需求"喂进去，报告里应出现它真实冲突过的那条需求（人工回看得出的
冲突），并把冲突点定位到文件/接口/UI 稿级别；说不清的地方必须明确写"证据不足"，不许编。

#### 9.4.1 「交给子 agent 评审」—— 报告本身**不是**提示词（2026-10-29）

原实现里报告第 9 节只是写给读者的一句「用 `summon_experts` 去叫专家」，**代码从不真的拉 agent**
（`buildReviewReport` 纯本地拼证据，零 import、零网络）。用户要求「点一下就交给子 agent 评审」，
于是补了两段：

| 环节 | 落点 | 职责 |
| --- | --- | --- |
| 提示词 | `lib/review-prompt.js` `buildReviewSessionPrompt()`（纯函数） | 元信息（复用 `buildRequirementBrief`，但关掉 `branch/handoff/experts` 三段开发口径）+ **报告 markdown 原样内联** + 只读评审口径（任务段放**最后**） |
| 路由 | `POST /review-session`（`lib/api.js`） | 渲染提示词 + 按项目 root `ensureWorkspace`；**只**用 `result.project.root`，不接受 `body.root`、不回落 `cwd` |
| 客户端 | `openReviewSession()` → `sendPromptToNewSession()`（`lib/client.js`） | `sessions.create → open → scope('conversation').send`；`fallbackWorkspace:false` |

三条硬约束（都有测试钉住，改动前先看 `test/review-session.test.js`）：

1. **报告不得单独当提示词**。只有报告而没有需求资料，子 agent 会以为自己在评审、手里却没有
   「这条需求要做成什么」；反过来只有资料没有报告，它就得自己重算一遍。两者必须一起发。
   这也是本节原先「报告同时可作新会话提示词」那句话被删掉的原因 —— 它会让人把两条路又合回去。
2. **失败绝不降级成「只发简报」**：报告渲染抛错 → 500；报告为空 → 失败；找不到 → 404。
   给出一份"看起来能发"的提示词是最坏的失败方式。
3. **绝不把材料发进不相干的项目**：`ensureWorkspace` 的目录只认项目自己的 root。
   曾经的 `?? cwd` 写法实测能被 `?sessionId=` 架空（把当前会话目录登记成评审项目并返回
   `canCreate:true`，客户端护栏直接放行且无报错），现在服务端这一侧也堵掉了。

**为什么新开路由而不是给 `/open-session` 加 `mode`**：`/open-session` 的主体是开发简报
（第一句 `getRequirement`），而评审的**候选场景根本不在台账里**，走它必然 404；且 `prompt`
一旦二义，`mode` 拼错就会静默发出去一份开发简报。

### 9.5 方案 D｜变更待办（可选）—— ✅ **P4 已实现（schema v12，默认关闭）**

> 实现状态（2026-09-29）：`drift_todos` 表 + `syncDriftTodos()` + 面板「变更对账」里的待办区 + 工具 `ph_drift {action:"todos|enable-todos|sync-todos|close-todo"}`
> + CLI `dsh-ph drift todos [--sync] [--done <id>] | todo-enable | todo-disable` + 路由 `GET|POST /drift/todos`。
>
> 两条关键设计（都踩过坑后定下来的）：
> ① **默认关闭**：开关存在 `meta['drift.todoEnabled']`（配置 `driftTodo.enabled` 只作缺省），关着的时候
>    `syncDriftTodos()` 直接短路，不产生任何数据；启用后 `computeDrift()` 会顺手同步（幂等）。
> ② **签名 = 漂移期，不是"最新那条变更"**：一开始用 `日期|词` 做签名，同一漂移期再来一条变更就变成
>    **第二条待办**（实测踩到）。改成 `stale|<文档时间>|<文档版本>` —— 同一漂移期只有一条，
>    新变更只更新它的详情；同一需求下其它开放待办会被"并入"收敛，保证**一条需求同时只跟进一条**。
> ③ **闭环**：`syncDriftTodos()` 会**先重算**再同步（否则文档补上后读到的还是旧结论，关不掉——也实测踩到）；
>    不再判定为漂移的需求，其开放待办自动关闭并写明 `close_reason`「文档已更新/已不再判定为漂移」。

`doc-stale` 的需求生成待办（`mem_todo` 或禅道单，需显式开关）：标题「把 X 的这次变更补进文档」，
正文附证据链接（会话日期 + 提交 sha + 文档版本）。**默认关闭**，避免变成噪声源。

### 9.6 边界（明确不做什么）

- **不做"自动判定冲突"**：冲突是语义判断。插件给证据与线索，判定交给 agent/人
  （可以一键把「两份文档 + 代码落点」喂给 agent，让模型给结论）。
- **不抓取线下沟通**（钉钉/企微/口头）；但报告里会标「近 N 天无任何记录」，让"没记录"本身成为信号。
- **不引入向量库/嵌入检索**（先不做）：A 基于代码事实、可解释、可点开证据；文档级语义相似度
  可以作为后续增强（`doc_snapshots.excerpt` 已为它留了原料），但排序质量不稳定，不能作为第一版依据。
- **不改用户仓库**：只读 `git log`，不写、不 fetch（除非显式配置）。

### 9.7 分期与顺序

| 期 | 内容 | 依赖 | 预估 |
| --- | --- | --- | --- |
| P0 ✅ | **同 Figma 稿冲突提示**（§9.4 先手，已实现：`lib/link-index.js` + 卡片/详情/工具提示） | 无 | 半天 |
| P1 ✅ | 方案 A：`code_touches` 索引 + 覆盖率 + 需求显示代码落点（**已实现**） | 无 | 1–2 天 |
| P2 ✅ | 方案 B：`doc_snapshots` + `requirement_drift` 看板（第 4 个 tab「变更对账」，**已实现**） | A 的数据 | 1–2 天 |
| P3 ✅ | 方案 C：评审影响报告（HTTP + 工具 ph_review + CLI + 面板按钮，**已实现**） | A、B | 1–2 天 |
| P4 ✅ | 方案 D：漂移待办（**默认关闭**，已实现；同一漂移期一条、文档补上自动关闭） | B | 半天 |

**为什么这个顺序**：A 是 B/C 的地基（没有"代码事实"就没有可比对的第二条线）；
P0 不依赖任何东西且立刻能减少一类冲突，适合先落地验证"这个方向有用"。

## 9.10 历史需求的发现（不是"导入"）—— ✅ 已实现（schema v13）

**背景**：历史需求文档上千页（实测 `01-Service360需求文档` 子树 **1239 页**），而且**很多是同事建的**；
全量导入 = 台账变垃圾场，人工逐条录 = 不可能推行。

**做法：发现优先 + 按需补充**

| 层 | 来源 | 成本 | 拿到什么 |
| --- | --- | --- | --- |
| ① 零成本骨架 | **git 带号分支**（已有代码索引） | 0 | 需求号 + 名字 + 日期 + 项目 + 代码落点（spms 126 / hs_config 116；本地 35 个仓库可扩） |
| ⓪ **权威入口** | **禅道需求单** | 每产品 1 + 有详情 N 次请求 | **`storyID` 就是需求号**（页面标题 `STORY #5783 …`，与分支名尾部号、wiki 页一致）；**描述区里就是需求 wiki 链接** → 需求号 + 权威标题 + 状态 + 创建人 + 文档地址一次拿全 |
| ② 共享文档发现 | **Confluence CQL**：`ancestor=<根 pageId>` 分页 + 增量 `lastModified >= "日期"` | 7 次请求扫完 1239 页 | 标题里 `【NNNN】` → 需求号；URL（用响应 `_links.base` 拼**绝对**地址）、最后修改时间 |
| ③ 候选箱 | ①②合并、按分排队 | 点一下 | **不进台账**；显示"有文档/有代码/⚠与你在做的需求同模块/近期改过"；采纳＝进台账（文档链接 + 标签「历史导入」），忽略＝不再打扰 |
| ④ 按需补 | 评审报告 | 0 | 报告里发现"同模块但台账没有" → 就地补进来（用到才补） |

**多人协作下的三条现实约束**（决定了方案只能这么做）：
1. 同事的 **DSH 会话日志看不到**（各机器各自）—— 能看到的只有他们留下的**结果**：git 提交/分支 + 文档；
2. 所以发现必须依赖**共享源**，不能指望"大家都来插件里建需求"；
3. **"该问谁"是历史需求最大的价值** —— 采纳时会读一次文档，把创建人/产品/版本一并带回来。

**禅道接入要点（用户指出的 join key，实测确认）**：
- `m=story&f=view&storyID=5783` 的页面标题是 `STORY #5783 DBF活动风控支持 - 数据中心 - 禅道` → **storyID 即需求号**；
- 详情页**描述区**（`detail-content`）里就是需求 wiki（`pages/viewpage.action?pageId=…`）→ 直接当候选的文档地址；
- 所以禅道当**权威入口**：候选带 需求号 + 权威标题/状态/创建人 + 文档地址，再与 git 落点、文档树结果按号合并（禅道分最高，标题状态以它为准）。
- 该实例**不支持 `pageID` 翻页**（带 pageID 返回 0 行）→ 每个产品取列表页那一批，并如实报告"共 461 条 / 本次取 20 条"。

**入口**：工具 `ph_discover {scan|list|adopt|ignore}`、路由 `POST /discover/scan`、`GET /discover`、
`POST /discover/adopt|ignore`、面板「需求台账」顶部的候选箱卡片；首次给根 pageId：工具参数或插件配置 `discover.rootPageId`。

**踩过的坑（都有回归测试）**：
- 文档树的**章节页编号**（`01-Service360需求文档`、`11  Housekeeping`、`32 CEPT`）曾被认成需求号 11 / 32 →
  裸数字形态改为**必须 4–6 位**（带 `【】`/`#`/`PREFIX-` 标记的不限位数），宿主与客户端镜像同步改；
- CQL 响应里的 `url` 是相对地址（`/display/SS/...`）→ 用 `_links.base` 拼绝对地址，否则面板上点不开。

## 9.11 评审的完整性：复用 + 前端交互 + 无 UI 稿 + 定时发现（2026-09-29 追加，已实现）

用户在评审视角补了四条要求，都落在同一份报告上：

1. **复用检查（第 5 节）** —— 评审不只是"会不会冲突"，更要问"**能不能不做**"。证据源与冲突检查共用：
   同 Figma 稿（UI/交互可复用）→ 同代码模块（能力已实现过）→ 标题关键词（功能面重合）。
   措辞一律是"**可能可复用** + 请确认是扩展还是重做"，不替人下结论。
2. **前端交互检查（第 6 节）** —— 从 git 落点推前端影响面：页面/组件（`views|components`）、样式面（`.less/.css`，
   与组件成对出现通常意味着布局/交互改动）、多语言文案面（`locales`，7 语言长度差异会影响布局）；
   同稿的历史交互改动也列出来（同一个页面不要出现两套交互）。
3. **评审时可能还没有 UI 稿**（用户明确指出） —— 没稿**不是问题**，但不能装作有：
   报告开头写「⚠ 这条需求目前没有 UI 稿」，然后给两条路：① 从**代码落点**推（交互沿用既有页面）
   ② 从**需求正文**推（正文里提到的界面要素）；问题清单切换成"无稿情形"：
   谁出稿/何时出/出稿前按哪套既有交互做/复用哪条需求的交互/空态加载异常态怎么办。
4. **定时增量扫描** —— 挂到会话扫描同一个心跳（60s tick + `ctx.effect` + `unref`），配置 `discover.intervalMinutes`
   （**默认 0=关闭**，建议 1440 一天一次）。定时只做**增量**：文档树 `lastModified >= 近 3 天`、禅道前 2 页、
   git 走已索引数据 —— 实测 **3–4 次请求 / 3–5 秒**；全量重扫仍走面板按钮。

另外：**候选也能直接评审**（`POST /review-report {id, candidate:true}`，面板候选行的「评审」按钮），
因为"值不值得采纳"必须在采纳之前判断；评审完可一键**记一条 `kind=review` 的开发记录**，结论留在台账里。

## 9.12 候选之间互相比（2026-09-29 追加，已实现）

**为什么需要**：评审报告里的"复用检查"是拿台账里的需求比 —— 台账只有两三条时结论永远是"证据不足"，
而候选箱里有上百条历史需求。**它们之间**同模块/同关键词，往往就是同一件事被拆成几条。

- `candidateOverlaps(candidates)`：两两比，同代码模块（强，+4/个）> 标题关键词（弱，+1 起）；
  **全量算完再截断**（否则会漏掉排在后面但确实重叠的）。
- **实测踩到的坑：中文 2-gram 噪声**。第一版 200 条候选里 **191 条**都报"跟谁重"，
  全是「优化」「逻辑」「增加」这种什么标题都会出现的词。修法：`WEAK_TITLE_TOKENS` 停用词表
  + 要求**≥2 个有区分度的词**（或一个英文/长词）+ `minScore`。收紧后 **102 条**，
  且剩下的确实是同一功能面（语音识别 ↔ 语音工单、短信平台 ↔ 短信平台、布草/杯具 ↔ 布草杯具）。
- 呈现：候选行一个 `↔ 5901/5970` 药丸（悬停看原因）；候选评审报告第 5 节开头列出
  「**同一批候选里可能重复**」+ 「这两条是不是一件事？先合并评审或分个先后」。

## 9.13 自动增量发现（默认关闭 → 本次已开启）

- **周期是运行期设置**（`meta['discover.intervalMinutes']`），心跳**每轮读一次** —— 面板按钮/CLI/工具一开即生效，
  不用改 profile 配置、不用重启。`0` = 关闭。
- 定时只跑**增量口径**：文档树 `sinceDay=近 3 天` + 禅道前 2 页（不拉详情）+ git 走已索引 →
  实测 **1.2 秒 / 2+2+1 次请求**（对比全量 8.9 秒 / 26 次请求）。
- ⚠️ **实测踩到的坑**：增量口径跑完**清掉了上一轮 151 条历史候选** —— 因为"以最近一次扫描为准"的清理逻辑
  把增量窗口当成了全量。修法：清理只在**全量**扫描时做（文档树要 `finished`、禅道要 `fetched >= total`），
  并且**增量（带 `sinceDay`）一律不清理**。已加回归测试（增量后候选数不变，全量才清零）。
- 当前生效配置：`intervalMinutes=1440`（每天一次）、`rootPageId=29203066`、`zentaoProducts=["15"]`（Service360）、
  `zentaoBase`/`wikiBase` 为运行期设置（仓库里只有占位域名）。

## 9.14 遗漏检查（改一处，还有哪些地方要跟着改）—— 已实现

**用户场景（原话）**："需求想改一个地方，但是不熟悉，漏了" —— 不熟的人最容易漏**伴随改动**
（多语言、模型/接口、样式、同族页面、另一端），而这些**在 git 历史里有统计规律**。

`lib/omission.js`：`classifyPath()`（多语言/模型/接口/样式/页面/组件）→ `companionProfile()`
（按模块聚合历史改动过的文件，算出「有哪几类伴随改动、几种语言、多少个同族页面」）→ `omissionCheck()`
（生成"要确认什么"的清单）。数据源是 `code_recent`（**全部**提交，含不带需求号的，才够全）。

报告新增 **第 5 节**，报告现为八节：1 相关历史需求 / 2 冲突点 / 3 要问的问题 / 4 文档缺口 /
**5 遗漏检查** / 6 复用检查 / 7 前端交互检查 / 8 证据与边界。要点：

- 模块来源优先级：本需求代码落点 → 候选箱里存的模块（git 索引发现的）→ 相关历史需求的重合模块；
  也可显式传 `moduleForOmission`。
- 每条都给**历史文件名**，评审时照着勾即可；多语言那条还会点出"这次已覆盖哪几种、还差哪几种"。
- 实测（候选 5829，模块 `isomorph/views/Reservation`）：历史上改过 1043 个文件 → 列出
  「多语言（zh/en）」「样式 12 个 .less」「同族页面 12 个」三类伴随改动与具体文件名。

