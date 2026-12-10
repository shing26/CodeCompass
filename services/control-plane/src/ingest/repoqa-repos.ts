import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { Repos } from '../repos';

export interface Repo {
  id: string;
  name: string;
  repoUrl?: string;
  localPath: string;
  branch: string;
  /**
   * R3-Bug-02 — branch callers can diff against out of the box, resolved
   * from the working tree (HEAD / origin/HEAD) when repos are served over
   * HTTP. `branch` keeps its persisted catalog value, which is often stale
   * ('main' on locally imported repos whose HEAD is actually 'master').
   */
  defaultBranch?: string;
  status: 'idle' | 'indexing' | 'ready' | 'error';
  error?: string;
  fileCount: number;
  symbolCount: number;
  /** Live AST parsing progress while status is `indexing`. */
  indexParsed?: number;
  indexTotal?: number;
  /** v0.5.1 (D1): candidate import roots when the repo trips a size limit. */
  suggestedSubdirs?: string[];
  /**
   * Issue 23 / ADR-0010 — physical commit of the indexed working tree:
   * `hash`, `hash+dirty` when uncommitted changes exist, `unversioned`
   * outside a git work tree. Anchors inherit it for time-space replay.
   */
  commit?: string;
  /** CC-2 — ISO-8601 UTC completion time of the last full index (NULL on legacy rows). */
  indexedAt?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Issue 25 / Ticket 03 — one persisted workbench artifact card as replayed to
 * the frontend. `echo`/`result`/`conflict` are the parsed JSON columns
 * (undefined when absent); `stack` for incident cards rides `echo` as a string.
 */
export interface WorkbenchCardRow {
  id: string;
  seq: number;
  kind: 'evolve' | 'incident';
  intent: string | null;
  target?: string;
  status: 'done' | 'error';
  echo?: unknown;
  result?: unknown;
  mermaid: string | null;
  conflict?: unknown;
  error: string | null;
  createdAt: string;
}

/**
 * v0.26-B / ADR-0017 — one persisted server-side gate run. Types are
 * structural (not imported from repoqa-diff) to keep the store free of an
 * import cycle: repoqa-diff consumes repoqa-parse types, this module must not
 * consume repoqa-diff.
 */
export interface GateRunPolicyOptions {
  maxAffectedRoutes?: number;
  failOnBreak?: boolean;
  failOnAuthImpact?: boolean;
}

export interface GateRunRouteRow {
  route: string;
  displayPath: string | null;
  riskLevel: string | null;
}

export interface GateRunRow {
  id: string;
  commit: string;
  base: string;
  head: string;
  /** The options snapshot stored with the run — verdicts never re-read live config. */
  options: GateRunPolicyOptions;
  status: 'PASS' | 'FAIL';
  violationsCount: number;
  routesCount: number;
  error: string | null;
  detail: string | null;
  durationMs: number | null;
  source: string;
  createdAt: string;
  payload?: unknown;
}
/**
 * Issue 23 / ADR-0010 — resolve the physical commit of a repo working tree.
 * `hash` when clean, `hash+dirty` when uncommitted changes exist,
 * `unversioned` outside a git work tree or when git is unavailable.
 * Synchronous by design: callers persist it in create/upsert/update flows.
 */
export function readRepoHeadSync(localPath: string): string | null {
  try {
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: localPath, encoding: 'utf8' });
    const hash = head.stdout?.trim() ?? '';
    if (head.status !== 0 || !/^[0-9a-f]{7,40}$/i.test(hash)) return null;
    const status = spawnSync('git', ['status', '--porcelain'], { cwd: localPath, encoding: 'utf8' });
    if (status.status !== 0) return hash;
    return status.stdout?.trim() ? `${hash}+dirty` : hash;
  } catch {
    return null;
  }
}

/**
 * Issue 23 / ADR-0010 — same read as `readRepoHeadSync`, but folds "not a git
 * work tree / git unavailable" into the persisted `unversioned` sentinel.
 * CC-2 needs the distinction: a NULL head means the read itself failed
 * (`head_unavailable`), while `unversioned` is a real indexed value.
 */
export function resolveRepoCommitSync(localPath: string): string {
  return readRepoHeadSync(localPath) ?? 'unversioned';
}

/**
 * R3-Bug-02 — resolve the branch a caller can diff against out of the box:
 * HEAD's short name, falling back to the target of `origin/HEAD` when HEAD
 * is detached, and to `fallback` (the persisted branch, else 'main') when
 * git is unavailable or the path is not a work tree. Synchronous by design:
 * it runs per-request in the repos GET handlers, like resolveRepoCommitSync.
 */
export function resolveDefaultBranchSync(localPath: string, fallback = 'main'): string {
  try {
    const head = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: localPath,
      encoding: 'utf8'
    });
    const name = head.stdout?.trim() ?? '';
    if (head.status === 0 && name && name !== 'HEAD') return name;
    const originHead = spawnSync(
      'git',
      ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'],
      { cwd: localPath, encoding: 'utf8' }
    );
    const originName = originHead.stdout?.trim() ?? '';
    if (originHead.status === 0 && originName) {
      const last = originName.split('/').pop() ?? '';
      if (last) return last;
    }
  } catch {
    // fall through to the fallback below
  }
  return fallback;
}

/**
 * Display-name fallback for a local path — the last path segment. Shared by
 * the worker's indexRepo and the MCP index handler so both derive the same
 * name when no explicit one is supplied (Bug-10 convention).
 */
export function deriveLocalRepoName(localPath: string): string {
  return localPath.split(/[\\/]/).filter(Boolean).pop() ?? 'local';
}

export interface RepoSymbolCall {
  /** Calling file (the file where the invocation appears). */
  file: string;
  /** Called method name. */
  method: string;
  /** Call-site line number inside `file`. */
  line?: number;
  /** Receiver variable name (`orderService`, `this`, ...). */
  receiver?: string;
  /** Statically resolved receiver type name, e.g. `OrderService`. */
  receiverType?: string;
  /** True when the receiver could not be typed statically (chains, external calls). */
  dynamic?: boolean;
  /** Issue 25: browser-side HTTP call (`fetch`, `axios`) for cross-language route bridging. */
  http?: { method: string; url: string };
  /** v0.7 — invoked as `go fn(...)` (Goroutine concurrent branch). */
  async?: boolean;
  /** Issue 02 (dogfooding) — Go import-qualified call (`app.Start(...)`): the
   * qualifier's local name from the file's import block. Resolution matches the
   * unique package function with that name whose directory bears the package
   * name; ambiguous matches stay unresolved (never guessed). */
  pkg?: string;
  /** Issue 22 — a VALUE reference, not a call: the identifier is passed as an
   * argument or attached as a JSX attribute value (`addEventListener('keydown',
   * onKeyDown)`, `onPick={handlePick}`), so the framework — not this call site —
   * will invoke it. Counted towards in-degree (the referenced symbol is alive),
   * but skipped by call-chain traces: a trace is a sequence of calls, and "was
   * passed as a value" is not a call. */
  reference?: true;
}

export interface RepoSymbol {
  id?: number;
  repoId: string;
  kind:
    | 'class'
    | 'interface'
    | 'method'
    | 'route'
    | 'service'
    | 'repository'
    | 'advice'
    | 'config'
    | 'field'
    | 'mapper'
    | 'sql'
    | 'dependency'
    /**
     * Issue 17 — a per-file MODULE node, emitted only when a file has edges that
     * belong to no function (`main.tsx`'s `render(<App />)`). It carries those
     * edges so their targets have a caller. It IS a graph node
     * (`PRODUCTION_KINDS` lists the kind — an edge only counts towards in-degree
     * when its source is one, and without that the mounted root component kept
     * reading as an orphan), but it is not callable (`CALLABLE_KINDS` is
     * `method`-only, so it lands in the existing type-declaration exclusion), not
     * a type (`TYPE_KINDS` omits it), and not a symbol-tree entry.
     */
    | 'module';
  name: string;
  filePath: string;
  lineStart?: number;
  lineEnd?: number;
  signature?: string;
  /** Enclosing class/interface name for methods and fields (Issue 05 cross-file resolution). */
  parentType?: string;
  /** For field symbols: declared type name. */
  type?: string;
  /** For class symbols: implemented interface names. */
  interfaces?: string[];
  /**
   * v0.7 — physical module scope (Maven module / monorepo workspace dir),
   * derived at graph-build time; empty for single-module repos.
   */
  moduleName?: string;
  /** v0.7 — `<module>::[Parent.]Name`, shown when same-name symbols collide. */
  qualifiedName?: string;
  /** Bug-09: URL path rendered for routing symbols (e.g. `/api/owners`). */
  displayPath?: string;
  /**
   * Issue 21: raw annotation texts of the declaration itself (class-level
   * `@Primary` / `@Service("name")`, field `@Autowired` / `@Qualifier("x")` /
   * `@Resource(name=...)`, method-level annotations). Never descends into
   * method bodies. Used for Spring bean disambiguation during call-chain
   * resolution.
   */
  annotations?: string[];
  /** Issue 21: method parameter name → annotation texts (constructor/setter injection points). */
  paramAnnotations?: Record<string, string[]>;
  /**
   * Issue 24 / ADR-0014: simple name of the direct superclass for Java class
   * declarations (`extends BaseService` → `BaseService`), undefined when the
   * declaration has no extends clause. Feeds the base-class convention axis.
   */
  superClass?: string;
  /**
   * Issue 24 / ADR-0014: simple return type of a Java method declaration
   * (`ApiResult<OrderDto> getOrder(...)` → `ApiResult`, `void` stays `void`).
   * Feeds the return-wrapping convention axis.
   */
  returnType?: string;
  calls?: RepoSymbolCall[];
}

export interface RepoChunk {
  id?: number;
  repoId: string;
  chunkType: 'comment' | 'readme' | 'docstring';
  content: string;
  filePath?: string;
  lineStart?: number;
}

/** Structured record stored on the local evidence plane (`repoqa_events`). */
export interface RepoQAEvent {
  id: number;
  repoId?: string;
  sessionId?: string;
  eventType: string;
  intent?: string;
  queryStartAt?: string;
  firstTokenAt?: string;
  queryDoneAt?: string;
  anchorClicked: boolean;
  toolMiss?: string;
  feedback?: string;
  failureClass?: string;
  createdAt: string;
}

/** Read-only filters for `listEvents`. */
export interface EventFilters {
  repoId?: string;
  /** Exact type or comma-separated list of types, e.g. `query.start,query.done`. */
  eventType?: string;
  intent?: string;
  limit?: number;
  offset?: number;
}

function mapEvent(row: any): RepoQAEvent {
  return {
    id: row.id,
    repoId: row.repo_id ?? undefined,
    sessionId: row.session_id ?? undefined,
    eventType: row.event_type,
    intent: row.intent ?? undefined,
    queryStartAt: row.query_start_at ?? undefined,
    firstTokenAt: row.first_token_at ?? undefined,
    queryDoneAt: row.query_done_at ?? undefined,
    anchorClicked: Boolean(row.anchor_clicked),
    toolMiss: row.tool_miss ?? undefined,
    feedback: row.feedback ?? undefined,
    failureClass: row.failure_class ?? undefined,
    createdAt: row.created_at
  };
}

function sanitizePaging(
  value: number | undefined,
  fallback: number,
  max: number
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return Math.min(value, max);
}

/**
 * Issue 01 (v1.1) — escape SQLite LIKE metacharacters so user input matches
 * literally. Backslash must be escaped first: the insertions for `%`/`_` use
 * backslashes themselves, and escaping after them would double those. Pair
 * with `ESCAPE '\'` on the statement, and keep the caller's own wrapping
 * wildcards outside this function.
 */
export function escapeLikePattern(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/[%_]/g, '\\$&');
}

/**
 * Ticket 03 (v1.1) — wrap a query as an FTS5 phrase for the trigram mirror.
 * The phrase is what keeps LIKE semantics: each trigram token must appear
 * adjacent, so a bare MATCH (implicit AND of trigrams) can never match
 * non-contiguous text. `"` is escaped by doubling, per FTS5 query syntax;
 * everything else inside the quotes (% _ * NEAR AND OR ...) is literal.
 */
export function ftsPhrase(query: string): string {
  return `"${query.replace(/"/g, '""')}"`;
}

/**
 * Ticket 03 (v1.1) — the two searchChunks data paths. Both share the
 * `file_path, line_start, id` sort key: the pre-v1.1 query had no ORDER BY, so
 * result order was undefined and "both paths agree" was undecidable. Exported
 * for test-only EXPLAIN QUERY PLAN assertions (验收②).
 */
export const SEARCH_CHUNKS_LIKE_SQL = `SELECT * FROM repo_chunks
WHERE repo_id = ? AND content LIKE ? ESCAPE '\\'
ORDER BY file_path, line_start, id
LIMIT ?`;
export const SEARCH_CHUNKS_FTS_SQL = `SELECT rc.* FROM repo_chunks_fts
JOIN repo_chunks rc ON rc.id = repo_chunks_fts.rowid
WHERE repo_chunks_fts MATCH ? AND rc.repo_id = ?
ORDER BY rc.file_path, rc.line_start, rc.id
LIMIT ?`;

/** Map a repo_symbols row (incl. Issue 21 annotation columns) to a RepoSymbol. */
function mapSymbolRow(row: any): RepoSymbol {
  return {
    id: row.id,
    repoId: row.repo_id,
    kind: row.kind,
    name: row.name,
    filePath: row.file_path,
    lineStart: row.line_start ?? undefined,
    lineEnd: row.line_end ?? undefined,
    signature: row.signature ?? undefined,
    parentType: row.parent_type ?? undefined,
    type: row.type_name ?? undefined,
    interfaces: row.interfaces ? JSON.parse(row.interfaces) : undefined,
    displayPath: row.display_path ?? undefined,
    annotations: row.annotations ? JSON.parse(row.annotations) : undefined,
    paramAnnotations: row.param_annotations ? JSON.parse(row.param_annotations) : undefined,
    superClass: row.super_class ?? undefined,
    returnType: row.return_type ?? undefined,
    calls: row.calls ? JSON.parse(row.calls) : undefined
  };
}

function mapRepo(row: {
  id: string;
  name: string;
  repo_url: string | null;
  local_path: string;
  branch: string;
  status: string;
  error: string | null;
  file_count: number;
  symbol_count: number;
  index_parsed: number;
  index_total: number;
  repo_commit: string | null;
  indexed_at?: string | null;
  suggested_subdirs?: string | null;
  created_at: string;
  updated_at: string;
}): Repo {
  const indexing = row.status === 'indexing' && row.index_total > 0;
  let suggestedSubdirs: string[] | undefined;
  if (row.suggested_subdirs) {
    try {
      const parsed = JSON.parse(row.suggested_subdirs) as unknown;
      if (Array.isArray(parsed) && parsed.every((d) => typeof d === 'string')) {
        suggestedSubdirs = parsed;
      }
    } catch {
      // 防御：坏 JSON 视作无建议，不拖垮整行映射。
    }
  }
  return {
    id: row.id,
    name: row.name,
    repoUrl: row.repo_url ?? undefined,
    localPath: row.local_path,
    branch: row.branch,
    status: row.status as Repo['status'],
    error: row.error ?? undefined,
    fileCount: row.file_count,
    symbolCount: row.symbol_count,
    ...(indexing
      ? { indexParsed: row.index_parsed, indexTotal: row.index_total }
      : {}),
    commit: row.repo_commit ?? undefined,
    indexedAt: row.indexed_at ?? undefined,
    ...(suggestedSubdirs ? { suggestedSubdirs } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export class RepoQARepos {
  constructor(private db: Database.Database) {}

  /**
   * v1.2 收口（Round4 R4-1）— 仓库路径归一化：`\` vs `/`、大小写（win32）、
   * 尾部斜杠的不同写法是同一个目录，却曾让 upsert 判定「新仓」——重复导入
   * 产生两个并行实体、旧名被静默改写、下拉同名重复（Round4 实测三症状同根）。
   * 规则：resolve 后统一正斜杠；win32 下再折叠大小写（NTFS 大小写不敏感）。
   */
  static normalizeLocalPath(localPath: string): string {
    const resolved = path.resolve(localPath).split(path.sep).join('/');
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  listRepos(): Repo[] {
    const rows = this.db.prepare('SELECT * FROM repos ORDER BY updated_at DESC').all() as any[];
    return rows.map(mapRepo);
  }

  getRepo(id: string): Repo | undefined {
    const row = this.db.prepare('SELECT * FROM repos WHERE id = ?').get(id) as any;
    return row ? mapRepo(row) : undefined;
  }

  createRepo(input: {
    id: string;
    name: string;
    repoUrl?: string;
    localPath: string;
    branch?: string;
  }): Repo {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO repos (id, name, repo_url, local_path, branch, repo_commit, status, file_count, symbol_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'idle', 0, 0, ?, ?)`
      )
      .run(
        input.id,
        input.name,
        input.repoUrl ?? null,
        input.localPath,
        input.branch ?? 'main',
        resolveRepoCommitSync(input.localPath),
        now,
        now
      );
    return this.getRepo(input.id)!;
  }

  findByLocalPath(localPath: string): Repo | undefined {
    // v1.2 收口（R4-1）— 快路径：精确匹配（历史行大多已是归一化串）；
    // miss 后走归一化兜底扫描：命中存量脏写法（`\`/大小写/尾斜杠）的行，
    // 重复导入因此复用既有行而不是新建第二个实体。目录量级 ≤ 双位数，扫描可忽略。
    const row = this.db
      .prepare('SELECT * FROM repos WHERE local_path = ? LIMIT 1')
      .get(localPath) as any;
    if (row) return mapRepo(row);
    const wanted = RepoQARepos.normalizeLocalPath(localPath);
    return this.listRepos().find(
      (r) => r.localPath && RepoQARepos.normalizeLocalPath(r.localPath) === wanted
    );
  }

  upsertByLocalPath(input: {
    name: string;
    localPath: string;
    branch?: string;
    /** Issue 19: remote URL for cloned repos; local imports omit it. */
    repoUrl?: string;
  }): { repo: Repo; created: boolean } {
    const existing = this.findByLocalPath(input.localPath);
    if (existing) {
      const now = new Date().toISOString();
      // Bug-10: re-importing the same path refreshes the display name too
      // (the worker computes the final name before calling this method).
      // Issue 19: COALESCE keeps the recorded remote URL when a later
      // re-import (e.g. the worker's own upsert) does not carry one.
      this.db
        .prepare(
          `UPDATE repos SET name = ?, branch = ?, local_path = ?, repo_url = COALESCE(?, repo_url), repo_commit = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          input.name,
          input.branch ?? existing.branch,
          input.localPath,
          input.repoUrl ?? null,
          resolveRepoCommitSync(input.localPath),
          now,
          existing.id
        );
      return { repo: this.getRepo(existing.id)!, created: false };
    }
    const id = `repo-${randomUUID()}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO repos (id, name, repo_url, local_path, branch, repo_commit, status, file_count, symbol_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'idle', 0, 0, ?, ?)`
      )
      .run(
        id,
        input.name,
        input.repoUrl ?? null,
        input.localPath,
        input.branch ?? 'main',
        resolveRepoCommitSync(input.localPath),
        now,
        now
      );
    return { repo: this.getRepo(id)!, created: true };
  }

  updateRepoStatus(
    id: string,
    status: Repo['status'],
    fileCount?: number,
    symbolCount?: number,
    error?: string,
    progress?: { parsed: number; total: number }
  ): void {
    const now = new Date().toISOString();
    const cur = this.getRepo(id);
    if (!cur) return;
    this.db
      .prepare(
        `UPDATE repos SET status = ?, error = ?, file_count = COALESCE(?, file_count),
          symbol_count = COALESCE(?, symbol_count),
          index_parsed = COALESCE(?, index_parsed),
          index_total = COALESCE(?, index_total),
          indexed_at = COALESCE(?, indexed_at),
          updated_at = ?
         WHERE id = ?`
      )
      .run(
        status,
        status === 'error' ? (error ?? null) : null,
        fileCount ?? cur.fileCount,
        symbolCount ?? cur.symbolCount,
        progress?.parsed ?? null,
        progress?.total ?? null,
        status === 'ready' ? now : null,
        now,
        id
      );
  }

  /**
   * Issue 23 / ADR-0010 — re-resolve and persist the physical commit
   * (`hash` / `hash+dirty` / `unversioned`). Called when indexing starts so
   * anchors minted afterwards reference the state the index actually saw.
   */
  refreshRepoCommit(id: string): void {
    const repo = this.getRepo(id);
    if (!repo) return;
    this.db
      .prepare(`UPDATE repos SET repo_commit = ? WHERE id = ?`)
      .run(resolveRepoCommitSync(repo.localPath), id);
  }

  /** Issue 30: update live file/symbol counters without touching status. */
  updateRepoCounts(repoId: string, fileCount: number, symbolCount: number): void {
    this.db
      .prepare(
        `UPDATE repos SET file_count = ?, symbol_count = ?, updated_at = ? WHERE id = ?`
      )
      .run(fileCount, symbolCount, new Date().toISOString(), repoId);
  }

  /**
   * v1.2 票 03 — 超限拒绝的「建议子目录」落行：导入转 202 之后没有同步返回值
   * 可携带它，Modal 必须能从 catalog 行数据读到重试建议。空数组清空该列。
   */
  setSuggestedSubdirs(repoId: string, dirs: string[]): void {
    this.db
      .prepare(`UPDATE repos SET suggested_subdirs = ?, updated_at = ? WHERE id = ?`)
      .run(dirs.length > 0 ? JSON.stringify(dirs) : null, new Date().toISOString(), repoId);
  }

  /** B9-E — chat tables exist only after ChatStore.init; guard repo teardown
   * for databases/contexts that never opened the chat surface. */
  private hasChatTables(): boolean {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('chat_sessions', 'chat_messages')"
      )
      .get() as { n: number };
    return row.n === 2;
  }

  clearRepoData(repoId: string): void {
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM repo_symbols WHERE repo_id = ?').run(repoId);
      this.deleteChunkRows(repoId);
      this.db.prepare('DELETE FROM repo_files WHERE repo_id = ?').run(repoId);
      this.db.prepare('DELETE FROM repo_module_imports WHERE repo_id = ?').run(repoId);
    });
    tx();
  }

  deleteRepo(repoId: string): void {
    const tx = this.db.transaction(() => {
      // B9-E — conversations belong to the repo they were opened on: purge
      // their messages first, then the sessions, INSIDE the same transaction
      // as the index teardown (no dangling sessions, no orphaned messages).
      // The chat tables are created by ChatStore.init (not the base schema),
      // so callers on a database that never opened chat skip the guard.
      if (this.hasChatTables()) {
        this.db
          .prepare(
            'DELETE FROM chat_messages WHERE session_id IN (SELECT id FROM chat_sessions WHERE repo_id = ?)'
          )
          .run(repoId);
        this.db.prepare('DELETE FROM chat_sessions WHERE repo_id = ?').run(repoId);
      }
      this.db.prepare('DELETE FROM repoqa_events WHERE repo_id = ?').run(repoId);
      // Issue 25 / Ticket 03: artifact cards die with the repo (HTTP DELETE and
      // MCP codecompass_remove_repo both funnel through this transaction).
      this.db.prepare('DELETE FROM workbench_cards WHERE repo_id = ?').run(repoId);
      this.db.prepare('DELETE FROM repo_symbols WHERE repo_id = ?').run(repoId);
      this.deleteChunkRows(repoId);
      this.db.prepare('DELETE FROM repo_files WHERE repo_id = ?').run(repoId);
      this.db.prepare('DELETE FROM repo_module_imports WHERE repo_id = ?').run(repoId);
      this.db.prepare('DELETE FROM repos WHERE id = ?').run(repoId);
    });
    tx();
  }

  saveFiles(repoId: string, root: string, files: string[]): void {
    if (files.length === 0) return;
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO repo_files (repo_id, path) VALUES (?, ?)'
    );
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM repo_files WHERE repo_id = ?').run(repoId);
      for (const file of files) {
        insert.run(repoId, path.relative(root, file).split(path.sep).join('/'));
      }
    });
    tx();
  }

  addRepoFile(repoId: string, filePath: string): void {
    this.db
      .prepare('INSERT OR IGNORE INTO repo_files (repo_id, path) VALUES (?, ?)')
      .run(repoId, filePath);
  }

  removeRepoFile(repoId: string, filePath: string): void {
    this.db
      .prepare('DELETE FROM repo_files WHERE repo_id = ? AND path = ?')
      .run(repoId, filePath);
  }

  countFiles(repoId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS count FROM repo_files WHERE repo_id = ?')
      .get(repoId) as { count: number };
    return row.count;
  }

  /** v1.6 票 04 — 全部仓库文件（仓根相对 posix）——增量重解析要拿全量上下文重建消解表。 */
  listRepoFiles(repoId: string): string[] {
    const rows = this.db
      .prepare('SELECT path FROM repo_files WHERE repo_id = ? ORDER BY path')
      .all(repoId) as Array<{ path: string }>;
    return rows.map((row) => row.path);
  }

  /** v1.6 票 04 — 整仓替换模块消解表（索引收尾时一次性写）。 */
  replaceModuleImports(
    repoId: string,
    rows: Array<{ filePath: string; localName: string; targetPath: string; kind: string }>
  ): void {
    const insert = this.db.prepare(
      `INSERT OR REPLACE INTO repo_module_imports (repo_id, file_path, local_name, target_path, kind)
       VALUES (?, ?, ?, ?, ?)`
    );
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM repo_module_imports WHERE repo_id = ?').run(repoId);
      for (const row of rows) {
        insert.run(repoId, row.filePath, row.localName, row.targetPath, row.kind);
      }
    });
    tx();
  }

  /** v1.6 票 04 — 热重载：只替换一个文件的绑定。 */
  replaceFileModuleImports(
    repoId: string,
    filePath: string,
    rows: Array<{ localName: string; targetPath: string; kind: string }>
  ): void {
    const insert = this.db.prepare(
      `INSERT OR REPLACE INTO repo_module_imports (repo_id, file_path, local_name, target_path, kind)
       VALUES (?, ?, ?, ?, ?)`
    );
    const tx = this.db.transaction(() => {
      this.db
        .prepare('DELETE FROM repo_module_imports WHERE repo_id = ? AND file_path = ?')
        .run(repoId, filePath);
      for (const row of rows) {
        insert.run(repoId, filePath, row.localName, row.targetPath, row.kind);
      }
    });
    tx();
  }

  deleteModuleImportsForFile(repoId: string, filePath: string): void {
    this.db
      .prepare('DELETE FROM repo_module_imports WHERE repo_id = ? AND file_path = ?')
      .run(repoId, filePath);
  }

  /**
   * v1.6 票 05 的查询面：callerFile → localName → 绑定。
   * 表为空（v1.5 旧索引）时返回空 Map——调用方据此降级，不得假装已消解。
   */
  getModuleImports(repoId: string): Map<string, Map<string, { target: string; kind: string }>> {
    const rows = this.db
      .prepare(
        'SELECT file_path, local_name, target_path, kind FROM repo_module_imports WHERE repo_id = ?'
      )
      .all(repoId) as Array<{
      file_path: string;
      local_name: string;
      target_path: string;
      kind: string;
    }>;
    const table = new Map<string, Map<string, { target: string; kind: string }>>();
    for (const row of rows) {
      let byName = table.get(row.file_path);
      if (!byName) {
        byName = new Map();
        table.set(row.file_path, byName);
      }
      byName.set(row.local_name, { target: row.target_path, kind: row.kind });
    }
    return table;
  }

  countSymbols(repoId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS count FROM repo_symbols WHERE repo_id = ?')
      .get(repoId) as { count: number };
    return row.count;
  }

  isFileIndexed(repoId: string, filePath: string): boolean {
    const row = this.db
      .prepare('SELECT 1 FROM repo_files WHERE repo_id = ? AND path = ?')
      .get(repoId, filePath) as { '1': number } | undefined;
    return Boolean(row);
  }

  resetInterrupted(): void {
    this.db
      .prepare(`UPDATE repos SET status = 'idle', updated_at = ? WHERE status = 'indexing'`)
      .run(new Date().toISOString());
  }

  recordEvent(input: {
    // Optional since Issue 09: eval harness events (`eval.run`, `eval.bucket`)
    // are written without a real repo (column is nullable, mapEvent is optional).
    repoId?: string;
    eventType: string;
    sessionId?: string;
    intent?: string;
    queryStartAt?: string;
    firstTokenAt?: string;
    queryDoneAt?: string;
    anchorClicked?: boolean;
    toolMiss?: string;
    feedback?: string;
    failureClass?: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO repoqa_events (
          repo_id, session_id, event_type, intent, query_start_at, first_token_at,
          query_done_at, anchor_clicked, tool_miss, feedback, failure_class, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.repoId ?? null,
        input.sessionId ?? null,
        input.eventType,
        input.intent ?? null,
        input.queryStartAt ?? null,
        input.firstTokenAt ?? null,
        input.queryDoneAt ?? null,
        input.anchorClicked ? 1 : 0,
        input.toolMiss ?? null,
        input.feedback ?? null,
        input.failureClass ?? null,
        new Date().toISOString()
      );
  }

  /** Max seq for one (repoId, commit) stream; 0 when empty (seq starts at 1). */
  private maxWorkbenchSeq(repoId: string, commit: string): number {
    const row = this.db
      .prepare(
        'SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM workbench_cards WHERE repo_id = ? AND commit_hash = ?'
      )
      .get(repoId, commit) as { maxSeq: number };
    // Defensive against a stray 0-row: allocation never reissues seq 0.
    return Math.max(row.maxSeq, 0);
  }

  /**
   * Issue 25 / Ticket 03 — persist one terminal artifact card. Idempotent per
   * (repo_id, commit_hash, seq): an explicit `seq` (tests / deliberate replay)
   * replaces the existing row; the production path allocates MAX(seq)+1.
   * JSON-bearing fields are already masked by the caller (maskEventPayload).
   */
  saveWorkbenchCard(input: {
    repoId: string;
    commit: string;
    kind: 'evolve' | 'incident';
    intent?: string;
    target?: string;
    status: 'done' | 'error';
    echo?: unknown;
    result?: unknown;
    mermaid?: string;
    conflict?: unknown;
    error?: string;
    /** Explicit seq for idempotency tests; omitted = MAX(seq)+1. */
    seq?: number;
  }): { cardId: string; seq: number } {
    const seq = input.seq ?? this.maxWorkbenchSeq(input.repoId, input.commit) + 1;
    const info = this.db
      .prepare(
        `INSERT OR REPLACE INTO workbench_cards (repo_id, commit_hash, seq, kind, intent, target, status, echo_json, result_json, mermaid, conflict_json, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.repoId,
        input.commit,
        seq,
        input.kind,
        input.intent ?? null,
        input.target ?? null,
        input.status,
        input.echo === undefined || input.echo === null ? null : JSON.stringify(input.echo),
        input.result === undefined || input.result === null ? null : JSON.stringify(input.result),
        input.mermaid ?? null,
        input.conflict === undefined || input.conflict === null ? null : JSON.stringify(input.conflict),
        input.error ?? null,
        new Date().toISOString()
      );
    const row = this.db
      .prepare('SELECT id, seq FROM workbench_cards WHERE rowid = ?')
      .get(info.lastInsertRowid) as { id: number; seq: number } | undefined;
    return { cardId: String(row?.id ?? info.lastInsertRowid), seq: row?.seq ?? seq };
  }

  /**
   * Issue 25 / Ticket 03 — hydrate replay: all cards of one (repoId, commit)
   * stream in delivery order (seq ASC). No commit = the repo's current
   * physical stream (`repo.commit ?? 'unversioned'`). Unknown repo → [].
   */
  listWorkbenchCards(repoId: string, commit?: string): WorkbenchCardRow[] {
    const resolved =
      commit ?? this.getRepo(repoId)?.commit ?? 'unversioned';
    const rows = this.db
      .prepare(
        'SELECT * FROM workbench_cards WHERE repo_id = ? AND commit_hash = ? ORDER BY seq ASC'
      )
      .all(repoId, resolved) as any[];
    const parseJson = (value: unknown): unknown => {
      if (typeof value !== 'string') return undefined;
      try {
        return JSON.parse(value);
      } catch {
        return undefined;
      }
    };
    return rows.map((row) => {
      const echo = parseJson(row.echo_json);
      const result = parseJson(row.result_json);
      const conflict = parseJson(row.conflict_json);
      return {
        id: String(row.id),
        seq: row.seq,
        kind: row.kind,
        intent: row.intent,
        ...(row.target ? { target: row.target } : {}),
        status: row.status,
        ...(echo !== undefined && echo !== null ? { echo } : {}),
        ...(result !== undefined && result !== null ? { result } : {}),
        mermaid: row.mermaid ?? null,
        ...(conflict !== undefined && conflict !== null ? { conflict } : {}),
        error: row.error ?? null,
        createdAt: row.created_at
      };
    });
  }

  /**
   * v0.26-B / ADR-0017 — single write seam for one gate run: the history row,
   * its materialized route lines, AND the lightweight `gate.run` event all
   * commit in one transaction. Routes must not call recordEvent separately —
   * the double-write invariant (timeline never misses a gate run) lives here.
   * `payload` is expected already masked (maskEventPayload) by the caller.
   * Route lines are deduped by key before insert: `gate_run_routes` has
   * PK (run_id, route) and INSERT OR REPLACE would silently mask the
   * HIGH/LOW badge of an earlier same-key line (dual-axis review #1);
   * routes_count therefore counts what actually lands (spec Q12: the column
   * is a denormalization of the child rows, never of the input array).
   */
  saveGateRun(input: {
    repoId: string;
    commit: string;
    base: string;
    head: string;
    options: GateRunPolicyOptions;
    /** A failed git/engine run is stored as FAIL with `error` set (ticket 14). */
    status: 'PASS' | 'FAIL';
    violationsCount: number;
    routes: GateRunRouteRow[];
    error?: string;
    detail?: string;
    durationMs?: number;
    payload?: unknown;
    source?: string;
  }): { runId: string } {
    const uniqueRoutes = [...new Map(input.routes.map((r) => [r.route, r])).values()];
    const write = this.db.transaction(() => {
      const info = this.db
        .prepare(
          `INSERT INTO gate_runs (repo_id, commit_hash, base, head, policy_options, status, violations_count, routes_count, error, detail, duration_ms, payload_json, source, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.repoId,
          input.commit,
          input.base,
          input.head,
          JSON.stringify(input.options ?? {}),
          input.status,
          input.violationsCount,
          uniqueRoutes.length,
          input.error ?? null,
          input.detail ?? null,
          input.durationMs ?? null,
          input.payload === undefined || input.payload === null
            ? null
            : JSON.stringify(input.payload),
          input.source ?? 'workbench',
          new Date().toISOString()
        );
      const runId = String(info.lastInsertRowid);
      const insertRoute = this.db.prepare(
        'INSERT OR REPLACE INTO gate_run_routes (run_id, route, display_path, risk_level) VALUES (?, ?, ?, ?)'
      );
      for (const route of uniqueRoutes) {
        insertRoute.run(runId, route.route, route.displayPath ?? null, route.riskLevel ?? null);
      }
      this.recordEvent({
        repoId: input.repoId,
        eventType: 'gate.run',
        // repoqa_events.intent is an enumerated low-cardinality dimension
        // ('evolve'/'incident'/mode) — refs and verdict ride `feedback`
        // (precedent: repoqa-worker JSON-line feedback), failureClass keeps
        // the failure taxonomy (dual-axis review #3).
        intent: 'gate',
        feedback: JSON.stringify({
          base: input.base,
          head: input.head,
          status: input.status
        }),
        failureClass: input.error ? 'gate-exec-failure' : undefined
      });
      return runId;
    });
    return { runId: write() };
  }

  /**
   * v0.26-B — gate history replay, newest first. Unlike workbench-cards (a
   * single (repo,commit) stream), the history panel lists ALL streams of a
   * repo by default; `commit` opts into one stream (dirty runs are their own
   * stream per Q12). `payload` returns masked-on-write, never re-parsed raw.
   */
  listGateRuns(
    repoId: string,
    filters: { limit?: number; offset?: number; commit?: string; id?: string } = {}
  ): { runs: GateRunRow[]; total: number } {
    const where: string[] = ['repo_id = ?'];
    const params: any[] = [repoId];
    if (filters.commit) {
      where.push('commit_hash = ?');
      params.push(filters.commit);
    }
    if (filters.id) {
      where.push('id = ?');
      params.push(Number(filters.id));
    }
    const whereSql = `WHERE ${where.join(' AND ')}`;
    const total = (
      this.db.prepare(`SELECT COUNT(*) AS count FROM gate_runs ${whereSql}`).get(...params) as {
        count: number;
      }
    ).count;
    const limit = sanitizePaging(filters.limit, 50, 200);
    const offset = sanitizePaging(filters.offset, 0, Number.MAX_SAFE_INTEGER);
    const rows = this.db
      .prepare(`SELECT * FROM gate_runs ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as any[];
    const parseJson = (value: unknown): unknown => {
      if (typeof value !== 'string') return undefined;
      try {
        return JSON.parse(value);
      } catch {
        return undefined;
      }
    };
    return {
      runs: rows.map((row) => {
        const payload = parseJson(row.payload_json);
        return {
          id: String(row.id),
          commit: row.commit_hash,
          base: row.base,
          head: row.head,
          options: (parseJson(row.policy_options) ?? {}) as GateRunPolicyOptions,
          status: row.status,
          violationsCount: row.violations_count,
          routesCount: row.routes_count,
          error: row.error ?? null,
          detail: row.detail ?? null,
          durationMs: row.duration_ms ?? null,
          source: row.source,
          createdAt: row.created_at,
          ...(payload !== undefined && payload !== null ? { payload } : {})
        };
      }),
      total
    };
  }

  listEvents(filters: EventFilters = {}): { events: RepoQAEvent[]; total: number } {
    const where: string[] = [];
    const params: any[] = [];
    if (filters.repoId) {
      where.push('repo_id = ?');
      params.push(filters.repoId);
    }
    if (filters.eventType) {
      // Comma-separated list of event types is allowed for convenience.
      const types = filters.eventType
        .split(',')
        .map((type) => type.trim())
        .filter(Boolean);
      if (types.length > 0) {
        where.push(`event_type IN (${types.map(() => '?').join(', ')})`);
        params.push(...types);
      }
    }
    if (filters.intent) {
      where.push('intent = ?');
      params.push(filters.intent);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const total = (
      this.db.prepare(`SELECT COUNT(*) AS count FROM repoqa_events ${whereSql}`).get(...params) as {
        count: number;
      }
    ).count;
    const limit = sanitizePaging(filters.limit, 100, 500);
    const offset = sanitizePaging(filters.offset, 0, Number.MAX_SAFE_INTEGER);
    const rows = this.db
      .prepare(
        `SELECT * FROM repoqa_events ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset) as any[];
    return {
      events: rows.map(mapEvent),
      total
    };
  }

  upsertSymbols(symbols: RepoSymbol[]): void {
    if (symbols.length === 0) return;
    const del = this.db.prepare('DELETE FROM repo_symbols WHERE repo_id = ?');
    const tx = this.db.transaction(() => {
      del.run(symbols[0].repoId);
      this.insertSymbolRows(symbols);
    });
    tx();
  }

  /** Issue 30: replace only one file's symbols during a hot reload. */
  replaceFileSymbols(repoId: string, filePath: string, symbols: RepoSymbol[]): void {
    const tx = this.db.transaction(() => {
      this.deleteSymbolsForFile(repoId, filePath);
      this.insertSymbolRows(symbols);
    });
    tx();
  }

  deleteSymbolsForFile(repoId: string, filePath: string): void {
    this.db
      .prepare('DELETE FROM repo_symbols WHERE repo_id = ? AND file_path = ?')
      .run(repoId, filePath);
  }

  private insertSymbolRows(symbols: RepoSymbol[]): void {
    if (symbols.length === 0) return;
    const insert = this.db.prepare(
      `INSERT INTO repo_symbols (repo_id, kind, name, file_path, line_start, line_end, signature, calls, parent_type, type_name, interfaces, display_path, annotations, param_annotations, super_class, return_type)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const s of symbols) {
      insert.run(
        s.repoId,
        s.kind,
        s.name,
        s.filePath,
        s.lineStart ?? null,
        s.lineEnd ?? null,
        s.signature ?? null,
        s.calls ? JSON.stringify(s.calls) : null,
        s.parentType ?? null,
        s.type ?? null,
        s.interfaces ? JSON.stringify(s.interfaces) : null,
        s.displayPath ?? null,
        s.annotations ? JSON.stringify(s.annotations) : null,
        s.paramAnnotations ? JSON.stringify(s.paramAnnotations) : null,
        s.superClass ?? null,
        s.returnType ?? null
      );
    }
  }

  listSymbols(repoId: string, kind?: string): RepoSymbol[] {
    let sql = 'SELECT * FROM repo_symbols WHERE repo_id = ?';
    const params: any[] = [repoId];
    if (kind) {
      sql += ' AND kind = ?';
      params.push(kind);
    }
    return this.db.prepare(sql).all(...params).map(mapSymbolRow);
  }

  upsertChunks(chunks: RepoChunk[]): void {
    if (chunks.length === 0) return;
    const tx = this.db.transaction(() => {
      this.deleteChunkRows(chunks[0].repoId);
      this.insertChunkRows(chunks);
    });
    tx();
  }

  /** Issue 30: replace only one file's chunks during a hot reload. */
  replaceFileChunks(repoId: string, filePath: string, chunks: RepoChunk[]): void {
    const tx = this.db.transaction(() => {
      this.deleteChunksForFile(repoId, filePath);
      this.insertChunkRows(chunks);
    });
    tx();
  }

  deleteChunksForFile(repoId: string, filePath: string): void {
    this.deleteChunkRows(repoId, filePath);
  }

  /**
   * Ticket 03 (v1.1) — the ONLY deleter of repo_chunks. The FTS mirror is
   * pruned in the same statement scope via a rowid subselect, so a purged
   * chunk can never leave a ghost trigram behind. `filePath === undefined`
   * purges the whole repo (clearRepoData / deleteRepo / upsertChunks).
   */
  private deleteChunkRows(repoId: string, filePath?: string): void {
    if (filePath === undefined) {
      this.db
        .prepare(
          'DELETE FROM repo_chunks_fts WHERE rowid IN (SELECT id FROM repo_chunks WHERE repo_id = ?)'
        )
        .run(repoId);
      this.db.prepare('DELETE FROM repo_chunks WHERE repo_id = ?').run(repoId);
    } else {
      this.db
        .prepare(
          'DELETE FROM repo_chunks_fts WHERE rowid IN (SELECT id FROM repo_chunks WHERE repo_id = ? AND file_path = ?)'
        )
        .run(repoId, filePath);
      this.db
        .prepare('DELETE FROM repo_chunks WHERE repo_id = ? AND file_path = ?')
        .run(repoId, filePath);
    }
  }

  /**
   * Ticket 03 (v1.1) — the ONLY inserter of repo_chunks; every row lands in
   * the trigram mirror under the same rowid. Together with `deleteChunkRows`
   * these two helpers are the whole FTS sync surface (openDb's count-mismatch
   * rebuild is the crash-recovery net, not a write path).
   */
  private insertChunkRows(chunks: RepoChunk[]): void {
    if (chunks.length === 0) return;
    const insert = this.db.prepare(
      `INSERT INTO repo_chunks (repo_id, chunk_type, content, file_path, line_start)
       VALUES (?, ?, ?, ?, ?)`
    );
    const insertFts = this.db.prepare('INSERT INTO repo_chunks_fts (rowid, content) VALUES (?, ?)');
    for (const c of chunks) {
      const info = insert.run(c.repoId, c.chunkType, c.content, c.filePath ?? null, c.lineStart ?? null);
      insertFts.run(Number(info.lastInsertRowid), c.content);
    }
  }

  /**
   * Ticket 03 (v1.1) — ≥3 code points route to the FTS5(trigram) mirror
   * (shorter trigram tokens silently match nothing, so <3 must stay on LIKE).
   * Both paths share the pinned sort key, so one dataset yields one order.
   */
  searchChunks(repoId: string, query: string, limit = 20): RepoChunk[] {
    const useFts = Array.from(query).length >= 3;
    const rows = (
      useFts
        ? this.db.prepare(SEARCH_CHUNKS_FTS_SQL).all(ftsPhrase(query), repoId, limit)
        : this.db
            .prepare(SEARCH_CHUNKS_LIKE_SQL)
            .all(repoId, `%${escapeLikePattern(query)}%`, limit)
    ) as any[];
    return rows.map((row) => ({
      id: row.id,
      repoId: row.repo_id,
      chunkType: row.chunk_type,
      content: row.content,
      filePath: row.file_path,
      lineStart: row.line_start
    }));
  }

  findSymbol(repoId: string, name: string, kind?: string): RepoSymbol[] {
    let sql = 'SELECT * FROM repo_symbols WHERE repo_id = ? AND name = ?';
    const params: any[] = [repoId, name];
    if (kind) {
      sql += ' AND kind = ?';
      params.push(kind);
    }
    return this.db.prepare(sql).all(...params).map(mapSymbolRow);
  }
}


/**
 * v0.7 — Module Scope: derive each symbol's physical module from its path and
 * annotate `moduleName`/`qualifiedName` when the repo actually spans multiple
 * modules. Purely view-time (SQLite rows stay untouched); single-module repos
 * are left bare so ordinary projects never grow noisy prefixes.
 *
 * Rules:
 *  - module = first path segment, except under generic grouping dirs
 *    (`apps/`, `packages/`, `libs/`, `services/`, `modules/`, `projects/`,
 *    `src/`) where the second segment is the module — `apps/web/...` → `web`,
 *    `order-service/src/main/java/...` → `order-service`.
 *  - annotation only fires when ≥2 distinct modules are present.
 */
export const GENERIC_GROUP_DIRS = new Set([
  'apps',
  'packages',
  'libs',
  'services',
  'modules',
  'projects',
  'src'
]);

export function moduleOfPath(filePath: string): string | undefined {
  const segments = filePath.split(/[\/]/).filter(Boolean);
  if (segments.length < 2) return undefined;
  const first = segments[0].toLowerCase();
  if (GENERIC_GROUP_DIRS.has(first)) {
    return segments.length >= 3 ? segments[1] : undefined;
  }
  return segments[0];
}

export function applyModuleScopes(symbols: RepoSymbol[]): void {
  const modules = new Set<string>();
  for (const symbol of symbols) {
    const moduleName = moduleOfPath(symbol.filePath);
    if (moduleName) modules.add(moduleName);
  }
  if (modules.size < 2) return;
  for (const symbol of symbols) {
    const moduleName = moduleOfPath(symbol.filePath);
    if (!moduleName) continue;
    symbol.moduleName = moduleName;
    symbol.qualifiedName = `${moduleName}::${symbol.parentType ? `${symbol.parentType}.` : ''}${symbol.name}`;
  }
}
