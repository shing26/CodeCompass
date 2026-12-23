import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RepoQAClient } from '../client/RepoQAClient';
import type {
  ArchitectureDeltaImpactedApi,
  ArchitectureDeltaReport,
  ArchitectureDeltaSymbol,
  GateRunRow,
  LlmRuntimeMode,
  Repo,
  RepoDashboard,
  ScanResult
} from '../types';
import { ScenarioGuide } from './ScenarioGuide';
import { Badge, riskTone } from './ui/Badge';
import { statusLabel } from '../client/statusLabel';

interface CiGateViewProps {
  repo: Repo | null;
  dashboard: RepoDashboard | null;
  /** v0.26-B ticket 02 — 三段化的②「运行并记录」与③「门禁运行史」依赖它；
   * 不传 client 时两段隐藏，现状区（含 Issue 31 既有断言）零影响。 */
  client?: Pick<RepoQAClient, 'runGate' | 'listGateRuns'> &
    Partial<Pick<RepoQAClient, 'getArchitectureDelta' | 'getScan'>>;
  /** v0.26-B ticket 03 — 影响树节点点击 → Inspector openFile（票 11 navSeq
   * 契约已保证窄屏抽屉复点同文件可开，这里零新机制）。 */
  onNavigate?: (file: string, line: number) => void;
  /** 变更审计底部双入口：跳到 Diff 影响面 / 代码体检。 */
  onOpenDelta?: () => void;
  onOpenScan?: () => void;
  /** 右栏规则与证据操作，复用 TopBar 的上下文复制与 HTML 导出。 */
  onCopyAgentContext?: () => void | Promise<void>;
  onExportHtml?: () => void | Promise<void>;
  /** 运行时 LLM 模式：none 时才展示离线模式说明，不把已配模型说成离线。 */
  llmMode?: LlmRuntimeMode;
}

/** 运行史每页行数（limit/offset 契约同 /api/events 先例）。 */
const HISTORY_PAGE_SIZE = 20;

function formatNumber(value: number): string {
  return value.toLocaleString('en-US');
}

/** Q12：hash+dirty 是独立物理流——dirty 判定只看流标记后缀。 */
function isDirtyRun(run: GateRunRow): boolean {
  return run.commit.endsWith('+dirty');
}

/** 流标记的展示形态：完整 hash 截 7 位；unversioned 原样；+dirty 拆给徽章。 */
function commitLabel(commit: string): string {
  if (commit === 'unversioned') return commit;
  const hash = commit.replace(/\+dirty$/, '');
  return hash.slice(0, 7);
}

// v0.30 票 04：B03 色族语义不变（HIGH 红 / MEDIUM 橙 / LOW 灰），形态收进 Badge。
// v1.2 票 04②（V27-6）：映射提公共（ui/Badge::riskTone），delta 视图共用同一权威。

// v1.2 票 04③（V27-7）— 历史行影响树的 DOM 渲染上限：analysis 端的 run 落库
// 不受 maxAffectedRoutes 截断，超大 run 展开即全量进 DOM（本轮 200+ 路实测卡顿
// 风险面）。渲染只取前 IMPACT_TREE_LIMIT 条 + 尾行计数——数据与导出不受影响。
const IMPACT_TREE_LIMIT = 50;

/** v1.2.x（R4-16）— 运行史时间戳本地化：修前直出 ISO UTC
 * （2026-09-30T18:25:07.633Z），本地读者需心算换算；完整 ISO 留 title。 */
function fmtRunTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

/**
 * v1.2.x（Round5）— 一次运行里被**弃权**（判不了、不是判过）的规则。
 *
 * `policy.skipped` 是 v1.2.x 新增的服务端字段，存在 gate run 的 payload 里。
 * 这里做防御式解析：老运行没有这个字段时返回空数组，不影响渲染。
 */
interface GateSkip {
  rule: string;
  reason: string;
  detail?: string;
}

function gateSkipsOf(run: GateRunRow): GateSkip[] {
  const payload = run.payload as { skippedRules?: unknown } | undefined;
  const raw = payload?.skippedRules;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is GateSkip =>
      Boolean(item) &&
      typeof (item as GateSkip).rule === 'string' &&
      typeof (item as GateSkip).reason === 'string'
  );
}

function isImpactedApi(value: unknown): value is ArchitectureDeltaImpactedApi {
  const api = value as Partial<ArchitectureDeltaImpactedApi> | null;
  const symbol = api?.routeSymbol as Partial<ArchitectureDeltaSymbol> | undefined;
  return (
    !!api &&
    !!symbol &&
    typeof symbol.file === 'string' &&
    typeof symbol.name === 'string' &&
    // review P1-1：叶子元素逐类型把关——{symbol} 直接把数组元素当 React child
    // 渲染，blob 里混进对象元素就是「Objects are not valid as a React child」
    // 整树卸载（全仓无 ErrorBoundary），比崩一行严重一级。
    typeof symbol.lineStart === 'number' &&
    Number.isFinite(symbol.lineStart) &&
    Array.isArray(api.affectedBySymbols) &&
    api.affectedBySymbols.every((s) => typeof s === 'string') &&
    (api.riskLevel === 'HIGH' || api.riskLevel === 'MEDIUM' || api.riskLevel === 'LOW')
  );
}

/** 防御式解析 payload_json 的 impactedApis（blob 是掩码后的历史快照，形状不
 * 保证——坏条目逐个丢弃而非整行报错，Q10/票 03「payload 直出、不加结构化列」）。 */
function parseImpactedApis(payload: unknown): ArchitectureDeltaImpactedApi[] | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const raw = (payload as { impactedApis?: unknown }).impactedApis;
  if (!Array.isArray(raw)) return null;
  const apis = raw.filter(isImpactedApi);
  return apis;
}

/** 与 ArchitectureDeltaView 同族的符号标签（routeSymbol 带 file/lineStart 才
 * 有导航坐标；affectedBySymbols 是纯名字文本，零后端下只作呈现）。 */
function symbolLabel(symbol: ArchitectureDeltaSymbol): string {
  const parent = symbol.parentType ? `${symbol.parentType}.` : '';
  return `${parent}${symbol.name}${symbol.displayPath ? ` ${symbol.displayPath}` : ''} @ ${symbol.file}:${symbol.lineStart}`;
}

async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand('copy');
  textarea.remove();
}

/**
 * Issue 29 workbench panel: CI gate policy knobs plus the generated
 * `codecompass pr-summary` command. The panel never fabricates a gate verdict;
 * it only composes policy and reflects the current indexed baseline.
 *
 * v0.26-B ticket 02 (ADR-0017) — 视图纵向三段：①现状区（基线+命令复制，保持
 * Issue 29 原样）→ ②「运行并记录」（策略旋钮同时作为 runGate 入参，服务器跑
 * 门禁并落库）→ ③「门禁运行史」（newest-first 分页表；PASS 绿/FAIL 红/dirty
 * 徽章；行尾迷你趋势 div 条按受影响路数定宽，不引图表库；error 行首行人话常显
 * + detail 折叠，票 14 的 delta-error-detail 同款交互）。
 */
export function CiGateView({
  repo,
  dashboard,
  client,
  onNavigate,
  onOpenDelta,
  onOpenScan,
  onCopyAgentContext,
  onExportHtml,
  llmMode
}: CiGateViewProps) {
  const [base, setBase] = useState('origin/main');
  const [head, setHead] = useState('HEAD');
  const [maxRoutes, setMaxRoutes] = useState(10);
  const [failOnBreak, setFailOnBreak] = useState(true);
  const [failOnAuthImpact, setFailOnAuthImpact] = useState(false);
  const [copied, setCopied] = useState(false);
  const [reportCopied, setReportCopied] = useState(false);
  const [delta, setDelta] = useState<ArchitectureDeltaReport | null>(null);
  const [deltaError, setDeltaError] = useState<string | null>(null);
  const [scan, setScan] = useState<ScanResult | null>(null);
  const [auditAttempt, setAuditAttempt] = useState(0);

  // ②③ 段状态（ticket 02）。runs/total 单一状态对象：prepend/append 原子写，
  // 去重命中与 total 自增不会拆成两个 setState（双轴 review b）。
  const [history, setHistory] = useState<{ runs: GateRunRow[]; total: number }>({
    runs: [],
    total: 0
  });
  const [running, setRunning] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  // B03：影响树行展开态（多行可同开；id 是 gate_runs 全表自增主键的字符串，
  // 跨库不重号，但切库仍清空——旧库 id 的展开态对新列表无意义）。
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  // 切库竞态防线：in-flight 的 listGateRuns / runGate 出口回来后若已换请求代次
  // 则整包丢弃（与票 11 navSeq 同族的「动作信号作废旧响应」模式；代次快照同时
  // 被 handleRun 的两条出口引用，见 review a）。
  const historySeq = useRef(0);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  useEffect(() => {
    if (!reportCopied) return;
    const timer = window.setTimeout(() => setReportCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [reportCopied]);

  // R3-Bug-02 — same default-base fix as ArchitectureDeltaView: prefer the
  // working tree's default branch over the hardcoded origin/main.
  useEffect(() => {
    if (repo?.defaultBranch) setBase(repo.defaultBranch);
  }, [repo?.id, repo?.defaultBranch]);

  // 变更审计摘要：复用只读的差异分析接口，不动后端也不落库。
  // 测试注入的窄 client 没有该方法时保持空态，不发请求。
  useEffect(() => {
    if (!repo || repo.status !== 'ready' || !client || typeof client.getArchitectureDelta !== 'function') {
      setDelta(null);
      setDeltaError(null);
      return;
    }
    const activeClient = client;
    if (!base.trim() || !head.trim()) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void activeClient
        .getArchitectureDelta!(repo.id, base.trim(), head.trim())
        .then((result) => {
          if (cancelled) return;
          setDelta(result ?? null);
          setDeltaError(null);
        })
        .catch((err) => {
          if (cancelled) return;
          setDelta(null);
          setDeltaError(err instanceof Error ? err.message : String(err));
        });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [repo?.id, repo?.status, base, head, client, auditAttempt]);

  // 右栏代码体检摘要：getScan 可选，未注入时五行为 —。
  useEffect(() => {
    if (!repo || repo.status !== 'ready' || !client || typeof client.getScan !== 'function') {
      setScan(null);
      return;
    }
    const activeClient = client;
    let cancelled = false;
    void activeClient
      .getScan!(repo.id)
      .then((result) => {
        if (!cancelled) setScan(result ?? null);
      })
      .catch(() => {
        if (!cancelled) setScan(null);
      });
    return () => {
      cancelled = true;
    };
  }, [repo?.id, repo?.status, client, auditAttempt]);

  const loadHistory = useCallback(
    async (repoId: string, offset: number) => {
      if (!client) return;
      const seq = ++historySeq.current;
      const append = offset > 0;
      if (append) setLoadingMore(true);
      else setHistoryLoading(true);
      try {
        const page = await client.listGateRuns(repoId, { limit: HISTORY_PAGE_SIZE, offset });
        if (seq !== historySeq.current) return;
        setHistory((h) => {
          if (!append) return { runs: page.runs, total: page.total };
          // append 也按 id 去重：翻页间隙服务端落了新行会让 offset 窗口平移，
          // 不去重会产生 React 重复 key（双轴 review b 附带）。
          const seen = new Set(h.runs.map((r) => r.id));
          return { runs: [...h.runs, ...page.runs.filter((r) => !seen.has(r.id))], total: page.total };
        });
        setHistoryError(null);
      } catch (err) {
        if (seq !== historySeq.current) return;
        setHistoryError(err instanceof Error ? err.message : String(err));
      } finally {
        // 标志无条件复位自己的类型：陈旧响应滞留时最坏是转圈提前消失，
        // 好过永挂（双轴 review c）。
        if (append) setLoadingMore(false);
        else setHistoryLoading(false);
      }
    },
    [client]
  );

  // 切库换源：repo.id 变化即重置到第一页，旧库数据不残留（验收「不串数据」）。
  useEffect(() => {
    setHistory({ runs: [], total: 0 });
    setHistoryError(null);
    setExpandedIds(new Set());
    if (repo && client) {
      void loadHistory(repo.id, 0);
    } else {
      historySeq.current += 1; // 作废旧库 in-flight 响应
    }
  }, [repo?.id, client, loadHistory]);

  const toggleExpand = (id: string) =>
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const command = useMemo(() => {
    const parts = ['npx codecompass pr-summary', base, head];
    if (repo?.localPath) parts.push(`"${repo.localPath}"`);
    parts.push(`--max-affected-routes ${maxRoutes}`);
    if (failOnBreak) parts.push('--fail-on-break');
    if (failOnAuthImpact) parts.push('--fail-on-auth-impact');
    return parts.join(' ');
  }, [base, failOnAuthImpact, failOnBreak, head, maxRoutes, repo?.localPath]);

  const handleCopy = async () => {
    await copyText(command);
    setCopied(true);
  };

  // Ticket 14 (QA-05) 同源守卫：idle/indexing/error 仓无可用 git 引用，
  // 跑了也只会得到人话 400——直接禁掉并给同一引导文案。
  const repoNotReady = repo !== null && repo.status !== 'ready';
  const notReadyHint = '该仓库尚未索引完成或无可用 Git 引用，请先在「更多操作」重建索引。';
  const canRun =
    !running && !repoNotReady && repo !== null && client !== undefined &&
    base.trim() !== '' && head.trim() !== '';

  const handleRun = async () => {
    if (!repo || !client || running || !canRun) return;
    setRunning(true);
    // P1 修复（双轴 review a）：seq 守卫此前只包住 loadHistory，runGate 的两条
    // 出口拿点击时的旧闭包写共享状态——切库后 A 库的 echo 会被 prepend 进 B 库，
    // 且失败出口的「陈旧重拉」会签发新代次把 B 库的正确响应作废（确定性击穿）。
    // 现在两条出口都以「点击时快照」为准：代次已变 → 整包作废，交给切库 effect
    // 的第一页拉取收尾。running 是动作局部标志，与库无关，仍无条件复位。
    const seqAtRun = historySeq.current;
    const runRepoId = repo.id;
    try {
      // 策略旋钮升级为 runGate 入参（不止进复制命令串）；服务器把 options
      // 快照落库，回放不回读当前配置（ADR-0017 / Q12）。
      const run = await client.runGate(runRepoId, base.trim(), head.trim(), {
        maxAffectedRoutes: maxRoutes,
        failOnBreak,
        failOnAuthImpact
      });
      if (seqAtRun !== historySeq.current) return; // 已切库——echo 整包作废
      // 成功：POST 回显的就是落库行（服务端按 runId 回读），直接置顶，
      // 免去整表重拉——新行立刻出现在历史表顶部。runs/total 原子写（review b）。
      setHistory((h) =>
        h.runs.some((r) => r.id === run.id) ? h : { runs: [run, ...h.runs], total: h.total + 1 }
      );
      setHistoryError(null);
      setAuditAttempt((n) => n + 1);
    } catch (err) {
      if (seqAtRun !== historySeq.current) return; // 已切库——不在旧库名下发陈旧请求
      // 400（票 14）：失败行已由服务端落库——重拉历史让「表内 error 行」
      // （首行人话 + 折叠原始输出）出现在运行史里。先落一条 historyError
      // 防「落库也没成功」的极端场景错误静默蒸发（review d 尾巴）；重拉
      // 成功即被 loadHistory 清掉。纯网络失败则经同一次重拉以 historyError 显形。
      setHistoryError(err instanceof Error ? err.message : String(err));
      await loadHistory(runRepoId, 0);
    } finally {
      setRunning(false);
    }
  };

  // 趋势条归一化标尺：dirty 行默认从趋势条过滤（Q12 裁定）——不占标尺、不画条。
  const trendMax = useMemo(() => {
    let max = 0;
    for (const run of history.runs) {
      if (isDirtyRun(run)) continue;
      if (run.routesCount > max) max = run.routesCount;
    }
    return max;
  }, [history.runs]);

  const highRiskCount = delta
    ? delta.impactedApis.filter((api) => api.riskLevel === 'HIGH').length
    : 0;
  const needsReview = Boolean(delta && (delta.brokenEdges.length > 0 || highRiskCount > 0));
  const scanTotal = (id: string): string => {
    if (!scan) return '—';
    return formatNumber(scan.buckets.find((bucket) => bucket.id === id)?.total ?? 0);
  };
  const topChain = dashboard?.topApis?.[0] ?? null;
  const latestRun = history.runs[0] ?? null;
  const firstAdded = delta?.addedRoutes[0] ?? null;
  const firstImpacted = delta?.impactedApis[0] ?? null;

  const buildReportText = (): string => {
    const lines = [
      `# 变更审计 · ${repo?.name ?? ''}`,
      '',
      `- 基线引用：${base}`,
      `- 待审引用：${head}`
    ];
    if (delta) {
      lines.push(
        `- 新增接口：${delta.addedRoutes.length}`,
        `- 移除接口：${delta.removedRoutes.length}`,
        `- 断裂边：${delta.brokenEdges.length}`,
        `- 受影响 API：${delta.impactedApis.length}`,
        `- 高风险受影响 API：${highRiskCount}`
      );
    }
    return lines.join('\n');
  };

  const handleCopyReport = async () => {
    await copyText(buildReportText());
    setReportCopied(true);
  };

  if (!repo) {
    return (
      <div data-testid="ci-gate-empty" className="flex flex-1 items-center justify-center p-8">
        <p className="text-sm text-muted">选择一个仓库后配置 CI 门禁策略。</p>
      </div>
    );
  }

  return (
    <div data-testid="ci-gate" className="workbench-grid flex-1 overflow-y-auto">
      <div className="flex min-h-full w-full items-start">
        <div className="min-w-0 flex-1 space-y-2 px-4 py-2.5">
          <header className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="whitespace-nowrap text-lg font-semibold text-ink">变更审计</h2>
              <p className="mt-0.5 truncate text-xs text-muted">
                {repo.name} · 合并前门禁复核
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Badge tone="accent">规则已加载</Badge>
              <button
                type="button"
                data-testid="copy-report"
                onClick={() => void handleCopyReport()}
                className={`h-8 shrink-0 rounded-md border px-3 text-xs font-medium transition-colors ${
                  reportCopied
                    ? 'border-success/40 bg-success/10 text-success'
                    : 'border-line bg-surface text-ink hover:border-accent hover:text-accent'
                }`}
              >
                {reportCopied ? '已复制' : '复制报告'}
              </button>
            </div>
          </header>

          <section className="flex items-end gap-2">
            <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-muted">
              基线引用
              <input
                data-testid="ci-base"
                value={base}
                onChange={(e) => setBase(e.target.value)}
                className="h-8 w-full rounded-md border border-line bg-surface px-3 font-mono text-xs text-ink outline-none focus:border-accent"
              />
            </label>
            <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-muted">
              待审引用
              <input
                data-testid="ci-head"
                value={head}
                onChange={(e) => setHead(e.target.value)}
                className="h-8 w-full rounded-md border border-line bg-surface px-3 font-mono text-xs text-ink outline-none focus:border-accent"
              />
            </label>
            {client && (
              <button
                type="button"
                data-testid="gate-run"
                onClick={handleRun}
                disabled={!canRun}
                title={repoNotReady ? notReadyHint : undefined}
                className="h-8 shrink-0 rounded-md bg-accent px-5 text-xs font-semibold text-on-accent hover:bg-accent/90 disabled:opacity-50"
              >
                {running ? '执行中…' : '运行审计'}
              </button>
            )}
          </section>
          {repoNotReady && (
            <p data-testid="gate-not-ready-hint" className="text-xs text-warning">
              {notReadyHint}
            </p>
          )}
          {deltaError && !delta && (
            <p data-testid="audit-delta-error" className="text-xs text-muted">
              差异摘要暂不可用：{deltaError}
            </p>
          )}

          {needsReview && delta && (
            <section
              data-testid="audit-review-banner"
              className="flex items-center gap-3 rounded-lg border border-warning/50 bg-warning/10 px-3 py-2 text-xs"
            >
              <span className="shrink-0 rounded-full bg-warning/20 px-2.5 py-1 font-semibold text-warning">
                需复核
              </span>
              <div className="min-w-0">
                <p className="font-medium text-ink">
                  {delta.brokenEdges.length} 条断边、{highRiskCount} 个高风险受影响 API，合并前先复核调用方。
                </p>
                <p className="mt-0.5 text-muted">
                  新增接口 {delta.addedRoutes.length} · 移除接口 {delta.removedRoutes.length} · 受影响 API 共{' '}
                  {delta.impactedApis.length}
                </p>
              </div>
            </section>
          )}

          <section className="grid grid-cols-2 gap-2.5 sm:grid-cols-4" data-testid="audit-metrics">
            <span data-testid="audit-added" className="rounded-lg border border-line bg-surface px-3 py-2">
              <span className="block text-lg font-semibold leading-tight text-success">
                {delta ? delta.addedRoutes.length : '—'}
              </span>
              <span className="text-xs text-muted">新增接口</span>
            </span>
            <span data-testid="audit-removed" className="rounded-lg border border-line bg-surface px-3 py-2">
              <span className="block text-lg font-semibold leading-tight text-danger">
                {delta ? delta.removedRoutes.length : '—'}
              </span>
              <span className="text-xs text-muted">移除接口</span>
            </span>
            <span data-testid="audit-broken" className="rounded-lg border border-line bg-surface px-3 py-2">
              <span className="block text-lg font-semibold leading-tight text-warning">
                {delta ? delta.brokenEdges.length : '—'}
              </span>
              <span className="text-xs text-muted">断裂边</span>
            </span>
            <span data-testid="audit-impact" className="rounded-lg border border-line bg-surface px-3 py-2">
              <span className="block text-lg font-semibold leading-tight text-accent">
                {delta ? delta.impactedApis.length : '—'}
              </span>
              <span className="text-xs text-muted">受影响 API</span>
            </span>
          </section>

          {delta && delta.addedRoutes.length > 0 && (
            <section
              data-testid="audit-added-card"
              className="rounded-lg border border-line bg-surface px-3 py-2"
            >
              <h3 className="mb-1 text-sm font-semibold text-success">新增路由</h3>
              <ul className="space-y-0.5 font-mono text-xs">
                {delta.addedRoutes.map((route) => (
                  <li key={`${route.file}:${route.lineStart}:${route.name}`}>
                    <span className="mr-2 text-success">+</span>
                    <button
                      type="button"
                      onClick={() => onNavigate?.(route.file, route.lineStart)}
                      className="text-left text-ink hover:text-accent"
                      title={`${route.file}:${route.lineStart}`}
                    >
                      {symbolLabel(route)}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {delta && delta.brokenEdges.length > 0 && (
            <section
              data-testid="audit-broken-card"
              className="rounded-lg border border-warning/40 bg-warning/5 px-3 py-2"
            >
              <div className="mb-1 flex items-center gap-2">
                <h3 className="text-sm font-semibold text-warning">断边</h3>
                <Badge tone="warning">{delta.brokenEdges.length} 条</Badge>
              </div>
              <ul className="space-y-0.5 font-mono text-xs">
                {delta.brokenEdges.map((edge, index) => {
                  const edgeText = `调用方 ${edge.from.file}:${edge.from.line} ${edge.from.method} → 被调用方 ${edge.to.file}:${edge.to.line} ${edge.to.method}`;
                  return (
                    <li key={index} className="flex min-w-0 items-center gap-1 text-ink">
                      <span className="shrink-0 text-warning">~</span>
                      <span className="min-w-0 truncate" title={edgeText}>
                        {edgeText}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {delta && delta.impactedApis.length > 0 && (
            <section
              data-testid="audit-impact-card"
              className="rounded-lg border border-accent/30 bg-accent/5 px-3 py-2"
            >
              <h3 className="mb-1 text-sm font-semibold text-accent">受影响 API</h3>
              <ul className="space-y-0.5 font-mono text-xs">
                {delta.impactedApis.map((api) => (
                  <li
                    key={`${api.routeSymbol.file}:${api.routeSymbol.lineStart}:${api.routeSymbol.name}`}
                    className="flex min-w-0 items-center gap-2"
                  >
                    <span className="shrink-0">
                      <Badge tone={riskTone(api.riskLevel)}>{statusLabel(api.riskLevel)}</Badge>
                    </span>
                    <button
                      type="button"
                      onClick={() => onNavigate?.(api.routeSymbol.file, api.routeSymbol.lineStart)}
                      className="min-w-0 truncate text-left text-ink hover:text-accent"
                      title={`${api.routeSymbol.file}:${api.routeSymbol.lineStart}`}
                    >
                      {symbolLabel(api.routeSymbol)}
                    </button>
                    <span className="min-w-0 truncate text-muted">
                      ({api.affectedBySymbols.join(', ')})
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {topChain && (
            <section
              data-testid="audit-current-chain"
              className="flex items-center justify-between gap-2 rounded-lg border border-line bg-surface px-3 py-2"
            >
              <div className="min-w-0">
                <p className="text-micro text-muted">
                  当前链路 · 步骤 1/{Math.max(topChain.hops.length, 1)}
                </p>
                <p className="truncate text-xs font-semibold text-ink">
                  {topChain.hops.length > 0 ? topChain.hops.join(' → ') : topChain.name}
                </p>
              </div>
              <Badge tone="success">✓ 已验证</Badge>
            </section>
          )}

          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="audit-open-delta"
              onClick={onOpenDelta}
              disabled={!onOpenDelta}
              className="rounded-md border border-line bg-surface px-3 py-1.5 text-xs font-medium text-accent hover:border-accent disabled:opacity-50"
            >
              查看 Diff 影响面 →
            </button>
            <button
              type="button"
              data-testid="audit-open-scan"
              onClick={onOpenScan}
              disabled={!onOpenScan}
              className="rounded-md border border-line bg-surface px-3 py-1.5 text-xs font-medium text-ink hover:border-accent hover:text-accent disabled:opacity-50"
            >
              查看代码体检 →
            </button>
          </div>

          {llmMode === 'none' && (
            <p
              data-testid="audit-offline-note"
              className="rounded-md border border-warning/40 bg-warning/10 px-3 py-1.5 text-xs text-warning"
            >
              离线模式：调用链与符号索引由确定性代码分析生成，不依赖 LLM / API Key。
            </p>
          )}

          <h3 className="pt-1 text-xs font-semibold uppercase tracking-wide text-muted">
            门禁策略与运行史
          </h3>

        <section className="rounded-md border border-line bg-surface p-3">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">
            门禁策略
          </h3>
          <ScenarioGuide
            className="mb-3"
            steps={[
              '① 配置基线：选定待审引用与门禁策略（鉴权影响、断链判定）',
              '② 本地自查：点击运行，门禁结果落进本机运行史，可逐行回看影响树',
              '③ 对接流水线：复制预置命令进 CI/CD，越界改动在合并前被拦下'
            ]}
          />
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-xs text-muted">
              影响路由阈值
              <input
                data-testid="ci-max-routes"
                type="number"
                min={1}
                value={maxRoutes}
                onChange={(e) => setMaxRoutes(Number(e.target.value) || 1)}
                className="h-8 rounded-md border border-line bg-surface px-2 text-sm text-ink outline-none focus:border-accent"
              />
            </label>
            <label className="flex items-center gap-2 text-xs text-muted">
              <input
                data-testid="ci-fail-on-break"
                type="checkbox"
                checked={failOnBreak}
                onChange={(e) => setFailOnBreak(e.target.checked)}
                className="h-4 w-4 accent-[rgb(var(--color-accent))]"
              />
              断链检测
            </label>
            <label className="flex items-center gap-2 text-xs text-muted">
              <input
                data-testid="ci-fail-on-auth-impact"
                type="checkbox"
                checked={failOnAuthImpact}
                onChange={(e) => setFailOnAuthImpact(e.target.checked)}
                className="h-4 w-4 accent-[rgb(var(--color-accent))]"
              />
              未鉴权敏感链路
            </label>
          </div>
        </section>

        <section className="rounded-md border border-line bg-surface p-3">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">基线</h3>
          <div data-testid="ci-baseline" className="flex flex-wrap gap-2">
            <span className="rounded-md border border-line bg-subtle px-2 py-1 text-xs text-muted">
              {dashboard ? `${formatNumber(dashboard.scale.routes)} 接口` : '—'}
            </span>
            <span className="rounded-md border border-line bg-subtle px-2 py-1 text-xs text-muted">
              {dashboard ? `${formatNumber(dashboard.topApis.length)} Top APIs` : '—'}
            </span>
            <span className="rounded-md border border-line bg-subtle px-2 py-1 text-xs text-muted">
              {dashboard ? `${formatNumber(dashboard.scale.files)} 文件` : '—'}
            </span>
          </div>
        </section>

        <section className="rounded-md border border-line bg-surface p-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">命令</h3>
            <button
              type="button"
              data-testid="copy-ci-command"
              onClick={handleCopy}
              className={`shrink-0 rounded-md border px-3 py-1 text-xs font-medium transition-colors ${
                copied
                  ? 'border-success/40 bg-success/10 text-success'
                  : 'border-line bg-surface text-muted hover:border-accent hover:text-accent'
              }`}
            >
              {copied ? '已复制' : '复制 CI 命令'}
            </button>
          </div>
          <pre
            data-testid="ci-command"
            className="overflow-x-auto rounded-md border border-line bg-code px-3 py-2 font-mono text-xs leading-relaxed text-ink"
          >
            {command}
          </pre>
        </section>

        {client && (
          <section className="rounded-md border border-line bg-surface p-3">
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">
              门禁运行史
            </h3>
            {historyError && (
              <p data-testid="gate-history-error" className="mb-2 text-xs text-danger">
                {historyError}
              </p>
            )}
            {historyLoading && (
              <p data-testid="gate-history-loading" className="text-xs text-muted">
                加载运行史…
              </p>
            )}
            {!historyLoading && history.runs.length === 0 && !historyError && (
              <p data-testid="gate-history-empty" className="text-xs text-muted">
                还没有跑过的门禁。配好策略点「运行并记录」，这里会留下每台机器上的执行史。
              </p>
            )}
            {history.runs.length > 0 && (
              <ul data-testid="gate-run-list" className="divide-y divide-line">
                {history.runs.map((run) => {
                  const dirty = isDirtyRun(run);
                  const pct =
                    trendMax > 0 && !dirty
                      ? Math.max(Math.round((run.routesCount / trendMax) * 100), run.routesCount > 0 ? 8 : 0)
                      : 0;
                  // B03：error 行落库无 payload、PASS 零影响行 impactedApis 为空
                  // ——两者都不给展开控件（降级态即「不可展开」，不猜别流数据）。
                  const impacted = parseImpactedApis(run.payload);
                  const canExpand = impacted !== null && impacted.length > 0;
                  const expanded = canExpand && expandedIds.has(run.id);
                  return (
                    <li
                      key={run.id}
                      data-testid="gate-run-row"
                      // v1.2.x（R4-8）— 整行可点展开：修前只有行内「展开影响树」
                      // 小按钮可点，行本身是死区——「可逐行回看影响树」的承诺在
                      // 用户的直觉入口（点行）上落空。行内按钮 stopPropagation 避免
                      // 双切换。
                      onClick={() => toggleExpand(run.id)}
                      className="flex cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 py-2 text-xs hover:bg-subtle"
                    >
                      <Badge
                        data-testid="gate-run-status"
                        tone={run.status === 'PASS' ? 'success' : 'danger'}
                      >
                        {statusLabel(run.status)}
                      </Badge>
                      {dirty && (
                        <Badge data-testid="gate-run-dirty" tone="warning">
                          未提交改动
                        </Badge>
                      )}
                      <span className="shrink-0 font-mono text-xs text-muted">
                        {commitLabel(run.commit)}
                      </span>
                      <span data-testid="gate-run-refs" className="min-w-0 truncate font-mono text-xs text-ink">
                        {run.base} → {run.head}
                      </span>
                      <span className="shrink-0 text-muted">
                        路 {run.routesCount}
                      </span>
                      {run.violationsCount > 0 && (
                        <span data-testid="gate-run-violations" className="shrink-0 text-danger">
                          违规 {run.violationsCount}
                        </span>
                      )}
                      {/* v1.2.x（Round5）— 有规则被弃权时明说。没这一条，一次因为
                          「静态图不足以判定」而 PASS 的运行看起来和「全部通过」一模一样。 */}
                      {gateSkipsOf(run).length > 0 && (
                        <span
                          data-testid="gate-run-skipped"
                          className="shrink-0 text-warning"
                          title={gateSkipsOf(run)
                            .map((s) => `${s.rule}：${s.reason}${s.detail ? `（${s.detail}）` : ''}`)
                            .join('\n')}
                        >
                          弃权 {gateSkipsOf(run).length} 条规则
                        </span>
                      )}
                      <span className="shrink-0 text-muted" title={run.createdAt}>{fmtRunTime(run.createdAt)}</span>
                      {canExpand && (
                        <button
                          type="button"
                          data-testid="gate-tree-toggle"
                          aria-expanded={expanded}
                          onClick={(e) => {
                            e.stopPropagation(); // 行本身也可点（v1.2.x R4-8）——避免双切换
                            toggleExpand(run.id);
                          }}
                          className="shrink-0 rounded-md border border-line bg-subtle px-2 py-0.5 text-xs text-muted hover:border-accent hover:text-accent"
                        >
                          {expanded ? '收起影响树' : '展开影响树'}
                        </button>
                      )}
                      {!dirty && (
                        <div
                          role="progressbar"
                          aria-label="受影响路数"
                          aria-valuemin={0}
                          aria-valuemax={trendMax || run.routesCount}
                          aria-valuenow={run.routesCount}
                          className="ml-auto h-1.5 w-16 shrink-0 overflow-hidden rounded-full bg-subtle"
                        >
                          <div
                            data-testid="gate-trend-bar"
                            className={`h-full rounded-full ${
                              run.status === 'PASS' ? 'bg-success' : 'bg-danger'
                            }`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      )}
                      {expanded && impacted && (
                        <ul data-testid="gate-impact-tree" className="w-full space-y-1 pt-1">
                          {impacted.slice(0, IMPACT_TREE_LIMIT).map((api) => (
                            <li
                              key={`${api.routeSymbol.file}:${api.routeSymbol.lineStart}:${api.routeSymbol.parentType ?? ''}.${api.routeSymbol.name}`}
                              data-testid="gate-impact-branch"
                            >
                              <div className="flex items-center gap-2">
                                <Badge
                                  data-testid="gate-risk-badge"
                                  tone={riskTone(api.riskLevel)}
                                >
                                  {statusLabel(api.riskLevel)}
                                </Badge>
                                {/* 第一层带 file/lineStart → 可导航；第二层是纯名字文本 */}
                                <button
                                  type="button"
                                  data-testid="gate-impact-node"
                                  onClick={() => onNavigate?.(api.routeSymbol.file, api.routeSymbol.lineStart)}
                                  className="min-w-0 truncate text-left font-mono text-xs text-ink hover:text-accent"
                                >
                                  {symbolLabel(api.routeSymbol)}
                                </button>
                              </div>
                              {/* 零受影响符号（如 LOW 单因）时不挂空 ul——否则
                                分支下留一截孤立 border-l 残根（review P2-6）。 */}
                              {api.affectedBySymbols.length > 0 && (
                                <ul className="ml-6 border-l border-line pl-3">
                                  {api.affectedBySymbols.map((symbol) => (
                                    <li
                                      key={symbol}
                                      data-testid="gate-impact-leaf"
                                      className="truncate font-mono text-micro text-muted"
                                      title={symbol}
                                    >
                                      {symbol}
                                    </li>
                                  ))}
                                </ul>
                              )}
                            </li>
                          ))}
                          {/* v1.2 票 04③（V27-7）— 截断尾行：分母可见，不静默丢。 */}
                          {impacted.length > IMPACT_TREE_LIMIT && (
                            <li
                              data-testid="gate-impact-more"
                              className="pt-0.5 font-mono text-micro text-muted"
                            >
                              …其余 {impacted.length - IMPACT_TREE_LIMIT} 条未展开（共{' '}
                              {impacted.length} 条受影响路）
                            </li>
                          )}
                        </ul>
                      )}
                      {run.error && (
                        <div className="w-full text-danger" data-testid="gate-run-error">
                          <p>{run.error}</p>
                          {run.detail && run.detail !== run.error && (
                            <details className="mt-1" data-testid="gate-run-error-detail">
                              <summary className="cursor-pointer select-none text-muted">
                                原始输出
                              </summary>
                              <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded-md border border-line bg-code px-2 py-1 font-mono text-xs text-muted">
                                {run.detail}
                              </pre>
                            </details>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {history.runs.length > 0 && history.runs.length < history.total && (
              <button
                type="button"
                data-testid="gate-history-more"
                onClick={() => void loadHistory(repo.id, history.runs.length)}
                disabled={loadingMore || historyLoading}
                className="mt-2 w-full rounded-md border border-line bg-subtle px-3 py-1.5 text-xs text-muted hover:border-accent hover:text-accent disabled:opacity-50"
              >
                {loadingMore ? '加载中…' : `加载更多（${history.runs.length} / ${history.total}）`}
              </button>
            )}
          </section>
        )}
        </div>

        <aside className="w-[336px] shrink-0 space-y-4 border-l border-line px-4 py-4">
          <div>
            <h3 className="text-sm font-semibold text-ink">规则与证据</h3>
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <Badge tone="accent">规则已加载</Badge>
              <Badge tone="success">● 纯本地确定性</Badge>
            </div>
          </div>

          <div className="text-xs">
            <div className="flex items-center gap-2">
              <span className="text-micro text-muted">COMMIT</span>
              <span className="font-mono text-ink">
                {latestRun ? commitLabel(latestRun.commit) : '—'}
              </span>
            </div>
            <p className="mt-0.5 text-micro text-muted">只呈事实，不执行调用</p>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="audit-copy-context"
              onClick={() => void onCopyAgentContext?.()}
              disabled={!onCopyAgentContext}
              className="flex-1 rounded-md border border-line bg-surface px-2 py-1.5 text-xs text-ink hover:border-accent hover:text-accent disabled:opacity-50"
            >
              复制 Agent 上下文
            </button>
            <button
              type="button"
              data-testid="audit-export-html"
              onClick={() => void onExportHtml?.()}
              disabled={!onExportHtml}
              className="flex-1 rounded-md border border-line bg-surface px-2 py-1.5 text-xs text-ink hover:border-accent hover:text-accent disabled:opacity-50"
            >
              导出 HTML 报告
            </button>
          </div>

          <section className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-xs font-semibold text-ink">代码体检摘要</h4>
              <button
                type="button"
                data-testid="audit-rescan"
                onClick={() => setAuditAttempt((n) => n + 1)}
                className="rounded-md border border-line bg-surface px-2 py-1 text-micro text-ink hover:border-accent hover:text-accent"
              >
                重新扫描
              </button>
            </div>
            <ul className="space-y-1.5 text-xs">
              {[
                ['orphanedPublic', '零静态调用者'],
                ['hubs', '变更影响枢纽'],
                ['oversized', '超大方法'],
                ['deepChains', '深调用链'],
                ['oversizedFiles', '超大文件']
              ].map(([id, label]) => (
                <li
                  key={id}
                  className="flex items-center justify-between rounded-md border border-line bg-surface px-2.5 py-1.5"
                >
                  <span className="text-muted">{label}</span>
                  <span className="font-semibold text-ink">{scanTotal(id)}</span>
                </li>
              ))}
            </ul>
          </section>

          <p className="text-micro text-muted">
            以上均为静态图谱直读的确定性事实；「零静态调用者」不代表可删除。
          </p>

          <section className="space-y-2">
            <h4 className="text-xs font-semibold text-ink">差异图</h4>
            {delta ? (
              <div className="grid grid-cols-2 items-start gap-2 text-micro">
                <div className="rounded-md border border-accent/30 bg-accent/5 px-2 py-1.5">
                  <p className="truncate font-mono text-accent" title={firstAdded ? symbolLabel(firstAdded) : undefined}>
                    {firstAdded ? symbolLabel(firstAdded) : '无新增路由'}
                  </p>
                </div>
                <div className="rounded-md border border-accent/30 bg-accent/5 px-2 py-1.5">
                  <p
                    className="truncate font-mono text-accent"
                    title={firstImpacted ? symbolLabel(firstImpacted.routeSymbol) : undefined}
                  >
                    {firstImpacted ? symbolLabel(firstImpacted.routeSymbol) : '无受影响 API'}
                  </p>
                </div>
                <div className="col-span-2 text-center text-danger">
                  {delta.brokenEdges.length > 0 ? `断链 ${delta.brokenEdges.length}` : '无断边'}
                </div>
              </div>
            ) : (
              <p className="text-xs text-muted">暂无差异数据。</p>
            )}
          </section>

          <div className="rounded-lg border border-success/40 bg-success/5 px-3 py-2">
            <p className="flex items-center gap-1.5 text-xs font-medium text-success">
              <span className="h-1.5 w-1.5 rounded-full bg-success" /> 本地脱敏已开
            </p>
            <p className="mt-0.5 text-micro text-muted">复制上下文前 maskSensitiveText 过滤</p>
          </div>
        </aside>
      </div>
    </div>
  );
}
