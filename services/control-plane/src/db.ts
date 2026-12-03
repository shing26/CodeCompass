import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root_path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS harnesses (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  bridge_adapter TEXT NOT NULL,
  config TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  type TEXT NOT NULL,
  status TEXT NOT NULL,
  input TEXT NOT NULL,
  output TEXT,
  assigned_harness_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  token_input INTEGER NOT NULL DEFAULT 0,
  token_output INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  requires_approval INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS task_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  stream TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  type TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  trigger TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_workspace ON tasks(workspace_id);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_logs_task ON task_logs(task_id);
CREATE INDEX IF NOT EXISTS idx_events_task ON task_events(task_id);

CREATE TABLE IF NOT EXISTS repos (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo_url TEXT,
  local_path TEXT NOT NULL,
  branch TEXT DEFAULT 'main',
  status TEXT NOT NULL DEFAULT 'idle',
  error TEXT,
  file_count INTEGER NOT NULL DEFAULT 0,
  symbol_count INTEGER NOT NULL DEFAULT 0,
  index_parsed INTEGER NOT NULL DEFAULT 0,
  index_total INTEGER NOT NULL DEFAULT 0,
  repo_commit TEXT,
  indexed_at TEXT,
  suggested_subdirs TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS repo_symbols (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  line_start INTEGER,
  line_end INTEGER,
  signature TEXT,
  calls TEXT,
  parent_type TEXT,
  type_name TEXT,
  interfaces TEXT,
  display_path TEXT,
  annotations TEXT,
  param_annotations TEXT,
  super_class TEXT,
  return_type TEXT,
  FOREIGN KEY (repo_id) REFERENCES repos(id)
);
CREATE INDEX IF NOT EXISTS idx_repo_symbols_repo ON repo_symbols(repo_id, kind, name);

CREATE TABLE IF NOT EXISTS repo_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id TEXT NOT NULL,
  chunk_type TEXT NOT NULL,
  content TEXT NOT NULL,
  file_path TEXT,
  line_start INTEGER,
  FOREIGN KEY (repo_id) REFERENCES repos(id)
);
CREATE INDEX IF NOT EXISTS idx_repo_chunks_repo ON repo_chunks(repo_id, chunk_type);

-- Ticket 03 (v1.1) — FTS5 mirror of repo_chunks (trigram tokenizer). Standalone
-- (not an external-content table) on purpose: no delete-before-content ordering
-- hazard, and the duplicated text is negligible at this scale (chunk counts are
-- in the hundreds). Every mutation goes through RepoQARepos.insertChunkRows /
-- deleteChunkRows (the only two writers); the rowid is repo_chunks.id, which is
-- what the MATCH join uses.
CREATE VIRTUAL TABLE IF NOT EXISTS repo_chunks_fts USING fts5(content, tokenize='trigram');

CREATE TABLE IF NOT EXISTS repo_files (
  repo_id TEXT NOT NULL,
  path TEXT NOT NULL,
  PRIMARY KEY (repo_id, path),
  FOREIGN KEY (repo_id) REFERENCES repos(id)
);
CREATE INDEX IF NOT EXISTS idx_repo_files_repo ON repo_files(repo_id);

-- v1.6 票 04 — L1 模块消解表（ADR-0022）。索引期产物：调用方文件里某个本地名
-- 由 import 声明绑到哪个文件。target_path 已把 'export * from' 展开到真正声明处。
-- 表缺失（旧索引）时降级回 v1.5 的按名绑定，不报错。
CREATE TABLE IF NOT EXISTS repo_module_imports (
  repo_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  local_name TEXT NOT NULL,
  target_path TEXT NOT NULL,
  kind TEXT NOT NULL,
  PRIMARY KEY (repo_id, file_path, local_name),
  FOREIGN KEY (repo_id) REFERENCES repos(id)
);
CREATE INDEX IF NOT EXISTS idx_repo_module_imports_repo ON repo_module_imports(repo_id);

CREATE TABLE IF NOT EXISTS repoqa_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id TEXT,
  session_id TEXT,
  event_type TEXT NOT NULL,
  intent TEXT,
  query_start_at TEXT,
  first_token_at TEXT,
  query_done_at TEXT,
  anchor_clicked INTEGER,
  tool_miss TEXT,
  feedback TEXT,
  failure_class TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_repoqa_events_repo ON repoqa_events(repo_id);
CREATE INDEX IF NOT EXISTS idx_repoqa_events_type ON repoqa_events(event_type);

-- Issue 25 / Ticket 03: server-side persistence for the workbench artifact
-- stream. One row per terminal artifact card, keyed (repo_id, commit_hash, seq)
-- so hydrate replay is deterministic and duplicate terminal events are
-- idempotent (INSERT OR REPLACE). The column is commit_hash, not commit:
-- commit is a SQLite reserved word (see the repos.repo_commit note above).
CREATE TABLE IF NOT EXISTS workbench_cards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id TEXT NOT NULL,
  commit_hash TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('evolve','incident')),
  intent TEXT,
  target TEXT,
  status TEXT NOT NULL CHECK (status IN ('done','error')),
  echo_json TEXT,
  result_json TEXT,
  mermaid TEXT,
  conflict_json TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (repo_id, commit_hash, seq) ON CONFLICT REPLACE
);
CREATE INDEX IF NOT EXISTS idx_workbench_cards_query
  ON workbench_cards(repo_id, commit_hash, seq ASC);

-- v0.26-B / ADR-0017: server-side gate execution history. One row per workbench
-- gate run (analyzeDiff + evaluateDiffPolicy executed by this server — CI
-- telemetry is explicitly NOT the subject; the source column reserves the
-- future additive CLI-report channel). status CHECK has no 'ERROR' state: a
-- failed git/engine run lands as a FAIL row carrying error/detail (ticket 14
-- contract), a policy verdict FAIL is a normal result row with error NULL.
-- Column is commit_hash, not commit (SQLite reserved word; see above note).
CREATE TABLE IF NOT EXISTS gate_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id TEXT NOT NULL,
  commit_hash TEXT NOT NULL,
  base TEXT NOT NULL,
  head TEXT NOT NULL,
  policy_options TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PASS','FAIL')),
  violations_count INTEGER NOT NULL DEFAULT 0,
  routes_count INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  detail TEXT,
  duration_ms INTEGER,
  payload_json TEXT,
  source TEXT NOT NULL DEFAULT 'workbench',
  created_at TEXT NOT NULL,
  FOREIGN KEY (repo_id) REFERENCES repos(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_gate_runs_query
  ON gate_runs(repo_id, commit_hash, id);

CREATE TABLE IF NOT EXISTS gate_run_routes (
  run_id INTEGER NOT NULL,
  route TEXT NOT NULL,
  display_path TEXT,
  risk_level TEXT CHECK (risk_level IN ('HIGH','MEDIUM','LOW')),
  PRIMARY KEY (run_id, route),
  FOREIGN KEY (run_id) REFERENCES gate_runs(id) ON DELETE CASCADE
);
`;

function backupTimestamp(): string {
  const now = new Date();
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-` +
    `${pad(now.getMilliseconds(), 3)}`
  );
}

function listDbBackups(dbPath: string): Array<{ name: string; mtimeMs: number }> {
  const backupDir = path.dirname(dbPath);
  const prefix = `${path.basename(dbPath)}.backup-`;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(backupDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.startsWith(prefix))
    .map((entry) => {
      const stat = fs.statSync(path.join(backupDir, entry.name));
      return { name: entry.name, mtimeMs: stat.mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
}

/**
 * Personal-use safety net: take a consistent SQLite backup before the app
 * opens the live database, keeping the newest `maxBackups` copies. Uses
 * better-sqlite3's online backup API so a WAL-mode database is captured
 * without copying the main file and WAL separately.
 */
export async function backupDb(
  dbPath: string,
  maxBackups = 5
): Promise<string | null> {
  if (dbPath === ':memory:' || !fs.existsSync(dbPath)) return null;

  const backupDir = path.dirname(dbPath);
  fs.mkdirSync(backupDir, { recursive: true });
  const base = `${path.basename(dbPath)}.backup-`;
  let backupPath = path.join(backupDir, `${base}${backupTimestamp()}`);
  let suffix = 1;
  while (fs.existsSync(backupPath)) {
    backupPath = path.join(backupDir, `${base}${backupTimestamp()}-${suffix}`);
    suffix += 1;
  }

  const source = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    await source.backup(backupPath);
  } finally {
    source.close();
  }

  const backups = listDbBackups(dbPath);
  for (const stale of backups.slice(maxBackups)) {
    fs.rmSync(path.join(backupDir, stale.name), { force: true });
  }
  return backupPath;
}

export function openDb(dbPath: string): Database.Database {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  const repoColumns = db
    .prepare('PRAGMA table_info(repos)')
    .all() as Array<{ name: string }>;
  if (!repoColumns.some((column) => column.name === 'error')) {
    db.exec('ALTER TABLE repos ADD COLUMN error TEXT');
  }
  if (!repoColumns.some((column) => column.name === 'index_parsed')) {
    db.exec('ALTER TABLE repos ADD COLUMN index_parsed INTEGER NOT NULL DEFAULT 0');
  }
  if (!repoColumns.some((column) => column.name === 'index_total')) {
    db.exec('ALTER TABLE repos ADD COLUMN index_total INTEGER NOT NULL DEFAULT 0');
  }
  // Issue 23 / ADR-0010: physical anchors pin the repo commit
  // (`hash` or `hash+dirty`, undefined for non-git directories).
  // Column is `repo_commit`: `commit` is a SQLite reserved word.
  if (!repoColumns.some((column) => column.name === 'repo_commit')) {
    db.exec('ALTER TABLE repos ADD COLUMN repo_commit TEXT');
  }
  // v1.2 票 03 — 超限拒绝的「建议子目录」必须落行：导入转 202 后没有同步返回
  // 值可携带它，Modal 从 catalog 轮询行数据（异步前只在 worker 返回值上，会丢）。
  if (!repoColumns.some((column) => column.name === 'suggested_subdirs')) {
    db.exec('ALTER TABLE repos ADD COLUMN suggested_subdirs TEXT');
  }
  // CC-2 — index completion time, distinct from updated_at (which also moves
  // on status/count updates). Old databases converge with a NULL value.
  if (!repoColumns.some((column) => column.name === 'indexed_at')) {
    db.exec('ALTER TABLE repos ADD COLUMN indexed_at TEXT');
  }
  // Issue 05: richer symbol metadata for deterministic call chains.
  const symbolColumns = db
    .prepare('PRAGMA table_info(repo_symbols)')
    .all() as Array<{ name: string }>;
  for (const [column, ddl] of [
    ['parent_type', 'ALTER TABLE repo_symbols ADD COLUMN parent_type TEXT'],
    ['type_name', 'ALTER TABLE repo_symbols ADD COLUMN type_name TEXT'],
    ['interfaces', 'ALTER TABLE repo_symbols ADD COLUMN interfaces TEXT'],
    ['display_path', 'ALTER TABLE repo_symbols ADD COLUMN display_path TEXT'],
    ['annotations', 'ALTER TABLE repo_symbols ADD COLUMN annotations TEXT'],
    ['param_annotations', 'ALTER TABLE repo_symbols ADD COLUMN param_annotations TEXT'],
    // Issue 24 / ADR-0014: superclass + method return type for convention scan.
    ['super_class', 'ALTER TABLE repo_symbols ADD COLUMN super_class TEXT'],
    ['return_type', 'ALTER TABLE repo_symbols ADD COLUMN return_type TEXT']
  ] as const) {
    if (!symbolColumns.some((existing) => existing.name === column)) {
      db.exec(ddl);
    }
  }
  // Ticket 03 (v1.1) — pre-v1.1.0 databases were indexed without the FTS mirror,
  // so the SCHEMA above creates an empty one. Rebuild it whenever the two counts
  // disagree: that converges an old index on open and also heals any drift a
  // crashed writer left behind. The rebuild is cheap at chunk scale (hundreds).
  const count = (table: string): number =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  if (count('repo_chunks') !== count('repo_chunks_fts')) {
    db.exec(
      `DELETE FROM repo_chunks_fts;
       INSERT INTO repo_chunks_fts(rowid, content) SELECT id, content FROM repo_chunks;`
    );
  }
  return db;
}

export function ensureDefaultWorkspace(
  db: Database.Database,
  rootPath: string
): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO workspaces (id, name, root_path, created_at, updated_at)
     VALUES ('default', 'Default Workspace', ?, ?, ?)`
  ).run(rootPath, now, now);
}
