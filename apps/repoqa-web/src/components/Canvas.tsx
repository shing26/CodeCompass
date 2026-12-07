import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import type { Anchor, Repo, RepoDashboard, TopApiEntry, TraceStep } from '../types';
import type { RepoQAClient } from '../client/RepoQAClient';
import { Badge, type BadgeTone } from './ui/Badge';
import { CountPill } from './ui/CountPill';
import { statusLabel } from '../client/statusLabel';
import { RepoOverview } from './RepoOverview';

/**
 * 证据面（ADR-0021 修订）：每类断点状态都要有一行可读解释，避免用户把
 * 「分析边界」「名字不唯一」「解析失败」混为一谈。文案只陈述确定性事实。
 */
const TRACE_STATUS_NOTE: Record<TraceStep['status'], string> = {
  VERIFIED: '静态可判定：已定位到源码位置。',
  EXTERNAL: '分析边界，不是缺陷：调用止于仓库外（父类方法 / 运行时 / 框架入口）。',
  SUSPECT: '名字不唯一，import 钉不住：目标可能存在于多个仓内同名声明。',
  BROKEN: '解析失败：静态分析未能定位到目标。'
};

const TRACE_STATUS_TONE: Record<TraceStep['status'], BadgeTone> = {
  VERIFIED: 'success',
  EXTERNAL: 'subtle',
  SUSPECT: 'warning',
  BROKEN: 'danger'
};

/** `src/a/B.java:120-138`（单行时只显示一个行号）。 */
function traceLocation(file: string, line: number, lineEnd?: number): string {
  const range = lineEnd !== undefined && lineEnd > line ? `${line}-${lineEnd}` : `${line}`;
  return `${file}:${range}`;
}

/**
 * v1.2 票 08（R4-7）— 链路来源标注。文案是本轮唯一新增的用户可见判断句：
 * 只陈述「这次链路是谁发起的」这一确定性事实，不替用户解释该不该看。
 */
const TRACE_ORIGIN_COPY: Record<string, string> = {
  chat: '来自架构问答',
  'dashboard-entry': '来自架构仪表盘的入口',
  'overview-hub': '来自这里的枢纽符号',
  'auto-topapi': '自动示例：首条 Top API'
};

interface CanvasProps {
  repo: Repo | null;
  /**
   * Issue 25 / Ticket 01 — the anchors of the latest resolved trace (App
   * derives them from the chat stream; Canvas no longer renders chat bubbles).
   */
  anchors?: Anchor[] | null;
  /** Live trace steps of the latest resolved trace (App-derived). */
  traceSteps?: TraceStep[] | null;
  /** v1.5 票 04（R5-13）— 最近一次链路解析完成但零锚点：骨架屏换确定性兜底文案。 */
  traceEmpty?: boolean;
  /** B6-CC — 仪表盘已加载但该仓库没有可自动追踪的 Top API，且尚未发起任何
   * 追踪：显示另一种确定性空态，而不是永久骨架屏。与 traceEmpty 是两种原因，
   * 文案不得混用（traceEmpty 是「发起后解析为空」的结论）。 */
  noTopApi?: boolean;
  /** code:// deep link routing; wired to the Inspector in ticket 05. */
  onNavigate?: (file: string, line: number, lineEnd?: number, symbolName?: string) => void;
  /** Issue 18: pinned "back to dashboard" entry inside the canvas. */
  onBackToDashboard?: () => void;
  /**
   * v1.2.x（Round5 R5-11）— 移除：原 `↑API / ↓SQL` 两个焦点计数由它算出，而那两个
   * 数字是**整仓常量**、与焦点无关（详见组件内注释）。保留一个无人消费的 prop 只是
   * 换一种形式留死代码，故一并移除。
   */
  symbols?: never;
  /**
   * v0.8 — deep-link focus (?focus=&traceId=): flashes and scrolls to the
   * matching trace card once a trace has resolved for the linked symbol.
   */
  deepLinkFocus?: string | null;
  deepLinkTraceId?: string | null;
  /**
   * v0.11 (Stage 3) — external focus request owned by App (Cmd+K palette).
   * Canvas forwards it to the diagram layer; the trace-step strip uses its own
   * internal focus request, and external requests take precedence.
   */
  focusRequest?: { symbol: string; requestId: number } | null;
  /* v1.2 票 08（R4-7）— 概览层数据面：dashboard 由 App 的 useDashboard 全局
     加载，本组件只透传（不重复请求）；radar 由 RepoOverview 自取。三件套
     （client + 两个下钻回调）缺一即不渲染概览层——纯组件测试与无库态不受影响。 */
  client?: RepoQAClient;
  dashboard?: RepoDashboard | null;
  dashboardLoading?: boolean;
  dashboardError?: string | null;
  onRetryDashboard?: () => void;
  /** 概览层「Top API 入口」点击 → 与仪表盘同一条确定性 call-chain。 */
  onTraceApi?: (api: TopApiEntry) => void;
  /** 概览层「枢纽符号」点击 → 同一 call-chain，只给名字。 */
  onTraceSymbol?: (symbol: string) => void;
  /** 当前展示链路的发起方，用于给下半部分加来源标注（R4-7「来历不明」）。 */
  traceOrigin?: string | null;
  /**
   * v1.4 票 01 — 一键载入内置示例项目（免找本机路径）。只出现在无库空态；
   * 载入后走既有导入流程（202 + 索引进度条 + 自动示例链路）。
   */
  onLoadSample?: (() => void | Promise<unknown>) | undefined;
  /** v1.4 票 02 — 无库空态直达片段分析（粘贴代码即看图）。 */
  onTrySnippet?: (() => void) | undefined;
}

/**
 * Main canvas: pure topology view. The free-input chat bubble stream was
 * removed (Issue 25 / Ticket 01 — free-form questions live in the chat workbench
 * and the evolution workbench now); what stays is the focused trace topology —
 * flow cards, the trace-step strip and the offline hint. No Mermaid renders
 * here (the diagram lives in the delta/evolution views) — see ticket 01 review.
 */
export function Canvas({
  repo,
  anchors = null,
  traceSteps = null,
  traceEmpty = false,
  noTopApi = false,
  onNavigate,
  onBackToDashboard,
  deepLinkFocus = null,
  deepLinkTraceId = null,
  focusRequest: externalFocusRequest = null,
  client,
  dashboard = null,
  dashboardLoading = false,
  dashboardError = null,
  onRetryDashboard,
  onTraceApi,
  onTraceSymbol,
  traceOrigin = null,
  onLoadSample,
  onTrySnippet
}: CanvasProps) {
  // v0.7 (issue 12) — one-shot highlight of the trace's start node: a Top API
  // click lands here and the focused card flashes once instead of blending in.
  const focusKey = anchors?.[0] ? `${anchors[0].file}:${anchors[0].line}` : '';
  const [focusFlash, setFocusFlash] = useState(false);
  useEffect(() => {
    if (!focusKey) return;
    setFocusFlash(true);
    const timer = window.setTimeout(() => setFocusFlash(false), 1500);
    return () => window.clearTimeout(timer);
  }, [focusKey]);

  // v0.8 — deep-link restore: when the cockpit is opened with ?focus=&traceId=,
  // flash and scroll to the matching trace card once a trace lands. traceId is
  // scene metadata surfaced in the banner.
  const [deepLinkFlash, setDeepLinkFlash] = useState(false);
  useEffect(() => {
    if (!deepLinkFocus || !anchors?.length) return;
    setDeepLinkFlash(true);
    const timer = window.setTimeout(() => setDeepLinkFlash(false), 1500);
    return () => window.clearTimeout(timer);
  }, [deepLinkFocus, deepLinkTraceId, anchors?.length]);

  const flowAnchors = anchors ?? [];
  const selectedNode = flowAnchors[0]?.symbol ?? repo?.name ?? '—';
  const affectedCount = flowAnchors.length;
  /* v1.2.x（Round5 R5-11）— 删掉「↑ API / ↓ SQL」两个计数。
   *
   * 它们由**整仓 symbols** 算出（`symbols.filter(...)`），与焦点无关——点不同符号、
   * 换不同枢纽，数字恒定不变。放在「焦点」条里会被读成「当前焦点影响多少接口」，
   * 而它其实是「这个仓一共有多少接口」。而且概览层的「结构规模」已经用正确的标签
   * 展示了同一组数字（接口 64 / 仓储 12…），两处并存纯属冗余。
   *
   * 若日后要真正做「焦点影响面」，那是 blast-radius 的活（blast_radius 图），不是
   * 两个常量计数器该冒充的。 */

  // v0.11 (Stage 3/4) — a focus request (external Cmd+K or a trace-step jump)
  // flashes the matching topology card; the requestId increments every
  // dispatch so re-focusing the same symbol still retriggers the flash.
  const [focusSymbol, setFocusSymbol] = useState<string | null>(null);
  const handleFocusDiagram = useCallback((symbol: string) => {
    setFocusSymbol(symbol);
  }, []);
  const focusRequestId = externalFocusRequest?.requestId ?? 0;
  const focusRequestSymbol = externalFocusRequest?.symbol ?? null;
  useEffect(() => {
    if (!focusRequestSymbol) return;
    setFocusSymbol(focusRequestSymbol);
  }, [focusRequestSymbol, focusRequestId]);
  // The flash is a one-shot CSS animation; drop the symbol so a later
  // dispatch of the same symbol can replay it.
  useEffect(() => {
    if (!focusSymbol) return;
    const timer = window.setTimeout(() => setFocusSymbol(null), 1500);
    return () => window.clearTimeout(timer);
  }, [focusSymbol]);

  const [traceStepIdx, setTraceStepIdx] = useState(0);
  useEffect(() => {
    if (!traceSteps || traceSteps.length === 0) {
      setTraceStepIdx(0);
      return;
    }
    setTraceStepIdx((prev) => Math.min(prev, traceSteps.length - 1));
  }, [traceSteps]);
  const visibleTraceStep = traceSteps?.[traceStepIdx] ?? null;

  const jumpToTraceStep = useCallback(
    (index: number) => {
      if (!traceSteps) return;
      const clamped = Math.max(0, Math.min(traceSteps.length - 1, index));
      setTraceStepIdx(clamped);
      const step = traceSteps[clamped];
      if (!step) return;
      handleFocusDiagram(step.symbol);
      onNavigate?.(step.file, step.line, step.lineEnd, step.symbol);
    },
    [traceSteps, handleFocusDiagram, onNavigate]
  );
  const stepPrev = useCallback(() => {
    if (!traceSteps) return;
    jumpToTraceStep(traceStepIdx - 1);
  }, [traceSteps, traceStepIdx, jumpToTraceStep]);
  const stepNext = useCallback(() => {
    if (!traceSteps) return;
    jumpToTraceStep(traceStepIdx + 1);
  }, [traceSteps, traceStepIdx, jumpToTraceStep]);

  return (
    <main data-testid="canvas" className="flex flex-1 flex-col overflow-hidden">
      {repo ? (
        <>
          <div className="workbench-grid custom-scroll flex-1 overflow-y-auto p-4">
            <div className="pointer-events-none sticky top-2 z-10 mb-3 flex items-center gap-2 rounded-md border border-line bg-surface/90 px-3 py-1.5 shadow-neon backdrop-blur">
              <span className="text-micro uppercase tracking-wide text-muted">焦点</span>
              <span
                data-testid="selected-node"
                className="min-w-0 flex-1 truncate font-mono text-xs text-ink"
              >
                {selectedNode}
              </span>
              <CountPill data-testid="affected-count">
                {affectedCount} 受影响
              </CountPill>
            </div>
            {onBackToDashboard && (
              <div className="sticky top-0 z-10 -mx-4 -mt-4 border-b border-line bg-subtle px-3 py-1.5">
                <button
                  type="button"
                  data-testid="canvas-back-to-dashboard"
                  onClick={onBackToDashboard}
                  className="inline-flex min-h-[44px] items-center rounded-md border border-line bg-surface px-2 text-xs text-muted hover:border-accent/40 hover:text-accent"
                >
                  ← 返回看板
                </button>
              </div>
            )}
            {deepLinkFocus && (
              <div
                data-testid="deeplink-focus"
                className="mx-auto mb-3 flex max-w-2xl items-center gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-1.5 text-xs text-warning"
              >
                <span aria-hidden="true">🎯</span>
                <span className="min-w-0 flex-1 truncate">
                  深度链接焦点：{deepLinkFocus}
                  {deepLinkTraceId ? ` · trace ${deepLinkTraceId}` : ''}
                </span>
              </div>
            )}
            {client && onTraceApi && onTraceSymbol && (
              <RepoOverview
                repo={repo}
                client={client}
                dashboard={dashboard}
                dashboardLoading={dashboardLoading}
                dashboardError={dashboardError}
                onRetryDashboard={onRetryDashboard ?? (() => undefined)}
                onTraceApi={onTraceApi}
                onTraceSymbol={onTraceSymbol}
              />
            )}
            {flowAnchors.length > 0 && traceOrigin && (
              <div
                data-testid="trace-origin"
                className="mx-auto mb-2 flex max-w-4xl items-center gap-2 text-micro text-muted"
              >
                <span className="font-medium text-ink">当前链路</span>
                <span>{TRACE_ORIGIN_COPY[traceOrigin] ?? traceOrigin}</span>
              </div>
            )}
            {flowAnchors.length > 0 && (
              <FlowCards
                anchors={flowAnchors}
                onNavigate={onNavigate}
                /* An explicit external focus request wins over the trace-start
                   flash — the requested card is the one the user asked about. */
                flashFirst={focusFlash && focusSymbol === null}
                flashSymbol={deepLinkFlash ? deepLinkFocus : focusSymbol}
              />
            )}
            {flowAnchors.length === 0 && traceEmpty && (
              // v1.5 票 04（R5-13 剩余半）— 链路解析完成但零锚点：不再渲染
              // 骨架屏（看起来像永远在加载、「当前链路」整段消失），改说确定性
              // 事实。口径与 TopApiBlock 空榜文案一致：陈述引擎能识别什么、
              // 空结果可能意味着什么，不猜具体原因。
              <div
                data-testid="flow-empty"
                data-empty-reason="empty-trace"
                className="mx-auto mb-4 flex max-w-2xl items-start gap-2 rounded-md border border-line bg-subtle px-3 py-2 text-xs text-muted"
              >
                <span aria-hidden="true">🔎</span>
                <span>
                  这条链路没有解析到任何静态调用边——引擎只解析静态可判定的显式调用。
                  起点符号可能是静态图谱里的叶子（没有静态调用出边）、入口注册形态
                  不在识别范围内、或调用经由运行时机制发生。这是分析边界，不是错误；
                  可在左侧符号树选择其他符号重新发起追踪。
                </span>
              </div>
            )}
            {flowAnchors.length === 0 && !traceEmpty && noTopApi && (
              // B6-CC — 另一种「零链路」原因：仪表盘已加载，但这个仓库根本
              // 没有可自动追踪的 Top API（自动追踪永远不会触发）。此前这里会
              // 永久停在骨架屏。文案只陈述该仓库的事实与下一步入口，不复用
              // 上面「发起追踪后零锚点」的结论——那是两个不同的判定。
              <div
                data-testid="flow-empty"
                data-empty-reason="no-top-api"
                className="mx-auto mb-4 flex max-w-2xl items-start gap-2 rounded-md border border-line bg-subtle px-3 py-2 text-xs text-muted"
              >
                <span aria-hidden="true">🔎</span>
                <span>
                  这个仓库没有可自动展开的 Top API——静态图谱没有识别到可自动追踪的
                  HTTP 入口，因此不会自动展开示例链路。可在左侧符号树选择符号，或从
                  上方概览的枢纽符号手动发起追踪。
                </span>
              </div>
            )}
            {flowAnchors.length === 0 && !traceEmpty && !noTopApi && <FlowSkeleton />}
            <div
              data-testid="offline-hint"
              className="mx-auto mb-3 flex max-w-2xl items-start gap-2 rounded-md border border-line bg-subtle px-3 py-2 text-xs text-muted"
            >
              <span aria-hidden="true">🧭</span>
              <span>
                离线模式：调用链与符号索引由确定性代码分析生成，不依赖 LLM / API Key；未配置 LLM
                时静态路径同样可用。
              </span>
            </div>
          </div>
          {/* 证据面（ADR-0021 修订）— 单跳链路同样要有证据条：此前 `> 1` 的判据
              来自「步骤导航」时代，会让没有任何静态出边的符号（如纯函数）连
              file:line 与状态解释都看不到。`> 0` 时首/末跳按钮自然同时禁用。 */}
          {traceSteps && traceSteps.length > 0 && (
            <div
              data-testid="trace-strip"
              className="border-t border-line bg-surface/95 px-3 py-1.5 backdrop-blur"
            >
              <div
                data-testid="trace-step-bar"
                aria-live="polite"
                className="flex items-center gap-2 text-xs"
              >
                <button
                  type="button"
                  data-testid="trace-step-prev"
                  onClick={stepPrev}
                  disabled={traceStepIdx === 0}
                  className="inline-flex min-h-[44px] items-center rounded border border-line bg-subtle px-2 text-muted hover:border-accent/40 disabled:opacity-30"
                >
                  ← 上一跳
                </button>
                <span
                  data-testid="trace-step-label"
                  className="min-w-0 flex-1 truncate font-mono"
                >
                  步骤 {traceStepIdx + 1}/{traceSteps.length}
                  {visibleTraceStep && (
                    <span className="ml-2 text-muted">
                      {visibleTraceStep.symbol}
                      {/* v1.2.x（Round5）— 止于仓库外用中性色，不用危险色：它是
                          分析边界而非缺陷，红字会让正常代码看起来像坏了。 */}
                      {visibleTraceStep.status === 'VERIFIED' && (
                        <span className="ml-1.5 text-success">{statusLabel('VERIFIED')}</span>
                      )}
                      {visibleTraceStep.status === 'BROKEN' && (
                        <span className="ml-1.5 text-danger">{statusLabel('BROKEN')}</span>
                      )}
                      {visibleTraceStep.status === 'EXTERNAL' && (
                        <span className="ml-1.5 text-muted" title="链路止于仓库外的调用（父类方法 / 运行时 / 框架入口）——分析边界，不是缺陷">
                          {statusLabel('EXTERNAL')}
                        </span>
                      )}
                      {/* v1.6 票 05 — 仓内目标名不唯一：不是缺陷、也不是边界，而是「不确定」，
                          用警示色提醒看一眼，与 BROKEN 的危险色区分。 */}
                      {visibleTraceStep.status === 'SUSPECT' && (
                        <span
                          className="ml-1.5 text-warning"
                          title="目标名在多个仓内文件都有声明，且没有 import 声明可唯一钉死——不确定，不是解析失败"
                        >
                          {statusLabel('SUSPECT')}
                        </span>
                      )}
                      {visibleTraceStep.httpMethod && (
                        <span
                          className={`ml-1.5 ${
                            visibleTraceStep.httpMethod === 'POST'
                              ? 'text-success'
                              : 'text-accent'
                          }`}
                        >
                          {visibleTraceStep.httpMethod}
                        </span>
                      )}
                    </span>
                  )}
                </span>
                {/* 切换跳数时由读屏播报：「第 N/M 跳：<symbol> <状态>」。 */}
                <span className="sr-only" data-testid="trace-step-announce">
                  {visibleTraceStep
                    ? `第 ${traceStepIdx + 1}/${traceSteps.length} 跳：${visibleTraceStep.symbol} ${statusLabel(visibleTraceStep.status)}`
                    : `第 ${traceStepIdx + 1}/${traceSteps.length} 跳`}
                </span>
                <button
                  type="button"
                  data-testid="trace-step-next"
                  onClick={stepNext}
                  disabled={traceStepIdx >= traceSteps.length - 1}
                  className="inline-flex min-h-[44px] items-center rounded border border-line bg-subtle px-2 text-muted hover:border-accent/40 disabled:opacity-30"
                >
                  下一跳 →
                </button>
              </div>
              {visibleTraceStep && (
                <button
                  type="button"
                  data-testid="trace-step-evidence"
                  onClick={() =>
                    onNavigate?.(
                      visibleTraceStep.file,
                      visibleTraceStep.line,
                      visibleTraceStep.lineEnd,
                      visibleTraceStep.symbol
                    )
                  }
                  title={`${traceLocation(visibleTraceStep.file, visibleTraceStep.line, visibleTraceStep.lineEnd)} · ${visibleTraceStep.symbol}`}
                  className="mt-1 flex min-h-[44px] w-full items-center gap-2 rounded border border-line bg-subtle px-2 text-left hover:border-accent/50"
                >
                  <span className="shrink-0 font-mono text-xs font-medium text-ink">
                    {visibleTraceStep.symbol}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-micro text-accent">
                    {traceLocation(
                      visibleTraceStep.file,
                      visibleTraceStep.line,
                      visibleTraceStep.lineEnd
                    )}
                  </span>
                  <Badge
                    mono
                    outline
                    tone={TRACE_STATUS_TONE[visibleTraceStep.status] ?? 'subtle'}
                  >
                    {statusLabel(visibleTraceStep.status)}
                  </Badge>
                </button>
              )}
              {visibleTraceStep && (
                <p
                  data-testid="trace-step-status-note"
                  className="mt-1 text-micro text-muted"
                >
                  {TRACE_STATUS_NOTE[visibleTraceStep.status]}
                </p>
              )}
            </div>
          )}
        </>
      ) : (
        <div
          data-testid="empty-state"
          className="intro-scroll custom-scroll flex flex-1 justify-center overflow-y-auto p-4 sm:p-8"
        >
          <div className="intro-shell w-full max-w-2xl">
            <p className="intro-kicker">CodeCompass · 本地优先的源码事实层</p>
            <h2 className="mt-1 text-xl font-semibold text-ink sm:text-2xl">
              先用 30 秒看看它能干什么
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-muted">
              给 coding agent 读大仓时，先核实三件事：谁调用了这个符号、改这里会影响哪些接口、
              结论对应的 file:line 在哪一行。引擎只回答这些确定性问题，架构判断仍由你来做。
            </p>

            <section aria-label="从这里开始" className="intro-actions mt-5">
              {onLoadSample && (
                <div className="intro-primary rounded-lg border border-line bg-surface p-4">
                  <h3 className="text-sm font-semibold text-ink">先看一条可核实的调用链（示例仓库）</h3>
                  <button
                    type="button"
                    data-testid="empty-load-sample"
                    onClick={() => void onLoadSample()}
                    className="mt-3 inline-flex min-h-[44px] items-center rounded-md bg-accent px-4 text-sm font-medium text-canvas hover:opacity-90"
                  >
                    载入示例项目（一键）
                  </button>
                  <p className="mt-2 text-xs leading-relaxed text-muted">
                    示例数据：仓库内置的「任务看板 API」小型 TS 仓（11 个文件）。索引完成后自动给出首条调用链；
                    这里的读数只代表该示例，导入自己的仓库后看到的才是你本机索引的结果。
                  </p>
                </div>
              )}
              <div className="intro-secondary rounded-lg border border-line bg-subtle p-4">
                <h3 className="text-sm font-semibold text-ink">再看自己的仓库</h3>
                <p className="mt-1.5 text-xs leading-relaxed text-muted">
                  点顶部「导入仓库」，填本机仓库的完整路径（如 C:\projects\petclinic），支持 Java / TS / Python / Go。
                  已导入过就在顶部下拉直接选；源码始终保持只读。
                </p>
              </div>
            </section>

            <section aria-label="上手路径" className="intro-steps mt-4 rounded-lg border border-line bg-surface p-4">
              <h3 className="text-sm font-semibold text-ink">拿到链路之后，按这三步走查</h3>
              <div className="mt-2 space-y-2 text-sm leading-relaxed text-muted">
                <p>
                  <strong className="text-ink">① 导入仓库</strong> —
                  顶部「导入仓库」按钮，填本机仓库的完整路径，索引完成后自动就绪。
                </p>
                <p>
                  <strong className="text-ink">要方案 → 规范演进</strong> —
                  给改动意图，产出落地建议与风险清单（引擎只读，改动由你执行）；
                  <strong className="text-ink">问现状 → 架构问答</strong> —
                  自然语言提问，结论可逐条按证据查证。其余：「代码拓扑」先看结构规模与枢纽符号，
                  「架构仪表盘」看全仓配置证据，「变更审计」对接 CI 门禁，「Diff 影响面」看架构差异。
                </p>
                <p>
                  <strong className="text-ink">③ 提问或探索</strong> — 在「架构问答」输入如
                  <em>「这个仓库哪里最值得改？」</em>，回答附带证据角标，点角标可跳到拓扑定位。
                </p>
              </div>
            </section>

            <details className="maintainer-disclosure mt-4 rounded-lg border border-line bg-subtle">
              <summary className="cursor-pointer px-4 py-3 text-sm font-medium text-ink">
                维护者工具与演示入口（默认收起）
              </summary>
              <div className="border-t border-line px-4 py-3 text-xs leading-relaxed text-muted">
                {onTrySnippet && (
                  <div className="mb-3">
                    <button
                      type="button"
                      data-testid="empty-try-snippet"
                      onClick={onTrySnippet}
                      className="inline-flex min-h-[44px] items-center rounded-md border border-line bg-surface px-4 text-sm font-medium text-ink hover:border-accent"
                    >
                      粘贴一段代码看看
                    </button>
                    <p className="mt-1.5">
                      演示用：粘贴代码只在内存解析，不落盘、不入库；输出不代表整个仓库的事实。
                    </p>
                  </div>
                )}
                <p>
                  以下入口是维护者驾驶舱，不属于对外产品面：体检（扫描候选与精度态势）、Agent 活动（MCP 调用审计）、
                  规范演进与模型 / 脱敏设置。仍可用深链 ?mode=scan / ?mode=audit / ?mode=metrics 直达。
                </p>
              </div>
            </details>
          </div>
        </div>
      )}
    </main>
  );
}

function languageBadge(file: string): string {
  const ext = file.split('.').pop()?.toLowerCase();
  switch (ext) {
    case 'java':
      return 'Java';
    case 'ts':
    case 'tsx':
      return 'TS';
    case 'js':
    case 'jsx':
      return 'JS';
    case 'py':
      return 'Python';
    case 'go':
      return 'Go';
    case 'xml':
      return 'XML';
    default:
      return 'CODE';
  }
}

function basename(file: string): string {
  return file.split(/[\\/]/).pop() ?? file;
}

/** Caller -> Target -> Callee topology cards with animated dashed connectors. */
// 内部 role 值驱动配色逻辑不动（D4），展示层出中文（v0.30 表 A）。
const ROLE_COPY: Record<string, string> = { Caller: '调用方', Callee: '被调方', Target: '目标' };
function FlowCards({
  anchors,
  onNavigate,
  flashFirst = false,
  flashSymbol
}: {
  anchors: Anchor[];
  onNavigate?: (file: string, line: number, lineEnd?: number, symbolName?: string) => void;
  /** v0.7 (issue 12): one-shot highlight on the start card. */
  flashFirst?: boolean;
  /** v0.8 deep link: flash and scroll to the card matching this symbol. */
  flashSymbol?: string | null;
}) {
  const cards = anchors.slice(0, 3);
  const flashIndex = flashSymbol
    ? cards.findIndex((anchor) => anchor.symbol === flashSymbol)
    : -1;
  const flashRef = useRef<HTMLButtonElement | null>(null);
  // Deep-link restore: bring the focused card into view (jsdom-safe).
  useEffect(() => {
    const el = flashRef.current;
    if (!flashSymbol || !el) return;
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }, [flashSymbol]);
  return (
    <div data-testid="flow-cards" className="mb-4 flex items-stretch gap-2">
      {cards.map((anchor, idx) => {
        const role = idx === 0 ? 'Caller' : idx === cards.length - 1 ? 'Callee' : 'Target';
        const flash =
          (flashFirst && idx === 0) ||
          (flashSymbol !== undefined && flashSymbol !== null && idx === flashIndex);
        return (
          <Fragment key={`${anchor.file}-${anchor.line}-${idx}`}>
            {idx > 0 && <div data-testid="flow-arrow" className="topo-line self-center" />}
            <button
              type="button"
              data-testid="flow-card"
              ref={idx === flashIndex ? flashRef : undefined}
              className={`min-h-[44px] min-w-0 flex-1 rounded-md border border-line bg-surface p-2 text-left hover:border-accent/50 ${
                flash ? 'focus-flash' : ''
              }`}
              onClick={() => onNavigate?.(anchor.file, anchor.line, undefined, anchor.symbol)}
              title={`${anchor.file}:${anchor.line}`}
            >
              <div className="flex items-center gap-1.5">
                <span
                  className={`text-micro font-bold uppercase ${
                    role === 'Callee' ? 'text-callee' : 'text-accent'
                  }`}
                >
                  {ROLE_COPY[role] ?? role}
                </span>
                <Badge>{languageBadge(anchor.file)}</Badge>
              </div>
              <div className="mt-1 truncate font-mono text-xs text-ink">{anchor.symbol}</div>
              <div className="mt-0.5 truncate text-micro text-muted">
                {basename(anchor.file)} L{anchor.line}
              </div>
            </button>
          </Fragment>
        );
      })}
    </div>
  );
}

/** Empty topology skeleton shown before the first trace resolves. */
function FlowSkeleton() {
  return (
    <div data-testid="flow-skeleton" className="mx-auto mb-4 flex max-w-md items-center gap-2">
      {[0, 1, 2].map((idx) => (
        <Fragment key={idx}>
          {idx > 0 && <div className="topo-line self-center" />}
          <div className="h-16 min-w-0 flex-1 rounded-md border border-dashed border-line bg-surface/60" />
        </Fragment>
      ))}
    </div>
  );
}
