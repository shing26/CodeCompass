import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTheme } from './hooks/useTheme';
import { RepoQAClient, resolveBaseUrl } from './client/RepoQAClient';
import { TopBar } from './components/TopBar';
import { Sidebar } from './components/Sidebar';
import { Canvas } from './components/Canvas';
import { Inspector } from './components/Inspector';
import { DashboardView } from './components/DashboardView';
import { CiGateView } from './components/CiGateView';
import { ArchitectureDeltaView } from './components/ArchitectureDeltaView';
import { EvolutionView } from './components/EvolutionView';
import { ChatView } from './components/ChatView';
import { ScanHealthView } from './components/ScanHealthView';
import { AgentActivityView } from './components/AgentActivityView';
import { SnippetView } from './components/SnippetView';
import { AskDock } from './components/AskDock';
import { TourPlayer } from './components/TourPlayer';
import { CommandPalette } from './components/CommandPalette';
import { PrivacyConsentModal } from './components/PrivacyConsentModal';
import { ConfirmDialog } from './components/ConfirmDialog';
import { CopyMaskingToast } from './components/CopyMaskingToast';
import { downloadBlob } from './utils/download';
import { RepoProvider, useRepo } from './context/RepoContext';
import { InspectorProvider, useInspectorContext } from './context/InspectorContext';
import { ChatRuntimeProvider, useChatRuntime } from './context/ChatRuntimeContext';

export interface AppProps {
  /** Dependency injection seam for tests; defaults to the real client. */
  client?: RepoQAClient;
}

/**
 * v0.25.0 批次 3：App 缩为组装壳——域状态收敛进 context/ 三片
 * （RepoContext / InspectorContext / ChatRuntimeContext）。暗礁防御：三个
 * Provider 挂在 <App/> 内部最外层（不迁 main.tsx），render(<App/>) 依然
 * 自带完整上下文，组件级测试与 270 条断言零修改。Provider 单向依赖：
 * Inspector/Chat → Repo，彼此不 cross-import。
 */
export function App({ client: clientProp }: AppProps) {
  // Build the default client once: constructing it during render (e.g. in a
  // default parameter) yields a new instance on every render, which changes
  // hook dependencies and causes an infinite effect loop (max update depth).
  const client = useMemo(() => clientProp ?? new RepoQAClient(resolveBaseUrl()), [clientProp]);

  return (
    <RepoProvider client={client}>
      <InspectorProvider>
        <ChatRuntimeProvider>
          <WorkbenchShell />
        </ChatRuntimeProvider>
      </InspectorProvider>
    </RepoProvider>
  );
}

/** 三栏工作台布局壳：只做「Context → 组件 props」的接线，不持业务状态。 */
function WorkbenchShell() {
  const {
    client,
    deepLink,
    repos,
    currentRepo,
    repoId,
    loading,
    error,
    clearError,
    reportError,
    symbols,
    symbolsLoading,
    tours,
    toursLoading,
    toursError,
    refreshTours,
    dashboard,
    dashboardLoading,
    dashboardError,
    refreshDashboard,
    view,
    setView,
    cloneRetry,
    activeTour,
    handlePlayTour,
    goTopology,
    goEvolution,
    handleSelectView,
    indexingProgress,
    sidebarOpen,
    setSidebarOpen,
    handleSelectRepo,
    handleImportLocal,
    handleLoadSample,
    handleCloneRemote,
    handleReindex,
    handleDelete,
    pendingDelete,
    deleting,
    confirmDelete,
    cancelDelete,
    pendingReindex,
    reindexing,
    confirmReindex,
    cancelReindex,
    handleExport
  } = useRepo();
  const {
    inspector,
    reverseDeps,
    subgraph,
    subgraphDepths,
    setSubgraphDepths,
    inspectorOpen,
    setInspectorOpen,
    paletteFocus,
    handlePaletteSelect,
    maskingToastAt,
    handleCopyAgentContext,
    canCopyAgentContext
  } = useInspectorContext();
  const {
    runtime,
    totalUsage,
    canvasAnchors,
    canvasTraceSteps,
    canvasTraceEmpty,
    canvasNoTopApi,
    evolutionSession,
    consentPending,
    setConsentPending,
    confirmConsent,
    chatGuardSend,
    handleTrace,
    traceSymbol,
    traceOrigin,
    modelInfo,
    switchModel,
    draftReady,
    clearDraftReady
  } = useChatRuntime();

  const { toggleTheme } = useTheme();
  const [paletteOpen, setPaletteOpen] = useState(false);
  // v0.27-UI ticket 02 (U3)：AskDock 提交的问题经此草稿通道预填进 chat composer。
  // 草稿带 repoId 归属（review P1-1）：切库时不再离开 chat 视图让草稿错位归属
  // chat 视图，无归属时 A 库的预填会静默残留进 B 库 composer。
  const [askDraft, setAskDraft] = useState<{ repoId: string; text: string } | null>(null);
  const clearAskDraft = useCallback(() => setAskDraft(null), []);

  // Ticket 16 (QA-07): one condition source for "the main area renders the
  // topology guide instead of repo views" — both the TopBar highlight and the
  // view switch below derive from it, so they can never drift apart.
  const noRepo = repoId === null;
  // Reference layout: the Inspector is a docked desktop column only on the
  // topology/chat surfaces. When the repo-less fallback shows the topology
  // guide, treat it as topology; page-owned views (scan/snippet/agent
  // activity) never inherit the column.
  const isTopoSurface =
    view === 'topo' ||
    (noRepo && view !== 'scan' && view !== 'snippet' && view !== 'audit');
  const inspectorPersistent = isTopoSurface || view === 'chat';

  // F1: a selection made on topology must never leak a docked Inspector into
  // the full-width views (diff/gate/scan/dashboard/evolution/agent activity).
  // Close the reveal state on every switch away from topology/chat; the
  // Inspector component also keeps non-persistent views out of the desktop
  // flow with md:hidden.
  useEffect(() => {
    if (!inspectorPersistent) setInspectorOpen(false);
  }, [inspectorPersistent, setInspectorOpen]);

  // v1.4 票 07 — download the single-file HTML report for the focused symbol.
  // Same server builder as `codecompass export`; the file lands with an .html
  // name so a colleague can double-click it without the tool installed.
  const [exportingHtml, setExportingHtml] = useState(false);
  const handleExportHtml = async () => {
    if (!repoId || !inspector.symbolName || exportingHtml) return;
    setExportingHtml(true);
    try {
      const { html, warning } = await client.exportHtmlReport(repoId, inspector.symbolName);
      downloadBlob(`codecompass-${inspector.symbolName}.html`, html, 'text/html;charset=utf-8');
      if (warning) {
        reportError('报告已生成；本机未找到 mermaid 运行时，该文件离线打开需联网加载渲染库');
      }
    } catch (err) {
      reportError(err instanceof Error ? err.message : String(err));
    } finally {
      setExportingHtml(false);
    }
  };

  // v0.11 (Stage 3) — global Cmd/Ctrl+K toggles the palette.
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
        ev.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <div className="flex h-full flex-col overflow-x-hidden bg-canvas text-ink">
      <TopBar
        repos={repos}
        currentRepo={currentRepo}
        loading={loading}
        error={error}
        onDismissError={clearError}
        onSelectRepo={handleSelectRepo}
        onImportLocal={handleImportLocal}
        onLoadSample={handleLoadSample}
        onPreviewLocal={(path) => client.previewRepo(path)}
        onCloneRemote={handleCloneRemote}
        onExport={handleExport}
        onReindex={handleReindex}
        onDelete={handleDelete}
        onToggleSidebar={() => setSidebarOpen((v) => !v)}
        sidebarOpen={sidebarOpen}
        modelInfo={modelInfo}
        onSwitchModel={switchModel}
        cloneRetry={cloneRetry}
        onPickFolder={(signal) => client.pickFolder(signal)}
        llmMode={runtime.llm.mode}
        llmHost={runtime.llm.host}
        // v1.2 票 01 — 未选库时其它视图仍被 topo 引导兜底（深链 inert 教义），
        // 但体检骨架自带「未选库」态：view==='scan' 直传，让 tab-scan 高亮一致。
        // v1.4 票 02 — 片段视图不属于任何一级 tab：直传 'snippet'（零高亮），
        // 不再伪装成拓扑页。
        activeView={view === 'tour' || (noRepo && view !== 'scan') ? 'topo' : view}
        onSelectView={handleSelectView}
        onCopyAgentContext={handleCopyAgentContext}
        canCopyAgentContext={canCopyAgentContext}
        indexingProgress={indexingProgress}
      />
      {consentPending && (
        <PrivacyConsentModal
          host={runtime.llm.host}
          onConfirm={confirmConsent}
          onCancel={() => setConsentPending(null)}
        />
      )}
      {/* v1.2.x（Round5）— 删除确认的应用内对话框。修前用 window.confirm，在
          屏蔽原生对话框的宿主里被静默吞掉：点「删除」没反应、失败也不报错。 */}
      <ConfirmDialog
        open={pendingDelete !== null}
        title={`删除「${pendingDelete?.name ?? ''}」的索引？`}
        body="只删除本地索引记录，磁盘上的源码不会被删除。之后可以用同一路径重新导入。"
        confirmLabel="删除索引"
        busy={deleting}
        onConfirm={() => void confirmDelete()}
        onCancel={cancelDelete}
      />
      <ConfirmDialog
        open={pendingReindex !== null}
        title={`重新索引「${pendingReindex?.name ?? ''}」？`}
        body="现有索引会被重建，耗时与首次导入相当。源码不受影响。"
        confirmLabel="重新索引"
        busy={reindexing}
        onConfirm={() => void confirmReindex()}
        onCancel={cancelReindex}
      />
      <CommandPalette
        open={paletteOpen}
        client={client}
        repoId={repoId}
        onClose={() => setPaletteOpen(false)}
        onSelectSymbol={handlePaletteSelect}
        onToggleTheme={toggleTheme}
        onBackToDashboard={goTopology}
      />
      <div className="relative flex min-h-0 flex-1">
        {sidebarOpen && (
          <div
            data-testid="sidebar-mask"
            className="fixed inset-0 z-30 bg-scrim/30 md:hidden"
            onClick={() => setSidebarOpen(false)}
          />
        )}
        {inspectorOpen && (
          <div
            data-testid="inspector-mask"
            className="fixed inset-0 z-30 bg-scrim/30 md:hidden"
            onClick={() => setInspectorOpen(false)}
          />
        )}
        <Sidebar
          repoName={currentRepo?.name ?? null}
          symbols={symbols}
          loading={symbolsLoading}
          tours={tours}
          toursLoading={toursLoading}
          toursError={toursError}
          onRetryTours={refreshTours}
          onPlayTour={handlePlayTour}
          open={sidebarOpen}
          onNavigate={(file, line, lineEnd, symbolName) => {
            // v1.2.x（R4-6）— 侧栏点符号时若在拓扑视图：走 handlePaletteSelect
            // 统一入口（打开 Inspector + 请求画布聚焦），否则右面板已开而主画布
            // 焦点仍停在旧符号——两个区域指向不同对象。非 topo/无符号名时维持
            // 原 openFile 行为（Inspector 独立可用）。
            if (view === 'topo' && symbolName) {
              handlePaletteSelect(symbolName, file, line ?? 1);
            } else {
              inspector.openFile(file, line, lineEnd, symbolName);
            }
          }}
          onOpenEvolution={goEvolution}
        />
        <div className="flex min-w-0 flex-1 flex-col">
          {repoId && view === 'tour' && (
            <div
              data-testid="view-header"
              className="flex items-center gap-2 border-b border-line bg-subtle px-3 py-1.5"
            >
              <button
                type="button"
                data-testid="back-to-dashboard"
                onClick={goTopology}
                className="rounded-md border border-line bg-surface px-2 py-0.5 text-xs text-muted hover:border-accent/40 hover:text-accent"
              >
                ← 返回工作台
              </button>
              <span className="truncate text-xs text-muted">导览 · {activeTour?.title ?? ''}</span>
            </div>
          )}
          {/* v1.2 票 01 — 体检面自带「未选库」态，故置于 noRepo 兜底之前：
              ?mode=scan 选库前后一致落在体检骨架（深链不再是「inert behind
              the topo guide」的例外）。票 02 接入数据面（scan REST + 精度摘要）。 */}
          {view === 'scan' ? (
            <ScanHealthView repo={currentRepo} client={client} onNavigate={inspector.openFile} />
          ) : view === 'snippet' ? (
            /* v1.4 票 02 — 片段分析：无仓库也可达，故置于 noRepo 兜底之前。 */
            <SnippetView client={client} onBack={() => setView('topo')} />
          ) : view === 'audit' ? (
            /* 票 04 — Agent 活动：工作台级 MCP 审计读数，不依赖选中仓库
               （入口在 TopBar 更多操作菜单，深链 ?mode=audit）。 */
            <AgentActivityView client={client} />
          ) : noRepo || view === 'topo' ? (
            <Canvas
              repo={currentRepo}
              anchors={canvasAnchors}
              traceSteps={canvasTraceSteps}
              traceEmpty={canvasTraceEmpty}
              noTopApi={canvasNoTopApi}
              onNavigate={inspector.openFile}
              deepLinkFocus={deepLink.focus}
              deepLinkTraceId={deepLink.traceId}
              focusRequest={paletteFocus}
              /* v1.2 票 08（R4-7）— 概览层：dashboard 是 useDashboard 的全局
                 数据，只透传不重复请求；radar 由 RepoOverview 自取。 */
              client={client}
              dashboard={dashboard}
              dashboardLoading={dashboardLoading}
              dashboardError={dashboardError}
              onRetryDashboard={refreshDashboard}
              onTraceApi={handleTrace}
              onTraceSymbol={traceSymbol}
              traceOrigin={traceOrigin}
              onLoadSample={handleLoadSample}
              onTrySnippet={() => setView('snippet')}
            />
          ) : view === 'tour' && activeTour ? (
            <TourPlayer
              key={activeTour.id}
              tour={activeTour}
              onNavigate={inspector.openFile}
              onBack={goTopology}
            />
          ) : view === 'gate' ? (
            <CiGateView
              repo={currentRepo}
              dashboard={dashboard}
              client={client}
              onNavigate={inspector.openFile}
              onOpenDelta={() => setView('delta')}
              onOpenScan={() => setView('scan')}
              onCopyAgentContext={handleCopyAgentContext}
              onExportHtml={handleExportHtml}
              llmMode={runtime.llm.mode}
            />
          ) : view === 'chat' ? (
            <ChatView
              // 切库重挂载（review P1-1）：sessions/entries/input 全部随 repoId 归零，
              // 草稿只在 repoId 归属匹配时注入。
              key={repoId}
              client={client}
              repoId={repoId}
              repoName={currentRepo?.name ?? null}
              modelInfo={modelInfo}
              onSwitchModel={switchModel}
              draftReady={draftReady}
              onDismissDraftReady={clearDraftReady}
              onNavigate={(symbol) => {
                // Same deterministic call-chain entry as the Dashboard Top API
                // click and the topo hub click (v1.2 票 08): one implementation.
                traceSymbol(symbol);
              }}
              onBackToWorkbench={() => setView('topo')}
              onSend={chatGuardSend}
              // v0.26-A ticket 02 (Q3)：方案摘要卡 → 规范演进之桥
              onOpenEvolution={goEvolution}
              // v0.27-UI ticket 02 (U3)：AskDock 草稿预填（不自动发送），repoId 匹配才注入
              initialDraft={askDraft && askDraft.repoId === repoId ? askDraft.text : undefined}
              onDraftConsumed={clearAskDraft}
              traceSteps={canvasTraceSteps}
              repoCommit={currentRepo?.commit ?? null}
              llmMode={runtime.llm.mode}
            />
          ) : view === 'delta' ? (
            <ArchitectureDeltaView
              repo={currentRepo}
              client={client}
              scanClient={client}
              onNavigate={inspector.openFile}
            />
          ) : view === 'evolve' ? (
            <EvolutionView
              repo={currentRepo}
              session={evolutionSession}
              onNavigate={inspector.openFile}
              client={client}
            />
          ) : (
            <DashboardView
              repoName={currentRepo?.name ?? null}
              dashboard={dashboard}
              loading={dashboardLoading}
              error={dashboardError}
              onRetry={refreshDashboard}
              onTrace={handleTrace}
              onNavigate={inspector.openFile}
              // v1.2 票 04④（V27-5）：查调用链=聚焦首条 Top API 的确定性链路
              //（复用行点击的同一路径）；无候选时退化为仅切拓扑视图。
              onTraceTop={() => {
                const top = dashboard?.topApis?.[0];
                if (top) handleTrace(top);
                else setView('topo');
              }}
            />
          )}
          {/* v0.27-UI ticket 02 (U3)：全局常驻对话条——chat 视图自带 composer 故隐藏；
              无库无可问；tour 播放器沉浸动线不打断（review P2-4）；窄屏 Inspector 抽屉
              打开时由遮罩层自然盖住（mask 而非卸载，票 Comments 已记裁决）。 */}
          {!noRepo &&
            view !== 'chat' &&
            view !== 'tour' &&
            (view === 'topo' || view === 'gate' || view === 'scan' || view === 'metrics') && (
            <AskDock
              key={repoId}
              repoName={currentRepo?.name ?? ''}
              onSubmit={(question) => {
                if (!repoId) return;
                setAskDraft({ repoId, text: question });
                setView('chat');
              }}
            />
          )}
        </div>
        <Inspector
          repoName={currentRepo?.name ?? null}
          repo={currentRepo}
          file={inspector.file}
          text={inspector.text}
          loading={inspector.loading}
          error={inspector.error}
          glow={inspector.glow}
          symbolName={inspector.symbolName}
          onBack={inspector.goBack}
          onForward={inspector.goForward}
          canGoBack={inspector.canGoBack}
          canGoForward={inspector.canGoForward}
          open={inspectorOpen}
          onClose={() => setInspectorOpen(false)}
          onCopyAgentContext={handleCopyAgentContext}
          onExportHtml={handleExportHtml}
          usage={totalUsage}
          slices={canvasAnchors}
          reverseDeps={reverseDeps}
          subgraph={subgraph}
          subgraphDepths={subgraphDepths}
          onSubgraphDepthsChange={setSubgraphDepths}
          onOpenFile={inspector.openFile}
          onBackToDashboard={goTopology}
          persistent={inspectorPersistent}
          showMaskingCard={view === 'chat'}
        />
      </div>
      <CopyMaskingToast trigger={maskingToastAt} />
      {currentRepo?.name === 'demo-polyglot' && (
        <span
          aria-hidden="true"
          className="pointer-events-none fixed bottom-1.5 right-2 z-20 text-micro text-muted/50"
        >
          演示数据
        </span>
      )}
      <footer
        data-testid="footer-status"
        className="sr-only"
      >
        <span className="min-w-0 truncate">{currentRepo?.localPath ?? '未连接仓库'}</span>
        <span className="flex shrink-0 items-center gap-3">
          <span>{currentRepo ? `${currentRepo.fileCount} 个文件` : ''}</span>
          <span>{currentRepo ? `${currentRepo.symbolCount} 个符号` : ''}</span>
          <span className="font-medium text-accent">Local-First</span>
        </span>
      </footer>
    </div>
  );
}
