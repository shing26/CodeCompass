import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EvolutionView } from './EvolutionView';
import { useEvolutionSession } from '../hooks/useEvolutionSession';
import type { EvolveStreamLike } from '../client/RepoQAClient';
import type {
  EvolveEvent,
  ModuleEvolutionResult,
  Repo,
  WorkbenchCardRow
} from '../types';

vi.mock('../client/mermaidRenderer', () => ({
  renderMermaid: vi.fn(async () => '<svg id="d"><text>OrderService.create</text></svg>')
}));

const repo: Repo = {
  id: 'repo-1',
  name: 'petclinic',
  localPath: 'C:/projects/petclinic',
  branch: 'main',
  status: 'ready',
  fileCount: 40,
  symbolCount: 200,
  commit: 'abc1234',
  createdAt: '2026-08-21T00:00:00.000Z',
  updatedAt: '2026-08-21T00:00:00.000Z'
};

const repoB: Repo = { ...repo, id: 'repo-2', name: 'other-repo', commit: 'def5678' };
const reindexed: Repo = { ...repo, commit: 'fff0000' };

const extendResult: ModuleEvolutionResult = {
  schemaVersion: 1,
  repoId: 'repo-1',
  intentType: 'EXTEND',
  target: 'OrderService.create',
  riskLevel: 'MEDIUM',
  blastRadius: {
    impactedCallersCount: 2,
    impactedRoutes: ['GET /api/orders'],
    impactedComponents: [],
    orphanedSymbols: []
  },
  checklists: [
    {
      category: 'SERVICE',
      action: 'CREATE',
      filePath: 'src/main/java/com/demo/order/OrderExportService.java',
      description: '新建导出服务'
    }
  ],
  conventions: {
    repoId: 'repo-1',
    sampledAt: '2026-09-01T00:00:00.000Z',
    axes: [
      {
        axis: 'return_wrapping',
        supported: true,
        verdict: 'Controller methods return unified wrapper ApiResult<T>',
        primary: 'ApiResult',
        coverage: { match: 5, total: 5 },
        anchors: [{ file: 'src/OrderController.java', line: 12, symbol: 'OrderController.list' }],
        dissidents: [{ file: 'src/LegacyController.java', line: 30, symbol: 'LegacyController.raw' }]
      }
    ]
  },
  placement: {
    packagePath: 'com.demo.order',
    files: [{ filePath: 'src/main/java/com/demo/order/OrderExportService.java', role: 'single' }],
    injection: {
      style: 'constructor',
      // V27-29 single source: contracts declares codeSnippet (the server's
      // actual emission, engine:456-465) — the old `signature` field was a
      // web-mirror invention the server never sent (dead UI branch removed).
      codeSnippet: 'private final OrderRepository orderRepository'
    },
    handlerSignature: 'public ApiResult<String> export(Order order)',
    basedOn: [{ axis: 'return_wrapping', verdict: 'ApiResult<T>' }]
  },
  risks: [
    {
      kind: 'transaction-warning',
      message: '导出属耗时 I/O,不应挂在事务边界内',
      suggestion: '发布 SPRING_EVENT_ASYNC 事件,事务提交后处理'
    }
  ],
  // contracts-required (engine always emits it, [] when none detected).
  transactionBoundaries: [],
  cockpitDeepLink: '/?repo=repo-1'
};

function stageFrames(runner: string): EvolveEvent[] {
  return [
    { type: 'stage', payload: { stage: 'intent_parse', label: '需求理解', status: 'running' } },
    {
      type: 'stage',
      payload: {
        stage: 'intent_parse',
        label: '需求理解',
        status: 'done',
        intentEcho: {
          intentType: 'EXTEND',
          rawKeyword: '订单',
          extensionGoal: 'Excel 导出',
          resolvedTarget: 'OrderService.create',
          alternatives: [
            { symbol: 'OrderService.create', score: 78 },
            { symbol: 'ExportService', score: 62 }
          ],
          parsedBy: 'fallback'
        }
      }
    },
    { type: 'stage', payload: { stage: 'target_resolve', label: '目标定位', status: 'running' } },
    { type: 'stage', payload: { stage: 'target_resolve', label: '目标定位', status: 'done' } },
    { type: 'stage', payload: { stage: 'convention_scan', label: '代码惯例扫描', status: 'running' } },
    { type: 'stage', payload: { stage: 'pipeline', label: runner, status: 'running' } },
    { type: 'stage', payload: { stage: 'convention_scan', label: '代码惯例扫描', status: 'done' } },
    { type: 'stage', payload: { stage: 'pipeline', label: runner, status: 'done' } },
    { type: 'stage', payload: { stage: 'diagram', label: '图表生成', status: 'running' } },
    { type: 'stage', payload: { stage: 'diagram', label: '图表生成', status: 'done' } },
    {
      type: 'done',
      payload: {
        intentEcho: {
          intentType: 'EXTEND',
          rawKeyword: '订单',
          extensionGoal: 'Excel 导出',
          resolvedTarget: 'OrderService.create',
          alternatives: [
            { symbol: 'OrderService.create', score: 78 },
            { symbol: 'ExportService', score: 62 }
          ],
          parsedBy: 'fallback'
        },
        result: extendResult,
        mermaid: 'flowchart LR\n  OrderService.create --> OrderRepository.save',
        commit: 'abc1234'
      }
    }
  ];
}

const echoFrames = stageFrames('方案生成');

/**
 * Scripted evolve stream with a manually-fired connect() — lets a test hold
 * the stream open mid-run (no done frame) to drive follow-up interactions.
 */
function scriptedStream(frames: EvolveEvent[], auto = true): EvolveStreamLike & { fire: () => void } {
  let onFrame: ((event: EvolveEvent) => void) | undefined;
  let onDone: (() => void) | undefined;
  let fired = false;
  return {
    onEvent(fn) {
      onFrame = fn;
      return () => undefined;
    },
    onError(_fn) {
      return () => undefined;
    },
    onDone(fn) {
      onDone = fn;
      return () => undefined;
    },
    connect: async () => {
      if (!auto || fired) return;
      fired = true;
      for (const frame of frames) onFrame?.(frame);
      onDone?.();
    },
    close: vi.fn(),
    fire: () => {
      fired = true;
      for (const frame of frames) onFrame?.(frame);
      onDone?.();
    }
  };
}

function makeClient(streams: (EvolveStreamLike & { fire?: () => void })[]) {
  return {
    evolveStream: vi.fn(() => streams.shift() ?? scriptedStream([])),
    queryRepo: vi.fn(),
    // Ticket 03 hydrate replay — default empty unless a test seeds rows.
    getWorkbenchCards: vi.fn(async () => [] as WorkbenchCardRow[])
  };
}

/** Host render: the session hook is App-owned, so tests mount it the same way. */
function SessionHost({
  client,
  repo: currentRepo,
  onNavigate,
  radarClient
}: {
  client: ReturnType<typeof makeClient>;
  repo: Repo | null;
  onNavigate?: (file: string, line: number) => void;
  /** R3-Bug-01 — optional radar-capable client for the dynamic placeholder. */
  radarClient?: unknown;
}) {
  const session = useEvolutionSession(client as never, currentRepo);
  return (
    <EvolutionView
      repo={currentRepo}
      session={session}
      onNavigate={onNavigate}
      client={radarClient as never}
    />
  );
}

describe('EvolutionView (Issue 24 / Ticket 24.5 — artifact stream)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('delivers the first card, then keeps a follow-up intent in the same stream', async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    const client = makeClient([
      scriptedStream(echoFrames),
      scriptedStream(stageFrames('影响面方案'))
    ]);
    render(<SessionHost client={client} repo={repo} onNavigate={onNavigate} />);

    await user.type(screen.getByTestId('evolve-intent'), '给订单模块加 Excel 导出');
    await user.click(screen.getByTestId('evolve-run'));

    // First card delivered with artifacts.
    await waitFor(() => expect(screen.getByTestId('evolve-card-done')).toBeInTheDocument());
    const placement = screen.getByTestId('evolve-placement');
    expect(placement).toHaveTextContent('OrderExportService.java');
    expect(placement).toHaveTextContent('constructor');
    expect(placement).toHaveTextContent('public ApiResult<String> export(Order order)');
    expect(screen.getByTestId('evolve-conventions')).toHaveTextContent('5/5');
    expect(screen.getByTestId('evolve-risks')).toHaveTextContent('事务解耦');
    expect(screen.getByTestId('evolve-checklists')).toHaveTextContent('OrderExportService.java');
    expect(screen.getByTestId('evolve-diagram')).toBeInTheDocument();

    // v0.26-A ticket 03 (Q5)：卡型名一一对应 glossary 四段、旧名退场——
    // 现名：方案清单 / 方案·变更 / 风险 Checklist。
    expect(screen.getByTestId('evolve-placement')).toHaveTextContent('方案清单');
    expect(screen.getByTestId('evolve-checklists')).toHaveTextContent('方案·变更');
    expect(screen.getByTestId('evolve-risks')).toHaveTextContent('风险 Checklist');
    // 旧词分写构造=copy-guard 封条自豁免
    expect(screen.getByTestId('evolution-view').textContent).not.toMatch(
      new RegExp(['落' + '位方案', '落' + '位表', '变更清单', '风险与建议', '死代码级联', '约定' + '冲突', '推演' + '卡'].join('|'))
    );
    // 步骤②③独立正向断言（review P2：不靠全树负断言兜措辞）
    expect(screen.getByTestId('scenario-guide')).toHaveTextContent('引擎扫描代码惯例冲突');
    expect(screen.getByTestId('scenario-guide')).toHaveTextContent(
      '产出方案清单、死代码清单与风险 Checklist；引擎只读，改动由你执行'
    );

    // Stream header shows the isolation key and one card.
    expect(screen.getByTestId('evolution-view')).toHaveTextContent('abc1234');
    expect(screen.getByTestId('evolution-view')).toHaveTextContent('1 张方案卡');

    // Follow-up: the input is promoted to a follow-up box and delivers card #2.
    await user.type(screen.getByTestId('evolve-intent'), '排查这次改动对调用方的影响');
    await user.click(screen.getByTestId('evolve-run'));

    await waitFor(() => expect(client.evolveStream).toHaveBeenCalledTimes(2));
    expect(client.evolveStream).toHaveBeenLastCalledWith('repo-1', '排查这次改动对调用方的影响', undefined);
    await waitFor(() => expect(screen.getByTestId('evolution-view')).toHaveTextContent('2 张方案卡'));
    // Cards keep delivery order and both stay in the timeline.
    expect(screen.getByText('给订单模块加 Excel 导出')).toBeInTheDocument();
    expect(screen.getByText('排查这次改动对调用方的影响')).toBeInTheDocument();

    // v1.2.x（V12-3）：fallback 解析的卡在**折叠态**就带降级徽章——不展开即可
    // 识别产物是引擎规则解析（LLM 不可用时的降级），不必进 echo 详情区。
    const fallbackBadges = screen.getAllByTestId('evolve-fallback-badge');
    expect(fallbackBadges.length).toBeGreaterThan(0);
    expect(fallbackBadges[0]).toHaveTextContent('LLM 不可用 · 引擎规则解析');

    // History is collapsed, latest is expanded.
    const toggles = screen.getAllByTestId('evolve-card-toggle');
    expect(toggles).toHaveLength(2);
    expect(toggles[0]).toHaveTextContent('展开');
    expect(toggles[1]).toHaveTextContent('收起');
    // Only the expanded (latest) card exposes the artifact cards.
    expect(screen.getAllByTestId('evolve-placement')).toHaveLength(1);

    // Deep-link still works from the latest card.
    await user.click(screen.getAllByText('src/main/java/com/demo/order/OrderExportService.java')[0]);
    expect(onNavigate).toHaveBeenCalledWith('src/main/java/com/demo/order/OrderExportService.java', 1);
  });

  it('names a real hub symbol in the example placeholder when a client is available (R3-Bug-01)', async () => {
    const radarClient = {
      radar: vi.fn(async () => ({
        schemaVersion: 1,
        repoId: 'repo-1',
        matchedAnchors: [],
        hubNodes: [
          { symbol: 'OrderController', inDegree: 9, outDegree: 2, pagerank: 0.5, role: 'hub' }
        ],
        topApis: [],
        persistenceEntities: []
      }))
    };
    render(<SessionHost client={makeClient([])} repo={repo} radarClient={radarClient} />);
    await waitFor(() =>
      expect(screen.getByTestId('evolve-intent')).toHaveAttribute(
        'placeholder',
        '给OrderController加 Excel 导出'
      )
    );
    expect(radarClient.radar).toHaveBeenCalledWith('repo-1', '');
  });

  it('keeps the generic placeholder without a radar client (R3-Bug-01)', () => {
    render(<SessionHost client={makeClient([])} repo={repo} />);
    expect(screen.getByTestId('evolve-intent')).toHaveAttribute(
      'placeholder',
      '给订单模块加 Excel 导出'
    );
  });

  it('switching repos opens a new stream and never mixes cards', async () => {
    const user = userEvent.setup();
    const client = makeClient([scriptedStream(echoFrames)]);
    const { rerender } = render(<SessionHost client={client} repo={repo} />);

    await user.type(screen.getByTestId('evolve-intent'), '给订单模块加 Excel 导出');
    await user.click(screen.getByTestId('evolve-run'));
    await waitFor(() => expect(screen.getByTestId('evolve-card-done')).toBeInTheDocument());
    expect(screen.getByTestId('evolution-view')).toHaveTextContent('1 张方案卡');

    // Repo switch → the stream flips to repo-2's empty bucket.
    rerender(<SessionHost client={client} repo={repoB} />);
    expect(screen.getByTestId('evolution-view')).toHaveTextContent('方案流未开始');
    expect(screen.queryByText('给订单模块加 Excel 导出')).not.toBeInTheDocument();

    // …and back to repo-1: the bucket persisted (in-memory v1).
    rerender(<SessionHost client={client} repo={repo} />);
    expect(screen.getByTestId('evolution-view')).toHaveTextContent('1 张方案卡');
    expect(screen.getByText('给订单模块加 Excel 导出')).toBeInTheDocument();
  });

  it('re-index (commit change) opens a new stream for the same repo', async () => {
    const user = userEvent.setup();
    const client = makeClient([scriptedStream(echoFrames)]);
    const { rerender } = render(<SessionHost client={client} repo={repo} />);

    await user.type(screen.getByTestId('evolve-intent'), '给订单模块加 Excel 导出');
    await user.click(screen.getByTestId('evolve-run'));
    await waitFor(() => expect(screen.getByTestId('evolve-card-done')).toBeInTheDocument());

    rerender(<SessionHost client={client} repo={reindexed} />);
    expect(screen.getByTestId('evolution-view')).toHaveTextContent('fff0000');
    expect(screen.getByTestId('evolution-view')).toHaveTextContent('方案流未开始');
    expect(screen.queryByText('给订单模块加 Excel 导出')).not.toBeInTheDocument();

    // The old (repoId, commit) bucket is still there when the commit reverts.
    rerender(<SessionHost client={client} repo={repo} />);
    expect(screen.getByTestId('evolution-view')).toHaveTextContent('1 张方案卡');
  });

  it('an in-flight card is marked interrupted when the stream switches', async () => {
    const user = userEvent.setup();
    const manual = scriptedStream(echoFrames, false);
    const client = makeClient([manual]);
    const { rerender } = render(<SessionHost client={client} repo={repo} />);

    await user.type(screen.getByTestId('evolve-intent'), '给订单模块加 Excel 导出');
    await user.click(screen.getByTestId('evolve-run'));
    expect(screen.getByTestId('evolve-card-live')).toBeInTheDocument();

    // Switch away mid-run: the interrupted card is finalized as an error.
    rerender(<SessionHost client={client} repo={repoB} />);
    expect(screen.queryByTestId('evolve-card-live')).not.toBeInTheDocument();

    rerender(<SessionHost client={client} repo={repo} />);
    expect(screen.getByTestId('evolve-card-failed')).toBeInTheDocument();
    expect(screen.getByTestId('evolution-view')).toHaveTextContent('会话已切换，方案生成中断。');
  });

  it('correction-pill alternative re-delivery appends a new card with the pinned target', async () => {
    const user = userEvent.setup();
    const client = makeClient([
      scriptedStream(echoFrames),
      scriptedStream(stageFrames('备选重投'))
    ]);
    render(<SessionHost client={client} repo={repo} />);

    await user.type(screen.getByTestId('evolve-intent'), '给订单模块加 Excel 导出');
    await user.click(screen.getByTestId('evolve-run'));
    await waitFor(() => expect(screen.getByTestId('evolve-card-done')).toBeInTheDocument());

    await user.click(screen.getByTestId('evolve-alt-ExportService'));
    await waitFor(() => expect(client.evolveStream).toHaveBeenCalledTimes(2));
    expect(client.evolveStream).toHaveBeenLastCalledWith('repo-1', '给订单模块加 Excel 导出', 'ExportService');
    await waitFor(() => expect(screen.getByTestId('evolution-view')).toHaveTextContent('2 张方案卡'));
  });

  it('renders the structured conventionConflict card and recovers', async () => {
    const user = userEvent.setup();
    const conflictFrames: EvolveEvent[] = [
      { type: 'stage', payload: { stage: 'intent_parse', label: '需求理解', status: 'running' } },
      { type: 'stage', payload: { stage: 'intent_parse', label: '需求理解', status: 'done' } },
      { type: 'stage', payload: { stage: 'target_resolve', label: '目标定位', status: 'running' } },
      { type: 'stage', payload: { stage: 'target_resolve', label: '目标定位', status: 'done' } },
      { type: 'stage', payload: { stage: 'convention_scan', label: '代码惯例扫描', status: 'running' } },
      { type: 'stage', payload: { stage: 'pipeline', label: '方案生成', status: 'running' } },
      {
        type: 'error',
        payload: {
          error: 'Convention conflict on return_wrapping: intent fights the STRICT convention "ApiResult<T>".',
          conventionConflict: {
            axis: 'return_wrapping',
            verdict: 'Controller methods return unified wrapper ApiResult<T>',
            coverage: { match: 5, total: 5 },
            anchors: [{ file: 'src/OrderController.java', line: 12, symbol: 'OrderController.list' }],
            suggestion: 'Return ApiResult<T> from the new handler.'
          }
        }
      }
    ];
    const client = makeClient([scriptedStream(conflictFrames)]);
    render(<SessionHost client={client} repo={repo} />);

    await user.type(screen.getByTestId('evolve-intent'), '给 OrderController 加裸返回');
    await user.click(screen.getByTestId('evolve-run'));

    const conflict = await waitFor(() => screen.getByTestId('evolve-conflict'));
    expect(conflict).toHaveTextContent('返回值包装');
    expect(conflict).toHaveTextContent('5/5');
    expect(conflict).toHaveTextContent('Return ApiResult<T> from the new handler.');
    expect(screen.queryByTestId('evolve-placement')).not.toBeInTheDocument();
    expect(screen.getByTestId('evolve-card-failed')).toBeInTheDocument();

    // Stream finished — typing a corrective intent re-enables the run button.
    expect(screen.getByTestId('evolve-run')).toBeDisabled();
    await user.type(screen.getByTestId('evolve-intent'), '改回 ApiResult 包装再重投');
    expect(screen.getByTestId('evolve-run')).toBeEnabled();
  });

  it('lists the DEPRECATE dead-code cascade with source anchors', async () => {
    const user = userEvent.setup();
    const deprecateResult: ModuleEvolutionResult = {
      ...extendResult,
      intentType: 'DEPRECATE',
      placement: undefined,
      risks: [],
      blastRadius: {
        impactedCallersCount: 0,
        impactedRoutes: [],
        impactedComponents: [],
        orphanedSymbols: [
          { name: 'OrderRepository.findAll', filePath: 'src/main/java/com/demo/order/OrderRepository.java', line: 9 }
        ]
      }
    };
    const frames: EvolveEvent[] = [
      { type: 'stage', payload: { stage: 'intent_parse', label: '需求理解', status: 'running' } },
      { type: 'stage', payload: { stage: 'intent_parse', label: '需求理解', status: 'done' } },
      { type: 'stage', payload: { stage: 'target_resolve', label: '目标定位', status: 'running' } },
      { type: 'stage', payload: { stage: 'target_resolve', label: '目标定位', status: 'done' } },
      { type: 'stage', payload: { stage: 'convention_scan', label: '代码惯例扫描', status: 'running' } },
      { type: 'stage', payload: { stage: 'pipeline', label: '方案生成', status: 'running' } },
      { type: 'stage', payload: { stage: 'convention_scan', label: '代码惯例扫描', status: 'done' } },
      { type: 'stage', payload: { stage: 'pipeline', label: '方案生成', status: 'done' } },
      { type: 'stage', payload: { stage: 'diagram', label: '图表生成', status: 'running' } },
      { type: 'stage', payload: { stage: 'diagram', label: '图表生成', status: 'done' } },
      {
        type: 'done',
        payload: {
          intentEcho: {
            intentType: 'DEPRECATE',
            rawKeyword: '订单',
            resolvedTarget: 'OrderRepository',
            alternatives: [{ symbol: 'OrderRepository', score: 90 }],
            parsedBy: 'fallback'
          },
          result: deprecateResult,
          commit: 'abc1234'
        }
      }
    ];
    const onNavigate = vi.fn();
    const client = makeClient([scriptedStream(frames)]);
    render(<SessionHost client={client} repo={repo} onNavigate={onNavigate} />);

    await user.type(screen.getByTestId('evolve-intent'), '下线订单模块');
    await user.click(screen.getByTestId('evolve-run'));

    const dead = await waitFor(() => screen.getByTestId('evolve-deadcode'));
    expect(dead).toHaveTextContent('OrderRepository.findAll');
    expect(screen.queryByTestId('evolve-placement')).not.toBeInTheDocument();
    // review P1：DEPRECATE 的 checklist 区不得顶『方案·变更』牌（EXTEND 语境专属小节名）
    expect(screen.getByTestId('evolve-checklists')).toHaveTextContent('下线清单');
    expect(screen.getByTestId('evolve-checklists').textContent).not.toMatch(
      new RegExp('落' + '位表')
    );

    await user.click(screen.getByText('src/main/java/com/demo/order/OrderRepository.java:9'));
    expect(onNavigate).toHaveBeenCalledWith(
      'src/main/java/com/demo/order/OrderRepository.java:9',
      9
    );
  });

  it('collapses and re-expands a history card on toggle', async () => {
    const user = userEvent.setup();
    const client = makeClient([
      scriptedStream(echoFrames),
      scriptedStream(stageFrames('影响面方案'))
    ]);
    render(<SessionHost client={client} repo={repo} />);

    await user.type(screen.getByTestId('evolve-intent'), '给订单模块加 Excel 导出');
    await user.click(screen.getByTestId('evolve-run'));
    await waitFor(() => expect(screen.getByTestId('evolve-card-done')).toBeInTheDocument());

    await user.type(screen.getByTestId('evolve-intent'), '排查影响面');
    await user.click(screen.getByTestId('evolve-run'));
    await waitFor(() => expect(screen.getByTestId('evolution-view')).toHaveTextContent('2 张方案卡'));
    expect(screen.getAllByTestId('evolve-placement')).toHaveLength(1);

    // Re-open the history card — now both artifact sets are on screen.
    const toggleOf = (index: number) => screen.getAllByTestId('evolve-card-toggle')[index];
    await user.click(toggleOf(0));
    expect(screen.getAllByTestId('evolve-placement')).toHaveLength(2);

    // Collapse it again.
    await user.click(toggleOf(0));
    expect(screen.getAllByTestId('evolve-placement')).toHaveLength(1);
  });

  it('shows the empty state without a repo', () => {
    const client = makeClient([]);
    render(<SessionHost client={client} repo={null} />);
    expect(screen.getByTestId('evolution-empty')).toBeInTheDocument();
  });

  it('hydrates persisted cards from the server stream on bucket switch (Ticket 03)', async () => {
    const persistedRows: WorkbenchCardRow[] = [
      {
        id: '3',
        seq: 1,
        kind: 'evolve',
        intent: '为订单服务加导出',
        status: 'done',
        echo: {
          intentType: 'EXTEND',
          rawKeyword: '订单',
          resolvedTarget: 'OrderService.create',
          alternatives: [],
          parsedBy: 'fallback'
        },
        result: extendResult,
        mermaid: null,
        error: null,
        createdAt: '2026-09-01T00:00:00.000Z'
      },
      {
        id: '5',
        seq: 2,
        kind: 'evolve',
        intent: '下线订单导出',
        status: 'error',
        mermaid: null,
        error: '计划冲突',
        conflict: {
          axis: 'return_wrapping',
          verdict: '不一致',
          anchors: [],
          suggestion: '统一 ApiResult'
        },
        createdAt: '2026-09-01T00:01:00.000Z'
      }
    ];
    const client = makeClient([]);
    (client.getWorkbenchCards as ReturnType<typeof vi.fn>).mockResolvedValue(persistedRows);

    render(<SessionHost client={client} repo={repo} />);
    // Hydrate is async — wait for the replayed cards to surface.
    await waitFor(() => {
      expect(screen.getByText('为订单服务加导出')).toBeInTheDocument();
    });
    expect(screen.getByText('下线订单导出')).toBeInTheDocument();
    expect(screen.getByTestId('evolve-card-done')).toBeInTheDocument();
    expect(screen.getByTestId('evolve-card-failed')).toBeInTheDocument();
    // The in-flight stream surface stays quiet — hydrate only replays.
    expect(client.evolveStream).not.toHaveBeenCalled();
    // Hydrate pins the bucket's physical commit stream.
    expect(client.getWorkbenchCards).toHaveBeenCalledWith('repo-1', 'abc1234');
  });

  it('replays a live done delivery under the server card id (Ticket 03)', async () => {
    const user = userEvent.setup();
    // Only THIS delivery carries cardId — the shared fixture must stay
    // untagged or multi-delivery tests would adopt colliding ids.
    const frames = echoFrames.map((frame) =>
      frame.type === 'done'
        ? { ...frame, payload: { ...frame.payload, cardId: '77', cardSeq: 1 } }
        : frame
    );
    const client = makeClient([scriptedStream(frames)]);
    render(<SessionHost client={client} repo={repo} />);

    await user.type(screen.getByTestId('evolve-intent'), '为订单服务加导出');
    await user.click(screen.getByTestId('evolve-run'));

    await waitFor(() => {
      expect(screen.getByTestId('evolve-card-done')).toBeInTheDocument();
    });
    // The done payload carries cardId '77' — the article testid adopts it.
    expect(screen.getByTestId('77')).toBeInTheDocument();
  });

  // -------------------------------------------------------------------------
  // C7 — cancel a running evolution / retry a terminal one.
  // -------------------------------------------------------------------------

  it('stops a running delivery: cancelled card, no completed artifact, stream closed, then resubmits (AC1)', async () => {
    const user = userEvent.setup();
    const held = scriptedStream(echoFrames, false);
    const next = scriptedStream(echoFrames);
    const client = makeClient([held, next]);
    render(<SessionHost client={client} repo={repo} />);

    await user.type(screen.getByTestId('evolve-intent'), '给订单模块加 Excel 导出');
    await user.click(screen.getByTestId('evolve-run'));
    expect(screen.getByTestId('evolve-card-live')).toBeInTheDocument();
    expect(screen.getByTestId('evolve-cancel')).toBeInTheDocument();

    await user.click(screen.getByTestId('evolve-cancel'));

    // The wait state ends immediately and the card is cancelled — never done.
    expect(screen.queryByTestId('evolve-card-live')).not.toBeInTheDocument();
    expect(screen.getByTestId('evolve-card-cancelled')).toBeInTheDocument();
    expect(screen.queryByTestId('evolve-card-done')).not.toBeInTheDocument();
    expect(screen.queryByTestId('evolve-placement')).not.toBeInTheDocument();
    expect(screen.queryByTestId('evolve-cancel')).not.toBeInTheDocument();
    expect(held.close).toHaveBeenCalled();

    // Frames already queued before the abort must not resurrect the card.
    act(() => held.fire());
    expect(screen.queryByTestId('evolve-card-done')).not.toBeInTheDocument();
    expect(screen.getByTestId('evolve-card-cancelled')).toBeInTheDocument();

    // The session is free again: a fresh delivery goes out normally.
    await user.type(screen.getByTestId('evolve-intent'), '换一个意图再来');
    expect(screen.getByTestId('evolve-run')).toBeEnabled();
    await user.click(screen.getByTestId('evolve-run'));
    expect(client.evolveStream).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.getByTestId('evolve-card-done')).toBeInTheDocument());
  });

  it('retries a failed card exactly once with the same intent and target, and cannot stack in flight (AC2)', async () => {
    const user = userEvent.setup();
    const failing = scriptedStream([{ type: 'error', payload: { error: '管道失败' } }]);
    const heldRetry = scriptedStream(echoFrames, false);
    const client = makeClient([failing, heldRetry]);
    render(<SessionHost client={client} repo={repo} />);

    await user.type(screen.getByTestId('evolve-intent'), '给订单模块加 Excel 导出');
    await user.click(screen.getByTestId('evolve-run'));

    const retryButton = await waitFor(() => screen.getByTestId('evolve-retry'));
    expect(retryButton).toBeEnabled();
    await user.click(retryButton);

    // Exactly one re-submit, same intent (and target when the card had one).
    expect(client.evolveStream).toHaveBeenCalledTimes(2);
    expect(client.evolveStream).toHaveBeenLastCalledWith(
      'repo-1',
      '给订单模块加 Excel 导出',
      undefined
    );

    // In flight: the retry control is disabled and a click adds no delivery.
    expect(screen.getByTestId('evolve-card-live')).toBeInTheDocument();
    const retryWhileRunning = screen.getByTestId('evolve-retry');
    expect(retryWhileRunning).toBeDisabled();
    await user.click(retryWhileRunning);
    expect(client.evolveStream).toHaveBeenCalledTimes(2);

    act(() => heldRetry.fire());
    await waitFor(() => expect(screen.getByTestId('evolve-card-done')).toBeInTheDocument());
  });

  it('retries with the pinned target of the failed card (AC2)', async () => {
    const user = userEvent.setup();
    // #1 succeeds (offers the Correction Pill), #2 re-delivers with a pinned
    // target and fails, #3 is the retry of that failed delivery.
    const client = makeClient([
      scriptedStream(echoFrames),
      scriptedStream([{ type: 'error', payload: { error: '目标未定位' } }]),
      scriptedStream(echoFrames)
    ]);
    render(<SessionHost client={client} repo={repo} />);

    await user.type(screen.getByTestId('evolve-intent'), '给订单模块加 Excel 导出');
    await user.click(screen.getByTestId('evolve-run'));
    await waitFor(() => expect(screen.getByTestId('evolve-card-done')).toBeInTheDocument());

    // Correction-Pill switch pins ExportService; that delivery fails.
    await user.click(screen.getByTestId('evolve-alt-ExportService'));
    await waitFor(() => expect(client.evolveStream).toHaveBeenCalledTimes(2));
    expect(client.evolveStream).toHaveBeenLastCalledWith(
      'repo-1',
      '给订单模块加 Excel 导出',
      'ExportService'
    );

    await user.click(await waitFor(() => screen.getByTestId('evolve-retry')));
    expect(client.evolveStream).toHaveBeenCalledTimes(3);
    // Retry reuses the failed card's pinned target, not a bare intent.
    expect(client.evolveStream).toHaveBeenLastCalledWith(
      'repo-1',
      '给订单模块加 Excel 导出',
      'ExportService'
    );
  });

  it('cancelling a run in one bucket leaves other (repoId, commit) buckets untouched (AC3)', async () => {
    const user = userEvent.setup();
    const heldA = scriptedStream(echoFrames, false);
    const heldB = scriptedStream(echoFrames, false);
    const client = makeClient([heldA, heldB]);
    const { rerender } = render(<SessionHost client={client} repo={repo} />);

    // A delivery is running in repo-1's bucket.
    await user.type(screen.getByTestId('evolve-intent'), '仓库一意图');
    await user.click(screen.getByTestId('evolve-run'));
    expect(screen.getByTestId('evolve-card-live')).toBeInTheDocument();

    // Switching buckets interrupts repo-1's run (existing semantics) …
    rerender(<SessionHost client={client} repo={repoB} />);
    expect(screen.queryByTestId('evolve-card-live')).not.toBeInTheDocument();

    // … and a run in repo-2 is then cancelled on its own.
    await user.type(screen.getByTestId('evolve-intent'), '仓库二意图');
    await user.click(screen.getByTestId('evolve-run'));
    await user.click(screen.getByTestId('evolve-cancel'));
    expect(screen.getByTestId('evolve-card-cancelled')).toBeInTheDocument();

    // repo-1's bucket keeps its interrupted error card — not a cancelled one.
    rerender(<SessionHost client={client} repo={repo} />);
    expect(screen.getByTestId('evolve-card-failed')).toBeInTheDocument();
    expect(screen.queryByTestId('evolve-card-cancelled')).not.toBeInTheDocument();

    // repo-2's cancellation stays local to its own bucket.
    rerender(<SessionHost client={client} repo={repoB} />);
    expect(screen.getByTestId('evolve-card-cancelled')).toBeInTheDocument();
  });

  it('leaving the evolution view stops the in-flight delivery (AC3)', async () => {
    const user = userEvent.setup();
    const held = scriptedStream(echoFrames, false);
    const client = makeClient([held]);
    const { unmount } = render(<SessionHost client={client} repo={repo} />);

    await user.type(screen.getByTestId('evolve-intent'), '离开前正在跑');
    await user.click(screen.getByTestId('evolve-run'));
    expect(screen.getByTestId('evolve-card-live')).toBeInTheDocument();

    unmount();
    expect(held.close).toHaveBeenCalled();
  });
});
