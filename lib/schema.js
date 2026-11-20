/**
 * schema 迁移（只增不改：新版本往后追加，历史版本永不修改）。
 *
 * 三条纪律（对齐 dsh-memory-core）：
 *   1. `project_id` / `requirement_id` 一律用**空串**而不是 NULL —— SQLite 唯一索引里
 *      NULL 彼此不相等，用 NULL 会让「同一天同会话只写一条」的幂等索引失效；
 *   2. 扫描派生的记录靠**部分唯一索引**（`WHERE source='session-scan'`）幂等，
 *      手工记录不受该约束（同一天同一需求可以记多条）；
 *   3. 时间戳：`*_at` 是 epoch ms，`date` 是时区化的 `YYYY-MM-DD` 文本（可直接比较排序）。
 */

export const SCHEMA_VERSION = 15

export const MIGRATIONS = [
  {
    version: 1,
    sql: `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root TEXT,
  remote TEXT,
  aliases TEXT,
  kind TEXT DEFAULT 'work',
  created_at INTEGER,
  updated_at INTEGER,
  last_seen_at INTEGER,
  archived_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_name ON projects(name);

CREATE TABLE IF NOT EXISTS requirements (
  id TEXT PRIMARY KEY,
  no TEXT,
  title TEXT,
  project_id TEXT NOT NULL DEFAULT '',
  status TEXT DEFAULT 'developing',
  priority TEXT,
  doc_url TEXT,
  doc_title TEXT,
  doc_local TEXT,
  doc_title_at INTEGER,
  wbs_url TEXT,
  wbs_note TEXT,
  design_url TEXT,
  design_note TEXT,
  tags TEXT,
  extra TEXT,
  created_at INTEGER,
  updated_at INTEGER,
  last_worked_at TEXT,
  archived_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_req_project ON requirements(project_id);
CREATE INDEX IF NOT EXISTS idx_req_no ON requirements(no);
CREATE INDEX IF NOT EXISTS idx_req_archived ON requirements(archived_at);

CREATE TABLE IF NOT EXISTS work_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT '',
  requirement_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'dev',
  title TEXT,
  detail TEXT,
  minutes INTEGER,
  source TEXT NOT NULL DEFAULT 'manual',
  session_id TEXT,
  evidence TEXT,
  created_at INTEGER,
  archived_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_logs_date ON work_logs(date);
CREATE INDEX IF NOT EXISTS idx_logs_project ON work_logs(project_id, date);
CREATE INDEX IF NOT EXISTS idx_logs_req ON work_logs(requirement_id, date);
CREATE INDEX IF NOT EXISTS idx_logs_archived ON work_logs(archived_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_logs_scan_unique
  ON work_logs(date, project_id, requirement_id, session_id)
  WHERE source = 'session-scan';

CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT '',
  requirement_id TEXT NOT NULL DEFAULT '',
  session_id TEXT NOT NULL DEFAULT '',
  msgs INTEGER DEFAULT 0,
  tool_calls INTEGER DEFAULT 0,
  first_time INTEGER,
  last_time INTEGER,
  sample TEXT,
  session_title TEXT,
  scanned_at INTEGER,
  UNIQUE (date, project_id, requirement_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_activity_date ON activity(date);
CREATE INDEX IF NOT EXISTS idx_activity_req ON activity(requirement_id, date);

CREATE TABLE IF NOT EXISTS scanned_sessions (
  session_id TEXT PRIMARY KEY,
  path TEXT,
  cwd TEXT,
  project_id TEXT,
  first_time INTEGER,
  last_time INTEGER,
  msgs INTEGER,
  events INTEGER,
  days TEXT,
  mtime INTEGER,
  bytes INTEGER,
  scanned_at INTEGER,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_scanned_project ON scanned_sessions(project_id);
`,
  },
  {
    // v2：修 v1 提取规则的写坏数据 —— 弱模式曾取错捕获组，把字母前缀当需求号
    //（`Number("SPMS")` = NaN），于是派生出一批 `xxx-NaN` 的假需求 id。
    // 做法：删掉这些派生行 + 清空扫描水位 —— 下次**增量**扫描会自然重新派生
    //（activity 是替换语义、work_logs 有部分唯一索引，重扫不会翻倍）。
    version: 2,
    sql: `
DELETE FROM activity WHERE requirement_id LIKE '%-NaN';
DELETE FROM work_logs WHERE requirement_id LIKE '%-NaN';
DELETE FROM scanned_sessions;
`,
  },
  {
    // v3：`projects.name` 不能唯一 —— 两个不同工作目录可以同名
    //（`~/Desktop/work/spms` 与 `~/Desktop/work/spms-ui/spms` 都叫 spms），
    // v1 的唯一索引会让后者插入时直接 `UNIQUE constraint failed: projects.name`，
    // 连带整条会话扫描失败（实测 10 个会话中招）。项目身份以 **id** 为准，name 只作显示。
    version: 3,
    sql: `
DROP INDEX IF EXISTS idx_projects_name;
CREATE INDEX IF NOT EXISTS idx_projects_name_lookup ON projects(name);
`,
  },
  {
    // v4：链接从「一个需求一条 URL」升级为「一个需求 N 条链接」（UI / 需求 / WBS / 设计 都可多条）。
    //
    //   - 新表 `requirement_links` 是链接的事实源：`(requirement_id, kind, url)` 唯一，
    //     kind ∈ doc(需求文档) / wbs / design(后端设计) / ui(UI 设计) / other；
    //   - `requirements` 上的旧列（doc_url / wbs_url / design_url + 备注）**保留**，
    //     作为「该 kind 主链接」的镜像 —— 老接口、老面板、老测试继续可用；
    //   - 新增 `ui_url` / `ui_note` 列镜像 UI 主链接；
    //   - 迁移把旧列里的历史链接灌进新表，不丢数据。
    version: 4,
    run(db) {
      // ① 新列（SQLite 没有 ADD COLUMN IF NOT EXISTS → 先查 PRAGMA，保证可重放）
      const columns = new Set(db.prepare('PRAGMA table_info(requirements)').all().map((row) => row.name))
      if (!columns.has('ui_url')) db.exec('ALTER TABLE requirements ADD COLUMN ui_url TEXT')
      if (!columns.has('ui_note')) db.exec('ALTER TABLE requirements ADD COLUMN ui_note TEXT')

      // ② 链接表
      db.exec(`
CREATE TABLE IF NOT EXISTS requirement_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  requirement_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'other',
  url TEXT NOT NULL,
  title TEXT,
  note TEXT,
  sort INTEGER DEFAULT 0,
  created_at INTEGER,
  updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_links_req ON requirement_links(requirement_id, kind, sort);
CREATE UNIQUE INDEX IF NOT EXISTS idx_links_unique ON requirement_links(requirement_id, kind, url);
`)

      // ③ 把旧单值列里的历史链接灌进新表（OR IGNORE → 重放安全）
      const backfill = [
        ['doc', 'doc_url', 'doc_title', 'NULL'],
        ['wbs', 'wbs_url', 'NULL', 'wbs_note'],
        ['design', 'design_url', 'NULL', 'design_note'],
      ]
      for (const [kind, urlCol, titleExpr, noteExpr] of backfill) {
        db.exec(`
INSERT OR IGNORE INTO requirement_links (requirement_id, kind, url, title, note, sort, created_at)
  SELECT id, '${kind}', ${urlCol}, ${titleExpr}, ${noteExpr}, 0, COALESCE(created_at, 0)
  FROM requirements WHERE ${urlCol} IS NOT NULL AND ${urlCol} <> '';
`)
      }
    },
  },
  {
    // v5：读文档时顺带记下「谁创建的」「谁是产品」（用户要求：标注出谁是产品）。
    // 这两列由 `lib/doc-meta.js` 从页面/Confluence REST 里读出来 —— 角色表里的其它角色
    // （UI / 前端 / 后端 / QA…）塞进既有的 extra JSON，不再为每个角色加列。
    version: 5,
    run(db) {
      const columns = new Set(db.prepare('PRAGMA table_info(requirements)').all().map((row) => row.name))
      if (!columns.has('creator')) db.exec('ALTER TABLE requirements ADD COLUMN creator TEXT')
      if (!columns.has('product')) db.exec('ALTER TABLE requirements ADD COLUMN product TEXT')
    },
  },
  {
    // v6：一条需求可以在**多个项目**里开发，每个项目各自带「端」（PC / APP / 服务端…）。
    // `requirements.project_id` 保留为「主项目」（需求 ID 前缀、旧接口的筛选口径都靠它），
    // 多项目关系放这张表；主项目 = is_primary=1 的那条。
    version: 6,
    run(db) {
      db.exec(`
CREATE TABLE IF NOT EXISTS requirement_projects (
  requirement_id TEXT NOT NULL DEFAULT '',
  project_id TEXT NOT NULL DEFAULT '',
  platform TEXT,
  is_primary INTEGER NOT NULL DEFAULT 0,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER,
  updated_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_req_projects_unique ON requirement_projects(requirement_id, project_id);
CREATE INDEX IF NOT EXISTS idx_req_projects_req ON requirement_projects(requirement_id, sort);
`)
      // 回填：已有的单项目需求 → 一条主项目记录（OR IGNORE → 可重放）
      db.exec(`
INSERT OR IGNORE INTO requirement_projects (requirement_id, project_id, platform, is_primary, sort, created_at, updated_at)
  SELECT id, project_id, NULL, 1, 0, COALESCE(created_at, 0), COALESCE(updated_at, 0)
  FROM requirements WHERE project_id IS NOT NULL AND project_id <> '';
`)
    },
  },
  {
    // v7（P1）：需求 ↔ 代码 影响索引 —— 从 git 历史里抽「哪个需求动过哪些文件」。
    // code_touches：只收**带需求号**的提交（这是索引的输入约束，所以 code_scans 里记覆盖率）；
    // code_recent ：**全部**提交的文件活动（不带号也收），供漂移对账与"这块最近谁在动"用。
    version: 7,
    run(db) {
      db.exec(`
CREATE TABLE IF NOT EXISTS code_touches (
  requirement_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  path TEXT NOT NULL,
  module TEXT,
  commits INTEGER NOT NULL DEFAULT 0,
  first_seen TEXT,
  last_seen TEXT,
  sample TEXT,
  updated_at INTEGER,
  PRIMARY KEY (requirement_id, project_id, path)
);
CREATE INDEX IF NOT EXISTS idx_code_touches_req ON code_touches(requirement_id);
CREATE INDEX IF NOT EXISTS idx_code_touches_module ON code_touches(project_id, module);
CREATE TABLE IF NOT EXISTS code_recent (
  project_id TEXT NOT NULL,
  path TEXT NOT NULL,
  module TEXT,
  commits INTEGER NOT NULL DEFAULT 0,
  last_seen TEXT,
  sample TEXT,
  updated_at INTEGER,
  PRIMARY KEY (project_id, path)
);
CREATE INDEX IF NOT EXISTS idx_code_recent_module ON code_recent(project_id, module);
CREATE TABLE IF NOT EXISTS code_scans (
  project_id TEXT PRIMARY KEY,
  scanned_at INTEGER,
  since_days INTEGER,
  commits INTEGER,
  numbered INTEGER,
  coverage REAL,
  head TEXT,
  error TEXT
);
`)
    },
  },
  {
    // v8（P1 修正）：实测发现需求号主要写在**分支名**上（提交信息带号率仅 0.4%），
    // 所以扫描统计要能同时反映「提交信息带号」与「特性合并带号」两条信号。
    version: 8,
    run(db) {
      const columns = new Set(db.prepare('PRAGMA table_info(code_scans)').all().map((row) => row.name))
      if (!columns.has('merges')) db.exec('ALTER TABLE code_scans ADD COLUMN merges INTEGER DEFAULT 0')
      if (!columns.has('merge_numbered')) db.exec('ALTER TABLE code_scans ADD COLUMN merge_numbered INTEGER DEFAULT 0')
      if (!columns.has('signals')) db.exec('ALTER TABLE code_scans ADD COLUMN signals INTEGER DEFAULT 0')
      if (!columns.has('skipped_huge_merges')) db.exec('ALTER TABLE code_scans ADD COLUMN skipped_huge_merges INTEGER DEFAULT 0')
    },
  },
  {
    // v9（P2）：文档漂移三方对账 —— 需求文档（意图）× 代码（事实）× 会话/记录（过程）。
    // 刻意**不存文档全文**：只存「版本号 + 正文 hash + 摘要」，判断"变没变"够用，
    // 且避免在本地多留一份可能含敏感信息的副本（要全文时现场带登录态读）。
    version: 9,
    run(db) {
      db.exec(`
CREATE TABLE IF NOT EXISTS doc_snapshots (
  requirement_id TEXT PRIMARY KEY,
  url TEXT,
  title TEXT,
  version TEXT,
  hash TEXT,
  excerpt TEXT,
  changed_at TEXT,
  fetched_at INTEGER,
  error TEXT
);
CREATE TABLE IF NOT EXISTS requirement_drift (
  requirement_id TEXT PRIMARY KEY,
  verdict TEXT,
  doc_version TEXT,
  doc_changed_at TEXT,
  doc_hash TEXT,
  code_last_at TEXT,
  session_last_at TEXT,
  evidence TEXT,
  computed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_drift_verdict ON requirement_drift(verdict);
`)
      // 老库（表已建但没有 changed_at）兜一道，保证可重放
      const columns = new Set(db.prepare('PRAGMA table_info(doc_snapshots)').all().map((row) => row.name))
      if (!columns.has('changed_at')) db.exec('ALTER TABLE doc_snapshots ADD COLUMN changed_at TEXT')
    },
  },
  {
    // v10（P3 修正）：文档缺口检查原先只看 400 字摘要 → 正文后面对应的关键词会被漏判成"没写"（实测踩到）。
    // 改成抓快照时**对全文**算一遍关键词命中标记存下来（仍**不存全文**）。
    version: 10,
    run(db) {
      const columns = new Set(db.prepare('PRAGMA table_info(doc_snapshots)').all().map((row) => row.name))
      if (!columns.has('checks')) db.exec('ALTER TABLE doc_snapshots ADD COLUMN checks TEXT')
    },
  },
  {
    // v11（口径修正）：漂移不再靠"代码比文档新"判断（那是正常顺序），而是靠**变更语义证据**。
    // 把命中的记录存下来，面板/工具/报告直接把原话贴给评审的人看。
    version: 11,
    run(db) {
      const columns = new Set(db.prepare('PRAGMA table_info(requirement_drift)').all().map((row) => row.name))
      if (!columns.has('signals')) db.exec('ALTER TABLE requirement_drift ADD COLUMN signals TEXT')
      if (!columns.has('signal_count')) db.exec('ALTER TABLE requirement_drift ADD COLUMN signal_count INTEGER DEFAULT 0')
    },
  },
  {
    // v12（P4）：把「文档可能没跟上」变成可执行的待办。
    // 默认**关闭**（避免变成噪声源）：开关存在 meta 里（`drift.todoEnabled`），面板/CLI 都能翻。
    // 幂等靠 (requirement_id, signature)：同一批变更只会有一条待办；文档补上后自动关闭。
    version: 12,
    run(db) {
      db.exec(`
CREATE TABLE IF NOT EXISTS drift_todos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  requirement_id TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT,
  signal_date TEXT,
  signature TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  due_at TEXT,
  created_at INTEGER,
  updated_at INTEGER,
  closed_at INTEGER,
  close_reason TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_drift_todos_open ON drift_todos(requirement_id, signature) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS idx_drift_todos_status ON drift_todos(status, created_at);
`)
    },
  },
  {
    // v13（发现）：历史需求**候选箱**。历史文档有上千页、且很多是别人建的，
    // 全量导入会把台账变成垃圾场 —— 所以只把"发现到的"排进候选，人工（或按需）采纳后才进台账。
    version: 13,
    run(db) {
      db.exec(`
CREATE TABLE IF NOT EXISTS discover_candidates (
  no TEXT PRIMARY KEY,
  title TEXT,
  doc_url TEXT,
  doc_id TEXT,
  doc_version TEXT,
  doc_changed_at TEXT,
  doc_creator TEXT,
  project_id TEXT,
  title_from TEXT,
  modules TEXT,
  code_commits INTEGER DEFAULT 0,
  code_last_at TEXT,
  same_module_as TEXT,
  signals TEXT,
  score INTEGER DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'candidate',
  discovered_at INTEGER,
  updated_at INTEGER,
  adopted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_discover_status ON discover_candidates(status, score DESC);
CREATE TABLE IF NOT EXISTS discover_state (
  source TEXT PRIMARY KEY,
  cursor TEXT,
  scanned_at INTEGER,
  scanned INTEGER,
  found INTEGER,
  note TEXT
);
`)
    },
  },
  {
    // v14：禅道需求单作为**权威来源**并入候选箱（story 链接/需求单状态/创建人）。
    version: 14,
    run(db) {
      const columns = new Set(db.prepare('PRAGMA table_info(discover_candidates)').all().map((row) => row.name))
      for (const [name, ddl] of [
        ['story_url', 'TEXT'],
        ['story_id', 'TEXT'],
        ['opened_by', 'TEXT'],
        ['req_status', 'TEXT'],
        ['source', "TEXT DEFAULT 'unknown'"],
      ]) {
        if (!columns.has(name)) db.exec(`ALTER TABLE discover_candidates ADD COLUMN ${name} ${ddl}`)
      }
    },
  },
  {
    // v15（M4）：需求**证据池** —— 似然比口径的贝叶斯步进（lib/likelihood.js）。
    //
    // 与 v4 的 requirement_links / 与 review.js 的 WEIGHT 相关度**互不替代**：
    // 每条证据记下「p(证据|真)、p(证据|假) → LR → 权重 → p_before → p_after」，
    // 于是「这条需求/这个判断现在有多少把握」是可回放的一串步进而非一个拍脑袋的分数。
    //
    // 后验不另存一列：**该需求当前后验 = 最新一条证据的 p_after**（写一条就覆盖一次，
    // 链式推进），避免"汇总值"与"证据链"两处真相漂移。
    //
    // 迁移可重入：CREATE ... IF NOT EXISTS + 逐列 PRAGMA 兜底（SQLite 没有
    // `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`），所以「表建了一半」的库也能救回来。
    version: 15,
    run(db) {
      db.exec(`
CREATE TABLE IF NOT EXISTS requirement_evidence (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  requirement_id TEXT NOT NULL DEFAULT '',
  claim TEXT NOT NULL DEFAULT '',
  evidence_class TEXT,
  receipt TEXT,
  p_true REAL,
  p_false REAL,
  lr REAL,
  weight REAL,
  p_before REAL,
  p_after REAL,
  created_at INTEGER
);
`)
      const columns = new Set(db.prepare('PRAGMA table_info(requirement_evidence)').all().map((row) => row.name))
      for (const [name, ddl] of [
        ['requirement_id', "TEXT NOT NULL DEFAULT ''"],
        ['claim', "TEXT NOT NULL DEFAULT ''"],
        ['evidence_class', 'TEXT'],
        ['receipt', 'TEXT'],
        ['p_true', 'REAL'],
        ['p_false', 'REAL'],
        ['lr', 'REAL'],
        ['weight', 'REAL'],
        ['p_before', 'REAL'],
        ['p_after', 'REAL'],
        ['created_at', 'INTEGER'],
      ]) {
        if (!columns.has(name)) db.exec(`ALTER TABLE requirement_evidence ADD COLUMN ${name} ${ddl}`)
      }
      db.exec(`
CREATE INDEX IF NOT EXISTS idx_evidence_req ON requirement_evidence(requirement_id, id);
`)
    },
  },
]
