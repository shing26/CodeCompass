import type {
  Anchor,
  ArchitectureDeltaReport,
  DomainRadarResult,
  EvolveEvent,
  GateRunPolicyOptions,
  GateRunRow,
  ImportRepoInput,
  McpAuditSummary,
  QueryEvent,
  QueryMode,
  QueryStart,
  Repo,
  RepoDashboard,
  RepoPreview,
  RepoSymbol,
  RepoTour,
  ReverseDepsResult,
  RuntimeInfo,
  PrecisionSummary,
  RepoChunkRow,
  ScanResult,
  SnippetGraph,
  SubgraphContextResult,
  SymbolKind,
  WorkbenchCardRow
} from '../types';
import {
  DEFAULT_FETCH_TIMEOUT_MS,
  DIALOG_FETCH_TIMEOUT_MS,
  IMPORT_FETCH_TIMEOUT_MS,
  SYNC_ANALYZE_TIMEOUT_MS,
  fetchWithTimeout,
  type TimedFetch
} from './timeout';
import { ApiError } from './errorCodes';
import type { ChatHintEvent, ChatProgressEvent } from '../../../../packages/contracts/src/index';

/**
 * RepoQAClient — thin typed wrapper over the Control Plane RepoQA API.
 *
 * The constructor takes a base URL so tests can inject a mock; the class is the
 * single place where fetch/EventSource live. Components consume it via
 * dependency injection and never touch fetch directly.
 */
export class RepoQAClient {
  readonly baseUrl: string;
  /** v0.27-B R2: every JSON call enforces a header-budget timeout;
   * `TimeoutRequestInit.timeoutMs` overrides per endpoint. */
  private readonly fetcher: TimedFetch;
  /** chat-merge (v0.24.0): 对话式智能体子客户端 */
  readonly chat: ChatMergeClient;

  constructor(baseUrl: string, fetcher: typeof fetch = fetch) {
    this.baseUrl = baseUrl;
    // v0.27-B R2: one wrapper for the whole surface — 15s until response
    // headers (streams then hand over to the server, see client/timeout.ts).
    // The closure still calls `fetcher(...)` detached: browsers reject a
    // `this`-bound fetch ("Illegal invocation" — fetch expects Window).
    this.fetcher = (input, init) =>
      fetchWithTimeout(fetcher, input, init, DEFAULT_FETCH_TIMEOUT_MS);
    // chat-merge: 对话式智能体子客户端（编排层在 control-plane src/chat/）
    this.chat = new ChatMergeClient(baseUrl, this.fetcher as unknown as typeof fetch);
  }

  async listRepos(): Promise<Repo[]> {
    const res = await this.fetcher(`${this.baseUrl}/api/repos`);
    if (!res.ok) throw new Error(`listRepos failed: ${res.status}`);
    const body = (await res.json()) as { repos?: Repo[] };
    return body.repos ?? [];
  }

  async getRuntime(): Promise<RuntimeInfo> {
    const res = await this.fetcher(`${this.baseUrl}/api/runtime`);
    if (!res.ok) throw new Error(`getRuntime failed: ${res.status}`);
    return (await res.json()) as RuntimeInfo;
  }

  /** 票 04 — MCP tool_call 审计读数（驾驶舱 dogfooding：agent 用量形态）。 */
  async fetchAuditSummary(limit = 200): Promise<McpAuditSummary> {
    // 服务端默认 200——客户端总是显式传，避免把服务端默认硬编码进省略逻辑。
    const res = await this.fetcher(`${this.baseUrl}/api/audit/mcp/summary?limit=${limit}`);
    if (!res.ok) throw new Error(`fetchAuditSummary failed: ${res.status}`);
    return (await res.json()) as McpAuditSummary;
  }

  async importRepo(input: ImportRepoInput): Promise<{ repo: Repo; taskId: string }> {
    // v1.2 票 03（V29-1 后半）：202 秒回 { repo(status=indexing), taskId }——
    // 索引在服务端后台跑，进度走 WS + catalog 轮询；此请求不再阻塞等待全量
    // 索引（旧契约在响应里给 ready 仓，已随票 03 废弃）。超时预算保留宽松档：
    // 克隆型导入的同步段（含瞬断重试退避）仍可能到分钟级。
    const res = await this.fetcher(`${this.baseUrl}/api/repos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
      timeoutMs: IMPORT_FETCH_TIMEOUT_MS
    });
    if (!res.ok) {
      // Bug-05: surface the backend's real error (e.g. an invalid local path)
      // instead of a status-only message. The backend always answers 4xx/5xx
      // with { error } but guard against non-JSON bodies defensively.
      let detail = '';
      try {
        const body = (await res.json()) as { error?: unknown };
        if (typeof body.error === 'string' && body.error !== '') {
          detail = `: ${body.error}`;
        }
      } catch {
        // non-JSON body — fall back to the status-only message below
      }
      throw new Error(`importRepo failed: ${res.status}${detail}`);
    }
    const body = (await res.json()) as { repo?: Repo; taskId?: string };
    if (!body.repo) throw new Error('importRepo failed: missing repo in response');
    return { repo: body.repo, taskId: body.taskId ?? `index-${body.repo.id}` };
  }

  /** Round 2 B4: read-only pre-import preview of file/dir counts. */
  /**
   * v1.4 票 01 — 一键示例项目：服务端把内置样例源码落到数据目录，再走与本地
   * 导入完全相同的路径（202 + 后台索引），前端只需处理同样的 202 契约。
   */
  async importSample(): Promise<{ repo: Repo; taskId: string }> {
    const res = await this.fetcher(`${this.baseUrl}/api/repos/sample`, {
      method: 'POST',
      timeoutMs: IMPORT_FETCH_TIMEOUT_MS
    });
    if (!res.ok) {
      let detail = '';
      try {
        const body = (await res.json()) as { error?: unknown };
        if (typeof body.error === 'string' && body.error !== '') {
          detail = `: ${body.error}`;
        }
      } catch {
        // non-JSON body — fall back to the status-only message below
      }
      throw new Error(`importSample failed: ${res.status}${detail}`);
    }
    const body = (await res.json()) as { repo?: Repo; taskId?: string };
    if (!body.repo) throw new Error('importSample failed: missing repo in response');
    return { repo: body.repo, taskId: body.taskId ?? `index-${body.repo.id}` };
  }

  async previewRepo(localPath: string): Promise<RepoPreview> {
    const res = await this.fetcher(`${this.baseUrl}/api/repos/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ localPath }),
      // R2: a cold FS scan of a large tree can outlive the default budget.
      timeoutMs: 60_000
    });
    if (!res.ok) {
      let detail = '';
      try {
        const body = (await res.json()) as { error?: unknown };
        if (typeof body.error === 'string' && body.error !== '') {
          detail = `: ${body.error}`;
        }
      } catch {
        // non-JSON body — fall back to the status-only message below
      }
      throw new Error(`previewRepo failed: ${res.status}${detail}`);
    }
    const body = (await res.json()) as { preview?: RepoPreview };
    if (!body.preview) throw new Error('previewRepo failed: missing preview in response');
    return body.preview;
  }

  /** Personal-use lifecycle: remove a repo index (source files stay on disk). */
  async deleteRepo(repoId: string): Promise<void> {
    const res = await this.fetcher(
      `${this.baseUrl}/api/repos/${encodeURIComponent(repoId)}`,
      { method: 'DELETE' }
    );
    if (!res.ok) {
      let detail = '';
      try {
        const body = (await res.json()) as { error?: unknown };
        if (typeof body.error === 'string' && body.error !== '') {
          detail = `: ${body.error}`;
        }
      } catch {
        // non-JSON body — fall back to the status-only message below
      }
      throw new Error(`deleteRepo failed: ${res.status}${detail}`);
    }
  }

  /** Personal-use lifecycle: rebuild the stored repo's index in the background. */
  async reindexRepo(repoId: string): Promise<Repo> {
    const res = await this.fetcher(
      `${this.baseUrl}/api/repos/${encodeURIComponent(repoId)}/reindex`,
      { method: 'POST' }
    );
    if (!res.ok) {
      let detail = '';
      try {
        const body = (await res.json()) as { error?: unknown };
        if (typeof body.error === 'string' && body.error !== '') {
          detail = `: ${body.error}`;
        }
      } catch {
        // non-JSON body — fall back to the status-only message below
      }
      throw new Error(`reindexRepo failed: ${res.status}${detail}`);
    }
    const body = (await res.json()) as { repo?: Repo };
    if (!body.repo) throw new Error('reindexRepo failed: missing repo in response');
    return body.repo;
  }

  /**
   * Issue 19: clone a remote repo on the server (safe shallow clone) and kick
   * off async indexing. Resolves as soon as the clone lands (202), while the
   * repo status remains `indexing` until the catalog poll sees `ready`.
   */
  async cloneRepo(url: string, branch?: string): Promise<Repo> {    const res = await this.fetcher(`${this.baseUrl}/api/repos/clone`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url, ...(branch ? { branch } : {}) }),
      // R2: server-side shallow clone budgets 60s — client waits headers + margin.
      timeoutMs: 90_000
    });
    if (!res.ok) {
      let detail = '';
      try {
        const body = (await res.json()) as { error?: unknown };
        if (typeof body.error === 'string' && body.error !== '') {
          detail = `: ${body.error}`;
        }
      } catch {
        // non-JSON body — fall back to the status-only message below
      }
      throw new Error(`cloneRepo failed: ${res.status}${detail}`);
    }
    const body = (await res.json()) as { repo?: Repo };
    if (!body.repo) throw new Error('cloneRepo failed: missing repo in response');
    return body.repo;
  }

  /** v0.25.0 批次 1（#08 域迁移）：原生目录选择器——Windows 拉起系统对话框回传
   * 绝对路径；非 Windows 返回 supported:false，前端降级手输。方法归仓库导入域（与
   * previewRepo/cloneRepo 同层），契约与端点 GET /api/dialog/folder 不变。 */
  async pickFolder(signal?: AbortSignal): Promise<{ supported: boolean; canceled?: boolean; path?: string }> {
    // R2 review P1-1: human-paced native dialog — headers only come after the
    // user clicks. Server budgets 60s (dialog.ts); the client must be longer.
    // v1.2.x（Round5）：signal 由调用方（导入弹窗）在超时预算到点时 abort——
    // 否则对话框还开着、界面却已判超时，用户随后选完路径也不会生效（R5 实测）。
    const res = await this.fetcher(`${this.baseUrl}/api/dialog/folder`, {
      timeoutMs: DIALOG_FETCH_TIMEOUT_MS,
      ...(signal ? { signal } : {})
    });
    return (await res.json()) as { supported: boolean; canceled?: boolean; path?: string };
  }

  async listSymbols(repoId: string, kind?: SymbolKind): Promise<RepoSymbol[]> {
    const params = kind ? `?kind=${encodeURIComponent(kind)}` : '';
    const res = await this.fetcher(
      `${this.baseUrl}/api/repos/${encodeURIComponent(repoId)}/symbols${params}`
    );
    if (!res.ok) throw new Error(`listSymbols failed: ${res.status}`);
    const body = (await res.json()) as { symbols?: RepoSymbol[] };
    return body.symbols ?? [];
  }

  /**
   * v0.6 closeout: static reverse dependencies ("who calls this symbol"),
   * HTTP twin of the MCP `codecompass_reverse_deps` tool. The backend answers
   * 400 with `{ error }` when the symbol cannot be resolved at all.
   */
  async listReverseDeps(repoId: string, symbolName: string): Promise<ReverseDepsResult> {
    const params = `?symbolName=${encodeURIComponent(symbolName)}`;
    const res = await this.fetcher(
      `${this.baseUrl}/api/repos/${encodeURIComponent(repoId)}/reverse-deps${params}`
    );
    if (!res.ok) {
      let detail = '';
      try {
        const body = (await res.json()) as { error?: unknown };
        if (typeof body.error === 'string' && body.error !== '') {
          detail = `: ${body.error}`;
        }
      } catch {
        // non-JSON body — fall back to the status-only message below
      }
      throw new Error(`listReverseDeps failed: ${res.status}${detail}`);
    }
    return (await res.json()) as ReverseDepsResult;
  }

  async getFileRaw(repoId: string, path: string): Promise<string> {
    const res = await this.fetcher(
      `${this.baseUrl}/api/repos/${encodeURIComponent(repoId)}/file/raw?path=${encodeURIComponent(path)}`
    );
    if (!res.ok) throw new Error(`getFileRaw failed: ${res.status}`);
    return await res.text();
  }

  /** Issue 12/13: zero-prompt dashboard aggregation (values never leak). */
  async getDashboard(repoId: string): Promise<RepoDashboard | null> {
    const res = await this.fetcher(
      `${this.baseUrl}/api/repos/${encodeURIComponent(repoId)}/dashboard`
    );
    if (!res.ok) {
      if (res.status === 404) return null;
      throw new Error(`getDashboard failed: ${res.status}`);
    }
    const body = (await res.json()) as { dashboard?: RepoDashboard };
    return body.dashboard ?? null;
  }

  /**
   * v1.2 票 02 — 体检面数据通道：MCP `codecompass_scan` 的 HTTP twin
   * （引擎只读、服务端按 (repoId, commit) TTL 缓存）。404（未知仓库）答 null，
   * 与 getDashboard 同规。
   */
  async getScan(repoId: string): Promise<ScanResult | null> {
    const res = await this.fetcher(
      `${this.baseUrl}/api/repos/${encodeURIComponent(repoId)}/scan`
    );
    if (!res.ok) {
      if (res.status === 404) return null;
      throw new Error(`getScan failed: ${res.status}`);
    }
    const body = (await res.json()) as { scan?: ScanResult };
    return body.scan ?? null;
  }

  /**
   * v1.2 票 02 — 精度态势只读摘要（仓库无关；仓库外运行/文件缺失时
   * available:false + reason，不猜路径不编数）。
   */
  async getPrecisionSummary(): Promise<PrecisionSummary> {
    const res = await this.fetcher(`${this.baseUrl}/api/precision/summary`);
    if (!res.ok) {
      throw new Error(`getPrecisionSummary failed: ${res.status}`);
    }
    return (await res.json()) as PrecisionSummary;
  }

  /**
   * v1.2 票 06 — 检索面：读 chunk 命中原文（服务端 `searchChunks` FTS5 双路径，
   * 内容入库前已掩码；展示层零二次处理）。404（未知仓库）答 null，同 getDashboard 规。
   */
  async searchChunks(repoId: string, query: string): Promise<RepoChunkRow[] | null> {
    const res = await this.fetcher(
      `${this.baseUrl}/api/repos/${encodeURIComponent(repoId)}/chunks?q=${encodeURIComponent(query)}`
    );
    if (!res.ok) {
      if (res.status === 404) return null;
      throw new Error(`searchChunks failed: ${res.status}`);
    }
    const body = (await res.json()) as { chunks?: RepoChunkRow[] };
    return body.chunks ?? [];
  }

  /**
   * Issue 25 / Ticket 03 — hydrate replay of one (repoId, commit) artifact
   * stream in delivery order. No commit param = the repo's current physical
   * stream (the backend resolves repo.commit ?? 'unversioned'). 404 (unknown
   * repo) answers null like getDashboard; the hook treats it as an empty
   * replay and keeps its in-memory bucket.
   */
  async getWorkbenchCards(repoId: string, commit?: string): Promise<WorkbenchCardRow[] | null> {
    const params = commit ? `?commit=${encodeURIComponent(commit)}` : '';
    const res = await this.fetcher(
      `${this.baseUrl}/api/repos/${encodeURIComponent(repoId)}/workbench-cards${params}`
    );
    if (!res.ok) {
      if (res.status === 404) return null;
      throw new Error(`getWorkbenchCards failed: ${res.status}`);
    }
    const body = (await res.json()) as { cards?: WorkbenchCardRow[] };
    return body.cards ?? [];
  }

  /** v0.11 — Cmd+K symbol radar: deterministic domain-radar anchors. */
  async radar(repoId: string, query: string): Promise<DomainRadarResult> {
    const res = await this.fetcher(
      `${this.baseUrl}/api/repos/${encodeURIComponent(repoId)}/radar?query=${encodeURIComponent(query)}`
    );
    if (!res.ok) {
      throw new Error(`radar failed: ${res.status}`);
    }
    const body = (await res.json()) as { radar?: DomainRadarResult };
    if (!body.radar) throw new Error('radar failed: missing radar in response');
    return body.radar;
  }

  /** v0.6.0 — architecture delta between two git refs of a repo. */
  async getArchitectureDelta(
    repoId: string,
    base: string,
    head: string
  ): Promise<ArchitectureDeltaReport> {
    const res = await this.fetcher(
      `${this.baseUrl}/api/repos/${encodeURIComponent(repoId)}/architecture-delta`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ base, head }),
        // R2 review P1-2: analyzeDiff runs to completion server-side before
        // first byte — 15s would falsely fail a slow-but-successful analyze.
        timeoutMs: SYNC_ANALYZE_TIMEOUT_MS
      }
    );
    if (!res.ok) {
      let message = `getArchitectureDelta failed: ${res.status}`;
      let rawDetail: string | undefined;
      try {
        const body = (await res.json()) as { error?: unknown; detail?: unknown };
        if (typeof body.error === 'string' && body.error !== '') {
          // R3-Bug-02 — the backend already reduced the git failure to one
          // line; the raw git output rides along as `detail`.
          message = body.error;
        }
        if (typeof body.detail === 'string' && body.detail !== '') {
          rawDetail = body.detail;
        }
      } catch {
        // non-JSON body — keep the status-only message
      }
      const err = new Error(message) as Error & { detail?: string };
      if (rawDetail !== undefined) err.detail = rawDetail;
      throw err;
    }
    const body = (await res.json()) as { delta?: ArchitectureDeltaReport };
    if (!body.delta) {
      throw new Error('getArchitectureDelta failed: missing delta in response');
    }
    return body.delta;
  }

  /** v0.26-B ticket 01 — 服务器端门禁：跑 analyzeDiff + evaluateDiffPolicy 并
   * 落库（ADR-0017「门禁运行史」数据面）。成功 201 回显落库行；git/引擎失败走
   * 票 14 契约 400 `{error: 人话首行, detail: 原始输出}`——错误面与
   * getArchitectureDelta 同构，UI 可复用折叠 detail。 */
  async runGate(
    repoId: string,
    base: string,
    head: string,
    options?: GateRunPolicyOptions
  ): Promise<GateRunRow> {
    const res = await this.fetcher(`${this.baseUrl}/api/repos/${encodeURIComponent(repoId)}/gate/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // R2 review P1-2: same synchronous analyzeDiff semantics as the delta
      // endpoint (and the run persists server-side regardless of our wait).
      body: JSON.stringify({ base, head, ...(options ?? {}) }),
      timeoutMs: SYNC_ANALYZE_TIMEOUT_MS
    });
    if (!res.ok) {
      let message = `runGate failed: ${res.status}`;
      let rawDetail: string | undefined;
      try {
        const body = (await res.json()) as { error?: unknown; detail?: unknown };
        if (typeof body.error === 'string' && body.error !== '') {
          message = body.error;
        }
        if (typeof body.detail === 'string' && body.detail !== '') {
          rawDetail = body.detail;
        }
      } catch {
        // non-JSON body — keep the status-only message
      }
      const err = new Error(message) as Error & { detail?: string };
      if (rawDetail !== undefined) err.detail = rawDetail;
      throw err;
    }
    const body = (await res.json()) as { run?: GateRunRow | null };
    if (!body.run) throw new Error('runGate failed: missing run in response');
    return body.run;
  }

  /** v0.26-B ticket 01 — newest-first 回放（`{runs, total}` 契约照抄 /api/events
   * 先例；非法分页参数服务端容错）。commit 参数切物理流（hash/hash+dirty/unversioned）。 */
  async listGateRuns(
    repoId: string,
    params?: { limit?: number; offset?: number; commit?: string }
  ): Promise<{ runs: GateRunRow[]; total: number }> {
    const search = new URLSearchParams();
    if (params?.limit !== undefined) search.set('limit', String(params.limit));
    if (params?.offset !== undefined) search.set('offset', String(params.offset));
    if (params?.commit) search.set('commit', params.commit);
    const qs = search.toString();
    const res = await this.fetcher(
      `${this.baseUrl}/api/repos/${encodeURIComponent(repoId)}/gate-runs${qs ? `?${qs}` : ''}`
    );
    if (!res.ok) throw new Error(`listGateRuns failed: ${res.status}`);
    const body = (await res.json()) as { runs?: GateRunRow[]; total?: number };
    return { runs: body.runs ?? [], total: body.total ?? 0 };
  }

  /** Issue 11/13: AST-heuristic onboarding tours, optionally filtered by type. */
  async getTours(repoId: string, type?: string): Promise<RepoTour[]> {
    const params = type ? `?type=${encodeURIComponent(type)}` : '';
    const res = await this.fetcher(
      `${this.baseUrl}/api/repos/${encodeURIComponent(repoId)}/tours${params}`
    );
    if (!res.ok) throw new Error(`getTours failed: ${res.status}`);
    const body = (await res.json()) as { tours?: RepoTour[] };
    return body.tours ?? [];
  }

  /** Issue 28: deterministic Graph RAG agent context for a start symbol. */
  async getSubgraphContext(
    repoId: string,
    query: string,
    options?: { maxTokens?: number; callerDepth?: number; calleeDepth?: number }
  ): Promise<SubgraphContextResult> {
    const params = new URLSearchParams({ query });
    if (options?.maxTokens !== undefined) params.set('maxTokens', String(options.maxTokens));
    // v1.4 票 04 — focus mode: the caller picks how many hops each side expands.
    if (options?.callerDepth !== undefined) params.set('callerDepth', String(options.callerDepth));
    if (options?.calleeDepth !== undefined) params.set('calleeDepth', String(options.calleeDepth));
    const res = await this.fetcher(
      `${this.baseUrl}/api/repos/${encodeURIComponent(repoId)}/subgraph-context?${params.toString()}`,
      { timeoutMs: SYNC_ANALYZE_TIMEOUT_MS }
    );
    if (!res.ok) throw new Error(`getSubgraphContext failed: ${res.status}`);
    const body = (await res.json()) as { context?: SubgraphContextResult };
    if (!body.context) throw new Error('getSubgraphContext failed: missing context in response');
    return body.context;
  }

  /**
   * v1.4 票 02 — 片段分析：把一段 TS/JS 源码交给服务端内存解析，拿回函数级
   * 调用图（不导入仓库、不落盘）。服务端只回符号名与位置，不回源码正文。
   */
  async analyzeSnippet(source: string, fileName?: string): Promise<SnippetGraph> {
    const res = await this.fetcher(`${this.baseUrl}/api/snippets/graph`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(fileName ? { source, fileName } : { source }),
      timeoutMs: 30_000
    });
    if (!res.ok) {
      let detail = '';
      try {
        const body = (await res.json()) as { error?: unknown };
        if (typeof body.error === 'string' && body.error !== '') {
          detail = `: ${body.error}`;
        }
      } catch {
        // non-JSON body — fall back to the status-only message below
      }
      throw new Error(`analyzeSnippet failed: ${res.status}${detail}`);
    }
    const body = (await res.json()) as { graph?: SnippetGraph };
    if (!body.graph) throw new Error('analyzeSnippet failed: missing graph in response');
    return body.graph;
  }

  /** Issue 14: fetch the ONBOARDING.md handover document as plain text. */
  async exportOnboarding(repoId: string): Promise<string> {    const res = await this.fetcher(
      `${this.baseUrl}/api/repos/${encodeURIComponent(repoId)}/export/onboarding`
    );
    if (!res.ok) throw new Error(`exportOnboarding failed: ${res.status}`);
    return await res.text();
  }

  /**
   * v1.4 票 07 — 单文件 HTML 报告（与 `codecompass export` 同源同产物）。
   * 返回 HTML 文本与运行时可得的降级提示（本地 mermaid 运行时缺失时，
   * 服务端以响应头如实告知，而不是悄悄给一个必须联网的文件）。
   */
  async exportHtmlReport(
    repoId: string,
    symbol: string
  ): Promise<{ html: string; warning: string | null }> {
    const params = new URLSearchParams({ symbol });
    const res = await this.fetcher(
      `${this.baseUrl}/api/repos/${encodeURIComponent(repoId)}/export/html?${params.toString()}`,
      { timeoutMs: SYNC_ANALYZE_TIMEOUT_MS }
    );
    if (!res.ok) {
      let detail = '';
      try {
        const body = (await res.json()) as { error?: unknown };
        if (typeof body.error === 'string' && body.error !== '') {
          detail = `: ${body.error}`;
        }
      } catch {
        // non-JSON body — fall back to the status-only message below
      }
      throw new Error(`exportHtmlReport failed: ${res.status}${detail}`);
    }
    const warning = res.headers?.get?.('x-artifact-warning') ?? null;
    return { html: await res.text(), warning };
  }

  /**
   * Open an SSE query stream. Returns an AsyncIterable of parsed QueryEvents.
   * The caller drives consumption; EventSource cleanup happens on loop exit.
   * `start` is the explicit trace start (Top API click): the exact symbol
   * name + file, sent as startName/startFile so the backend resolves the
   * call-chain start unambiguously.
   * `stack` (Issue 23) is the pasted stack trace for incident mode, sent as
   * `stack` and forwarded by the backend into the deterministic stack parser.
   */
  /**
   * Issue 24 / Ticket 04 — open the evolution workbench stream.
   *
   * The evolve endpoint is POST + JSON body, which the browser EventSource
   * cannot issue; the stream is therefore consumed via fetch + ReadableStream
   * with the same SSE framing the query stream uses. Emits parsed
   * EvolveEvents;  fires after the stream closes (done or error).
   */
  evolveStream(repoId: string, intent: string, target?: string): EvolveStreamLike {
    return new EvolveStream(this.fetcher, this.baseUrl, repoId, intent, target);
  }

  queryRepo(
    repoId: string,
    question: string,
    mode?: QueryMode,
    start?: QueryStart,
    stack?: string
  ): QueryStreamLike {
    return new QueryStream(this.baseUrl, repoId, question, mode, start, stack);
  }
}

type StreamListener = (event: QueryEvent) => void;
type StreamErrorListener = (err: unknown) => void;
type StreamDoneListener = () => void;

/** Connection-level stream errors (distinct from backend `error` QueryEvents). */
export type StreamError =
  | { kind: 'transient'; attempt: number; maxAttempts: number }
  | { kind: 'permanent'; cause: Error };

/** Minimal surface useChat/tests depend on; QueryStream satisfies it. */
export interface QueryStreamLike {
  onEvent(fn: (event: QueryEvent) => void): () => void;
  onError(fn: (err: unknown) => void): () => void;
  onDone(fn: () => void): () => void;
  connect(): void;
  close(): void;
}

/** Thin EventSource wrapper exposing an AsyncIterable of QueryEvents. */
export class QueryStream implements QueryStreamLike {
  private source: EventSource | null = null;
  private listeners = new Set<StreamListener>();
  private errorListeners = new Set<StreamErrorListener>();
  private doneListeners = new Set<StreamDoneListener>();
  private finished = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly baseUrl: string,
    private readonly repoId: string,
    private readonly question: string,
    private readonly mode?: QueryMode,
    /** Explicit trace start (Top API click), sent as startName/startFile. */
    private readonly start?: QueryStart,
    /** Issue 23 — pasted stack trace for incident mode, sent as `stack`. */
    private readonly stack?: string,
    /** Ticket 07: backoff base for auto-reconnect (tests inject a tiny value). */
    private readonly reconnectBaseMs = 500,
    /** Ticket 07: at most this many automatic reopen attempts before giving up. */
    private readonly maxReconnectAttempts = 3
  ) {
    // Intentionally not opened until consume() is called.
  }

  private open(): EventSource {
    const params = new URLSearchParams({ question: this.question });
    if (this.mode) params.set('mode', this.mode);
    if (this.start?.name && this.start.file) {
      params.set('startName', this.start.name);
      params.set('startFile', this.start.file);
    }
    if (this.stack) params.set('stack', this.stack);
    const url = `${this.baseUrl}/api/repos/${encodeURIComponent(this.repoId)}/query?${params}`;
    const source = new EventSource(url);
    // Backend event names carry the `repoqa.query.` namespace prefix; the
    // frontend must listen to the full names (bare names never fire).
    source.addEventListener('repoqa.query.token', (e) =>
      this.emit({ type: 'token', text: this.payloadString(e, 'token') })
    );
    source.addEventListener('repoqa.query.mermaid', (e) =>
      this.emit({ type: 'mermaid', code: this.payloadString(e, 'mermaid') })
    );
    source.addEventListener('repoqa.query.anchors', (e) =>
      this.emit({ type: 'anchors', anchors: this.parseAnchors(e) })
    );
    source.addEventListener('repoqa.query.done', (e) => {
      this.emitDone(e);
      // Backend ends the response after done; close before EventSource's own
      // auto-reconnect turns EOF into a spurious retry of the finished query.
      this.safeClose(source);
    });
    source.addEventListener('repoqa.query.error', (e) => {
      try {
        // Issue 25 / Ticket 03 — the error payload carries the persisted
        // card id/seq; forward both so the hook can adopt the server id.
        const payload = JSON.parse(this.data(e)) as {
          error?: string;
          cardId?: string;
          cardSeq?: number;
        };
        this.emit({
          type: 'error',
          error: payload.error ?? 'query failed',
          ...(payload.cardId !== undefined ? { cardId: payload.cardId } : {}),
          ...(payload.cardSeq !== undefined ? { cardSeq: payload.cardSeq } : {})
        });
      } catch {
        this.emit({ type: 'error', error: this.data(e) });
      }
      this.finish();
      this.safeClose(source);
    });
    source.onerror = () => this.handleError(source);
    return source;
  }

  /** Ticket 07: own the retry loop; suppress EventSource's silent retry. */
  private handleError(source: EventSource) {
    if (this.finished) return;
    this.safeClose(source);
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.errorListeners.forEach((fn) =>
        fn({ kind: 'permanent', cause: new Error('SSE reconnect budget exhausted') })
      );
      this.finish();
      return;
    }
    this.reconnectAttempts++;
    const attempt = this.reconnectAttempts;
    this.errorListeners.forEach((fn) =>
      fn({ kind: 'transient', attempt, maxAttempts: this.maxReconnectAttempts })
    );
    const delay = this.reconnectBaseMs * 2 ** (attempt - 1);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.finished) return;
      this.source = this.open();
    }, delay);
  }

  private safeClose(source: EventSource) {
    if (this.source === source) this.source = null;
    source.close();
  }

  private data(e: MessageEvent): string {
    return typeof e.data === 'string' ? e.data : JSON.stringify(e.data);
  }

  /**
   * Every SSE frame carries `JSON.stringify(payload)` (for example a token
   * frame is `{"token":"..."}`); extract the named field, or fall back to the
   * raw data for non-JSON frames.
   */
  private payloadString(e: MessageEvent, key: string): string {
    try {
      const payload = JSON.parse(this.data(e)) as Record<string, unknown>;
      return typeof payload[key] === 'string' ? (payload[key] as string) : '';
    } catch {
      return this.data(e);
    }
  }

  private parseAnchors(e: MessageEvent): Anchor[] {
    try {
      const payload = JSON.parse(this.data(e)) as { anchors?: Anchor[] };
      return Array.isArray(payload.anchors) ? payload.anchors : [];
    } catch {
      return [];
    }
  }

  /** done 事件携带后端 payload（answer/mermaid/anchors/suggestedAction/trace）。 */
  private emitDone(e: MessageEvent) {
    try {
      const payload = JSON.parse(this.data(e)) as Record<string, unknown>;
      this.emit({ type: 'done', payload });
    } catch {
      this.emit({ type: 'done' });
    } finally {
      this.finish();
    }
  }

  private emit(event: QueryEvent) {
    this.listeners.forEach((fn) => fn(event));
  }

  private finish() {
    if (this.finished) return;
    this.finished = true;
    this.doneListeners.forEach((fn) => fn());
  }

  onEvent(fn: StreamListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onError(fn: StreamErrorListener): () => void {
    this.errorListeners.add(fn);
    return () => this.errorListeners.delete(fn);
  }

  onDone(fn: StreamDoneListener): () => void {
    this.doneListeners.add(fn);
    return () => this.doneListeners.delete(fn);
  }

  /** Open the SSE connection; call close() to abort. */
  connect(): void {
    if (this.source) return;
    this.source = this.open();
  }

  close(): void {
    this.finished = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (!this.source) return;
    this.source.close();
    this.source = null;
  }
}

type EvolveListener = (event: EvolveEvent) => void;

/** Minimal surface EvolutionView consumes; EvolveStream satisfies it. */
export interface EvolveStreamLike {
  onEvent(fn: (event: EvolveEvent) => void): () => void;
  onError(fn: (err: unknown) => void): () => void;
  onDone(fn: () => void): () => void;
  /** POST the intent and start consuming the SSE frames. */
  connect(): void;
  close(): void;
}

/**
 * Ticket 04 — POST /api/repos/:id/evolve SSE consumer over fetch.
 *
 * Frames arrive as `event: <name>` + `data: <json>`, separated by blank lines;
 * blank lines and maps the three evolve event names to EvolveEvent. No
 * auto-reconnect: an evolve run is a one-shot server-side computation, and a
 * reconnect would re-run the pipeline.
 */
export class EvolveStream implements EvolveStreamLike {
  private listeners = new Set<EvolveListener>();
  private errorListeners = new Set<(err: unknown) => void>();
  private doneListeners = new Set<() => void>();
  private controller: AbortController | null = null;
  private finished = false;

  constructor(
    // V27-20: the evolve SSE goes through the SAME injected TimedFetch as
    // every other client call (R2 first-byte budget; fetchWithTimeout's
    // AbortSignal merge keeps the connect-time abort working). Previously it
    // used the global fetch and bypassed the R2 budget surface entirely.
    private readonly timedFetch: TimedFetch,
    private readonly baseUrl: string,
    private readonly repoId: string,
    private readonly intent: string,
    private readonly target?: string
  ) {}

  private emit(event: EvolveEvent) {
    this.listeners.forEach((fn) => fn(event));
  }

  private finish() {
    if (this.finished) return;
    this.finished = true;
    this.doneListeners.forEach((fn) => fn());
  }

  async connect(): Promise<void> {
    if (this.controller) return;
    this.controller = new AbortController();
    try {
      const res = await this.fetcher();
      if (!res.ok || !res.body) {
        let detail = '';
        try {
          const body = (await res.json()) as { error?: unknown };
          if (typeof body.error === 'string') detail = `: ${body.error}`;
        } catch {
          // non-JSON body — status only
        }
        throw new Error(`evolveStream failed: ${res.status}${detail}`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        // Frames are separated by a blank line; CRLF is defensive.
        const frames = buffer.split(/\r?\n\r?\n/);
        buffer = frames.pop() ?? '';
        for (const frame of frames) this.consumeFrame(frame);
      }
      const rest = buffer.trim();
      if (rest) this.consumeFrame(rest);
    } catch (err) {
      if (!this.finished) {
        this.errorListeners.forEach((fn) => fn(err));
      }
    } finally {
      this.finish();
    }
  }

  private fetcher(): Promise<Response> {
    return this.timedFetch(`${this.baseUrl}/api/repos/${encodeURIComponent(this.repoId)}/evolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        intent: this.intent,
        ...(this.target ? { target: this.target } : {})
      }),
      signal: this.controller?.signal
    });
  }

  private consumeFrame(frame: string) {
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) return;
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
    } catch {
      return;
    }
    if (event === 'repoqa.evolve.stage' && payload.stage) {
      this.emit({ type: 'stage', payload: payload as unknown as EvolveEvent extends { type: 'stage'; payload: infer P } ? P : never });
    } else if (event === 'repoqa.evolve.done') {
      this.emit({ type: 'done', payload: payload as never });
    } else if (event === 'repoqa.evolve.error') {
      this.emit({ type: 'error', payload: payload as never });
    }
  }

  onEvent(fn: EvolveListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onError(fn: (err: unknown) => void): () => void {
    this.errorListeners.add(fn);
    return () => this.errorListeners.delete(fn);
  }

  onDone(fn: () => void): () => void {
    this.doneListeners.add(fn);
    return () => this.doneListeners.delete(fn);
  }

  close(): void {
    this.finished = true;
    this.controller?.abort();
    this.controller = null;
  }
}

/**
 * Resolve the API base URL. Defaults to same-origin (`''`) so the production
 * build works on any port in single-process mode; the dev server (different
 * origin) pins the API via VITE_REPOQA_API_BASE in apps/repoqa-web/.env.development.
 */
export function resolveBaseUrl(env: Record<string, string | undefined> = import.meta.env ?? {}): string {
  return (env.VITE_REPOQA_API_BASE ?? '').replace(/\/$/, '');
}

// ---------------------------------------------------------------------------
// chat-merge (v0.24.0): 对话式智能体（编排层在 control-plane src/chat/）
// ---------------------------------------------------------------------------

export interface ChatSessionInfo {
  id: string;
  repoId: string;
  title: string;
  createdAt: string;
}

export interface ChatMessageInfo {
  id: number;
  sessionId: string;
  role: 'user' | 'assistant';
  content: string;
  citations: string | null;
}

export interface ChatCitation {
  n: number;
  tool: string;
  args: Record<string, unknown>;
  ms: number;
}

/** CM-04 卡片化 v2：DEPRECATE 下线清单结构化卡片（引擎载荷直供，非模型散文）。 */
export interface ChatPlanItem {
  category: string;
  action: string;
  filePath: string;
  description: string;
}

export interface ChatPlanCard {
  intentType: string;
  target: string;
  riskLevel?: string;
  items: ChatPlanItem[];
}

export interface ChatTurnResult {
  answer: string;
  citations: ChatCitation[];
  planCards?: ChatPlanCard[];
  steps: number;
  fallback: boolean;
}

export interface ChatSendHandlers {
  onDelta: (text: string) => void;
  onRegenerate?: () => void;
  onPlan?: (cards: ChatPlanCard[]) => void;
  /** ADR-0024 — 阶段进度（model/tool/synthesis/retry）。未知事件忽略。 */
  onProgress?: (event: ChatProgressEvent) => void;
  /** ADR-0024 — 慢模型/慢工具提示（只提示，客户端不自动动作）。 */
  onHint?: (event: ChatHintEvent) => void;
}

export class ChatMergeClient {
  constructor(private readonly baseUrl: string, private readonly fetcher: typeof fetch = fetch) {}

  async listSessions(): Promise<ChatSessionInfo[]> {
    const res = await this.fetcher(`${this.baseUrl}/api/chat/sessions`);
    const body = (await res.json()) as { sessions?: ChatSessionInfo[] };
    return body.sessions ?? [];
  }

  async createSession(repoId: string): Promise<ChatSessionInfo> {
    const res = await this.fetcher(`${this.baseUrl}/api/chat/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repoId })
    });
    // v0.27-B R3 (review P1-1): carry the stable code through — a plain Error
    // here silently un-wired the describeError guidance the ticket shipped.
    const body = (await res.json()) as { session?: ChatSessionInfo; error?: string; code?: string };
    if (!res.ok || !body.session)
      throw new ApiError(
        body.error ?? `HTTP ${res.status}`,
        typeof body.code === 'string' ? body.code : undefined,
        res.status
      );
    return body.session;
  }

  /**
   * B9-E — delete a session and all of its messages. Non-2xx carries the
   * server's stable code (chat_session_not_found / chat_session_busy) so the
   * view can render actionable guidance instead of a bare status.
   */
  async deleteSession(sessionId: string): Promise<void> {
    const res = await this.fetcher(
      `${this.baseUrl}/api/chat/sessions/${encodeURIComponent(sessionId)}`,
      { method: 'DELETE' }
    );
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
      throw new ApiError(
        body.error ?? `HTTP ${res.status}`,
        typeof body.code === 'string' ? body.code : undefined,
        res.status
      );
    }
  }

  async messages(sessionId: string): Promise<ChatMessageInfo[]> {
    const res = await this.fetcher(
      `${this.baseUrl}/api/chat/sessions/${encodeURIComponent(sessionId)}/messages`
    );
    // R3 P1-1: a 404 (deleted session) used to fall through as an empty
    // list — the single most common chat_session_not_found path never saw
    // its guidance. Fail loud with the code instead.
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
      throw new ApiError(
        errBody.error ?? `HTTP ${res.status}`,
        typeof errBody.code === 'string' ? errBody.code : undefined,
        res.status
      );
    }
    const body = (await res.json()) as { messages?: ChatMessageInfo[] };
    return body.messages ?? [];
  }

  async switchModel(name: string): Promise<void> {
    const res = await this.fetcher(`${this.baseUrl}/api/chat/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name })
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
      throw new ApiError(
        body.error ?? `HTTP ${res.status}`,
        typeof body.code === 'string' ? body.code : undefined,
        res.status
      );
    }
  }

  async modelInfo(): Promise<{ profiles: string[]; active: string; configured: boolean }> {
    const res = await this.fetcher(`${this.baseUrl}/api/chat/model`);
    return (await res.json()) as { profiles: string[]; active: string; configured: boolean };
  }

  /**
   * SSE chat stream (POST — EventSource cannot send a body; same fetch+
   * ReadableStream pattern as the evolve stream). Resolves with the sanitized
   * final turn from the `done` event.
   */
  async chatSend(
    sessionId: string,
    message: string,
    handlers: ChatSendHandlers,
    /**
     * v1.2.x（R5-05）— 外部中断信号。`fetchWithTimeout` 自带首字节预算控制器，
     * 但它不暴露句柄，调用方无法中止；R2 的 signal 合并逻辑（R2 P2-2）在这里
     * 正好派上用场——外部 signal 与预算 signal 取并集，谁先到谁生效。
     * 服务端 `analysis-stream.ts` 已有 `res.on('close')` 收口，客户端一断，
     * 写入循环即退出（已在途的那一次 LLM 调用仍会跑完，属可接受代价）。
     */
    signal?: AbortSignal
  ): Promise<ChatTurnResult> {
    const res = await this.fetcher(
      `${this.baseUrl}/api/chat/sessions/${encodeURIComponent(sessionId)}/messages`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message }),
        ...(signal ? { signal } : {})
      }
    );
    if (!res.ok || !res.body) {
      // v0.27-B R3: carry the stable `code` through so the UI can render
      // human guidance (describeError) instead of the raw server sentence.
      const body = (await res.json().catch(() => ({}))) as {
        error?: string;
        code?: string;
      };
      throw new ApiError(
        body.error ?? `HTTP ${res.status}`,
        typeof body.code === 'string' ? body.code : undefined,
        res.status
      );
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let done: ChatTurnResult = { answer: '', citations: [], steps: 0, fallback: false };
    let citations: ChatCitation[] = [];
    let planCards: ChatPlanCard[] = [];
    for (;;) {
      const { value, done: streamDone } = await reader.read();
      if (streamDone) break;
      buffer += decoder.decode(value, { stream: true });
      let sep: number;
      while ((sep = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        let event = 'message';
        const dataLines: string[] = [];
        for (const line of frame.split(/\r?\n/)) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length === 0) continue;
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (event === 'delta' && payload.text !== undefined) {
          handlers.onDelta(String(payload.text));
        } else if (event === 'progress' && handlers.onProgress) {
          handlers.onProgress(payload as unknown as ChatProgressEvent);
        } else if (event === 'hint' && handlers.onHint) {
          handlers.onHint(payload as unknown as ChatHintEvent);
        } else if (event === 'heartbeat') {
          // ADR-0024 — 心跳只证明「服务端仍在线」；UI 不消费，也不得落入 error。
        } else if (event === 'regenerate' && handlers.onRegenerate) {
          handlers.onRegenerate();
        } else if (event === 'citations' && Array.isArray(payload.citations)) {
          citations = payload.citations as ChatCitation[];
        } else if (event === 'plan') {
          if (Array.isArray(payload.planCards)) {
            planCards = payload.planCards as ChatPlanCard[];
          }
          handlers.onPlan?.(planCards);
        } else if (event === 'error') {
          // v0.27-B R3: previously this frame was silently dropped — the turn
          // resolved as an empty answer. Fail loud (with code) so ChatView
          // surfaces guidance instead.
          const apiErr = new ApiError(
            String(payload.error ?? 'chat engine failed'),
            typeof payload.code === 'string' ? payload.code : 'chat_run_failed'
          );
          // R3 review P2-1: release the stream explicitly — today the server
          // closes it right after the frame, but a proxy-buffered variant must
          // not leave the socket hanging.
          await reader.cancel().catch(() => {});
          throw apiErr;
        } else if (event === 'done') {
          done = {
            answer: String(payload.answer ?? ''),
            citations: Array.isArray(payload.citations)
              ? (payload.citations as ChatCitation[])
              : citations,
            planCards: Array.isArray(payload.planCards)
              ? (payload.planCards as ChatPlanCard[])
              : planCards,
            steps: Number(payload.steps ?? 0),
            fallback: Boolean(payload.fallback)
          };
        }
      }
    }
    return done;
  }
}
