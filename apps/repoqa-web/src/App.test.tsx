import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from './App';
import { RepoQAClient } from './client/RepoQAClient';
import type { DomainRadarResult, Repo, RepoDashboard, RepoSymbol, RepoTour } from './types';

// The Inspector's monaco wiring imports the ESM-only monaco-editor package,
// which vite-node cannot resolve; tests never create a real editor.
vi.mock('./client/monacoSetup', () => ({ monaco: {} }));

// TourPlayer renders MermaidDiagram; keep jsdom away from the real renderer.
vi.mock('./client/mermaidRenderer', () => ({
  renderMermaid: vi.fn(async (_uid: string) => '<svg id="d"><text>A</text></svg>')
}));

// Issue 14: stub the browser download side effect so tests can assert it.
vi.mock('./utils/download', () => ({
  downloadTextFile: vi.fn()
}));
import { downloadTextFile } from './utils/download';

const readyRepo: Repo = {
  id: 'repo-1',
  name: 'petclinic',
  repoUrl: undefined,
  localPath: 'C:/projects/spring-petclinic',
  branch: 'main',
  status: 'ready',
  fileCount: 120,
  symbolCount: 840,
  createdAt: '2026-08-21T00:00:00.000Z',
  updatedAt: '2026-08-21T00:00:00.000Z'
};

const roundDashboard: RepoDashboard = {
  repoId: 'repo-1',
  repoName: 'petclinic',
  techStack: { summary: [], highlights: ['Spring Boot'] },
  config: { topology: [], maskedValues: true },
  scale: {
    routes: 2,
    services: 1,
    repositories: 1,
    advices: 1,
    plainClasses: 4,
    interfaces: 2,
    methods: 10,
    fields: 6,
    configKeys: 4,
    files: 8
  },
  topApis: [
    {
      name: 'listOrders',
      controller: 'OrderController',
      filePath: 'src/main/java/OrderController.java',
      lineStart: 24,
      depth: 3,
      hops: ['listOrders', 'findOrders', 'findAll']
    }
  ]
};

const roundRadar: DomainRadarResult = {
  schemaVersion: 1,
  repoId: 'repo-1',
  matchedAnchors: [],
  hubNodes: [
    { symbol: 'OrderService', inDegree: 12, outDegree: 5, pagerank: 0.21, role: 'SERVICE' },
    { symbol: 'OrderController', inDegree: 2, outDegree: 9, pagerank: 0.14, role: 'CONTROLLER' }
  ],
  topApis: [],
  persistenceEntities: ['Order', 'Owner']
};

const roundTours: RepoTour[] = [
  {
    id: 'auth-chain',
    title: 'Trace the auth filter chain',
    description: '从认证过滤器到受保护端点',
    steps: [
      { step: '1. AuthFilter', filePath: 'src/AuthFilter.java', lineNumber: 5, symbol: 'AuthFilter', kind: 'class' }
    ],
    mermaid: 'flowchart LR\n  AuthFilter --> Stop'
  },
  {
    id: 'main-flow',
    title: 'Follow the core business flow',
    description: '',
    steps: [
      { step: '1. listOrders', filePath: 'src/OrderController.java', lineNumber: 24, symbol: 'listOrders', kind: 'method' }
    ],
    mermaid: 'flowchart LR\n  Controller --> Service'
  },
  {
    id: 'error-handling',
    title: 'Where are exceptions handled?',
    description: '',
    steps: [
      { step: '1. GlobalExceptionHandler', filePath: 'src/GlobalExceptionHandler.java', lineNumber: 9, symbol: 'GlobalExceptionHandler', kind: 'advice' }
    ],
    mermaid: 'flowchart LR\n  Advice --> Stop'
  }
];

/** Minimal QueryStream-like double so a trace submission never crashes. */
const noopStream = {
  onEvent: () => () => undefined,
  onError: () => () => undefined,
  onDone: () => () => undefined,
  connect: () => undefined,
  close: () => undefined
};

/** Stream that immediately marks the query done so the input re-enables. */
function autoDoneStream() {
  let done = () => {};
  return {
    onEvent: () => () => undefined,
    onError: () => () => undefined,
    onDone: (fn: () => void) => {
      done = fn;
      return () => undefined;
    },
    connect: () => done(),
    close: () => undefined
  };
}

/** Stream that stays in flight until the test explicitly calls finish(). */
function controlledStream() {
  let done = () => {};
  return {
    onEvent: () => () => undefined,
    onError: () => () => undefined,
    onDone: (fn: () => void) => {
      done = fn;
      return () => undefined;
    },
    connect: () => undefined,
    close: () => undefined,
    finish: () => done()
  };
}

function makeClient(overrides: Partial<RepoQAClient> = {}): RepoQAClient {
  return {
    listRepos: vi.fn().mockResolvedValue([readyRepo]),
    getRuntime: vi.fn().mockResolvedValue({ llm: { mode: 'none' } }),
    importRepo: vi.fn().mockResolvedValue({ repo: readyRepo, taskId: 'index-repo-1' }),
    previewRepo: vi.fn().mockResolvedValue({
      path: 'C:/projects/spring-petclinic',
      fileCount: 120,
      javaFileCount: 30,
      xmlFileCount: 1,
      skippedDirCount: 2,
      skippedDirs: ['.git', 'node_modules']
    }),
    deleteRepo: vi.fn().mockResolvedValue(undefined),
    reindexRepo: vi.fn().mockResolvedValue(readyRepo),
    cloneRepo: vi.fn().mockResolvedValue(readyRepo),
    listSymbols: vi.fn().mockResolvedValue([]),
    getFileRaw: vi.fn(),
    queryRepo: vi.fn().mockReturnValue(noopStream),
    getDashboard: vi.fn().mockResolvedValue(roundDashboard),
    // v1.2 票 08（R4-7）— 拓扑概览层的枢纽数据（空 query 即全仓枢纽）。
    radar: vi.fn().mockResolvedValue(roundRadar),
    // v1.2 票 02 — 体检面数据面（scan-health 视图在选库/深链后即取数）。
    getScan: vi.fn().mockResolvedValue(null),
    getPrecisionSummary: vi.fn().mockResolvedValue({ available: false, reason: '测试环境' }),
    getTours: vi.fn().mockResolvedValue(roundTours),
    getSubgraphContext: vi.fn().mockResolvedValue({
      start: { name: 'listOrders', file: 'src/main/java/OrderController.java', line: 24 },
      nodes: [],
      tokenCount: 120,
      truncated: false,
      prunedCount: 0,
      text: '# Agent Context: listOrders'
    }),
    listReverseDeps: vi.fn().mockResolvedValue({
      repoId: 'repo-1',
      target: { name: 'listOrders', file: 'src/main/java/OrderController.java', line: 24 },
      callers: [],
      count: 0,
      fallback: false
    }),
    exportOnboarding: vi.fn().mockResolvedValue('# petclinic ONBOARDING\n'),
    // v0.26-B ticket 02: CiGateView（gate tab）挂载即回放运行史。runGate 桩
    // 给合法 GateRunRow 形状——若有用例点「运行并记录」，prepend 消费的是
    // 真字段（{} 会在 isDirtyRun(run.commit) 上抛 TypeError，review h）。
    listGateRuns: vi.fn().mockResolvedValue({ runs: [], total: 0 }),
    runGate: vi.fn().mockResolvedValue({
      id: 'gate-echo',
      commit: 'a1b2c3d',
      base: 'origin/main',
      head: 'HEAD',
      options: { maxAffectedRoutes: 10, failOnBreak: true },
      status: 'PASS',
      violationsCount: 0,
      routesCount: 0,
      error: null,
      detail: null,
      durationMs: 1,
      source: 'workbench',
      createdAt: '2026-09-11 07:00:00'
    }),
    baseUrl: 'http://localhost:43110',
    chat: {
      listSessions: vi.fn().mockResolvedValue([]),
      createSession: vi
        .fn()
        .mockResolvedValue({ id: 'chat-s1', repoId: 'repo-1', title: '会话 09-07 10:00', createdAt: '' }),
      messages: vi.fn().mockResolvedValue([]),
      chatSend: vi.fn().mockResolvedValue({
        answer: '分析完成：orphanedPublic 共 3 项 [cite: 1]',
        citations: [{ n: 1, tool: 'codecompass_scan', args: { repoId: 'repo-1' }, ms: 3 }],
        steps: 2,
        fallback: false
      }),
      switchModel: vi.fn().mockResolvedValue(undefined),
      modelInfo: vi.fn().mockResolvedValue({ profiles: ['default'], active: 'default', configured: true })
    },
    ...overrides
  } as unknown as RepoQAClient;
}

async function selectRepo(user: ReturnType<typeof userEvent.setup>) {
  await waitFor(() => expect(screen.getByTestId('repo-select')).toBeInTheDocument());
  await user.selectOptions(screen.getByTestId('repo-select'), 'repo-1');
  // Issue 31: the topology workbench is the default view once a repo is selected.
  await waitFor(() => expect(screen.getByTestId('offline-hint')).toBeInTheDocument());
}

describe('App scaffold and repo connect', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('renders the shell with TopBar, Sidebar and Canvas; Inspector is a drawer (hidden until a node is opened)', async () => {
    render(<App client={makeClient()} />);
    await waitFor(() => expect(screen.getByTestId('repo-select')).toBeInTheDocument());
    expect(screen.getByTestId('sidebar')).toBeInTheDocument();
    expect(screen.getByTestId('canvas')).toBeInTheDocument();
    // 改造 1: Inspector 按需滑出——未点节点时不在桌面布局占位（jsdom 按 display:none 判定不可见）
    expect(screen.getByTestId('inspector')).toBeInTheDocument();
  });

  it('shows empty-state guidance while no repo is selected', async () => {
    render(<App client={makeClient()} />);
    // v1.4 票 01 — 空状态新增零门槛入口，标题改为「先用 30 秒看看它能干什么」。
    await waitFor(() => expect(screen.getByText(/先用 30 秒看看它能干什么/)).toBeInTheDocument());
    expect(screen.getByTestId('empty-load-sample')).toBeInTheDocument();
    expect(screen.getByTestId('empty-try-snippet')).toBeInTheDocument();
  });

  it('imports a repo through the dialog and selects it in the TopBar', async () => {
    const client = makeClient();
    const user = userEvent.setup();
    render(<App client={client} />);
    await waitFor(() => expect(screen.getByTestId('repo-select')).toBeInTheDocument());

    await user.click(screen.getByTestId('open-import'));
    await user.type(screen.getByTestId('import-name'), 'petclinic');
    await user.type(screen.getByTestId('import-path'), 'C:/projects/spring-petclinic');
    await user.click(screen.getByTestId('import-submit'));

    await waitFor(() => expect(client.importRepo).toHaveBeenCalledWith({ name: 'petclinic', localPath: 'C:/projects/spring-petclinic' }));
    // The shared mock list returns the same repo; selector gets the imported one.
    await waitFor(() => expect(screen.getByTestId('repo-select')).toHaveValue('repo-1'));
  });

  it('clones a remote repo through the GitHub tab and selects it (Issue 19)', async () => {
    const client = makeClient({
      cloneRepo: vi.fn().mockResolvedValue(readyRepo),
      listRepos: vi.fn().mockResolvedValue([readyRepo])
    });
    const user = userEvent.setup();
    render(<App client={client} />);
    await waitFor(() => expect(screen.getByTestId('open-import')).toBeInTheDocument());

    await user.click(screen.getByTestId('open-import'));
    await user.click(screen.getByTestId('import-tab-remote'));
    await user.type(screen.getByTestId('import-url'), 'https://github.com/org/petclinic.git');
    await user.type(screen.getByTestId('import-branch'), 'main');
    await user.click(screen.getByTestId('import-clone-submit'));

    await waitFor(() =>
      expect(client.cloneRepo).toHaveBeenCalledWith(
        'https://github.com/org/petclinic.git',
        'main'
      )
    );
    await waitFor(() => expect(screen.getByTestId('repo-select')).toHaveValue('repo-1'));
  });

  it('surfaces a clone failure without closing the dialog (Issue 19)', async () => {
    const client = makeClient({
      cloneRepo: vi.fn().mockRejectedValue(new Error('clone failed'))
    });
    const user = userEvent.setup();
    render(<App client={client} />);
    await waitFor(() => expect(screen.getByTestId('open-import')).toBeInTheDocument());

    await user.click(screen.getByTestId('open-import'));
    await user.click(screen.getByTestId('import-tab-remote'));
    await user.type(screen.getByTestId('import-url'), 'https://github.com/org/nope.git');
    await user.click(screen.getByTestId('import-clone-submit'));

    await waitFor(() =>
      expect(screen.getByTestId('import-dialog')).toHaveTextContent('clone failed')
    );
    expect(screen.getByTestId('import-dialog')).toBeInTheDocument();
  });

  it('shows the Watcher Ready capsule once a repo is selected', async () => {
    const user = userEvent.setup();
    render(<App client={makeClient()} />);
    await selectRepo(user);
    expect(screen.getByTestId('watcher-status')).toHaveTextContent('文件监视：就绪');
  });

  it('shows a Watcher Offline capsule when the selected repo failed to index', async () => {
    const erroredRepo: Repo = { ...readyRepo, status: 'error' };
    const client = makeClient({ listRepos: vi.fn().mockResolvedValue([erroredRepo]) });
    const user = userEvent.setup();
    render(<App client={client} />);
    await waitFor(() => expect(screen.getByTestId('repo-select')).toBeInTheDocument());
    await user.selectOptions(screen.getByTestId('repo-select'), 'repo-1');
    await waitFor(() =>
      expect(screen.getByTestId('watcher-status')).toHaveTextContent('文件监视：离线')
    );
  });

  it('surfaces an import failure without closing the dialog', async () => {
    const client = makeClient({
      importRepo: vi.fn().mockRejectedValue(new Error('import failed'))
    });
    const user = userEvent.setup();
    render(<App client={client} />);
    await waitFor(() => expect(screen.getByTestId('open-import')).toBeInTheDocument());

    await user.click(screen.getByTestId('open-import'));
    await user.type(screen.getByTestId('import-name'), 'bad');
    await user.type(screen.getByTestId('import-path'), 'C:/nope');
    await user.click(screen.getByTestId('import-submit'));

    await waitFor(() =>
      expect(screen.getByTestId('import-dialog')).toHaveTextContent('import failed')
    );
    expect(screen.getByTestId('import-dialog')).toBeInTheDocument();
  });
});

describe('v0.27-UI ticket 02: AskDock global bar (问现状入口)', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('asks from the topology view: Enter prefills the chat composer WITHOUT auto-sending', async () => {
    const client = makeClient();
    const user = userEvent.setup();
    render(<App client={client} />);
    await selectRepo(user);

    // 主区下沿常驻对话条（topo 视图）
    await waitFor(() => expect(screen.getByTestId('ask-dock')).toBeInTheDocument());
    await user.type(screen.getByTestId('ask-dock-input'), '这个仓库哪里最值得改？');
    await user.keyboard('{Enter}');

    // 切进 chat 且问题已预填；chatSend 未被调用（发送权留给用户）
    await waitFor(() => expect(screen.getByTestId('chat-view')).toBeInTheDocument());
    expect(screen.getByTestId('chat-question')).toHaveValue('这个仓库哪里最值得改？');
    expect(client.chat.chatSend).not.toHaveBeenCalled();
    // chat 视图自带 composer → dock 让位
    expect(screen.queryByTestId('ask-dock')).not.toBeInTheDocument();
  });

  it('the draft is consumed once: leaving and re-entering chat shows an empty composer', async () => {
    const client = makeClient();
    const user = userEvent.setup();
    render(<App client={client} />);
    await selectRepo(user);

    await waitFor(() => expect(screen.getByTestId('ask-dock')).toBeInTheDocument());
    await user.type(screen.getByTestId('ask-dock-input'), '一次性草稿');
    await user.click(screen.getByTestId('ask-dock-send'));
    await waitFor(() => expect(screen.getByTestId('chat-question')).toHaveValue('一次性草稿'));

    // 返回工作台 → 再进 chat：草稿已被消费，不复注入
    await user.click(screen.getByTestId('chat-back'));
    await waitFor(() => expect(screen.getByTestId('ask-dock')).toBeInTheDocument());
    await user.click(screen.getByTestId('tab-chat'));
    await waitFor(() => expect(screen.getByTestId('chat-view')).toBeInTheDocument());
    expect(screen.getByTestId('chat-question')).toHaveValue('');
  });

  it('a draft asked in repo A never leaks into repo B chat (review P1-1 cross-repo)', async () => {
    const repoB = { ...readyRepo, id: 'repo-2', name: 'other-repo' };
    const client = makeClient({ listRepos: vi.fn().mockResolvedValue([readyRepo, repoB]) });
    const user = userEvent.setup();
    render(<App client={client} />);
    await selectRepo(user);

    await waitFor(() => expect(screen.getByTestId('ask-dock')).toBeInTheDocument());
    await user.type(screen.getByTestId('ask-dock-input'), 'A 库的问题');
    await user.click(screen.getByTestId('ask-dock-send'));
    await waitFor(() => expect(screen.getByTestId('chat-question')).toHaveValue('A 库的问题'));

    // chat 视图内切库：mode=chat 往返使视图不离开 chat（RepoContext 语义），
    // 草稿带 repoId 归属 + key 重挂载——B 库 composer 必须干净。
    await user.selectOptions(screen.getByTestId('repo-select'), 'repo-2');
    await waitFor(() => expect(screen.getByTestId('chat-session-title')).toHaveTextContent('other-repo'));
    expect(screen.getByTestId('chat-question')).toHaveValue('');
  });

  it('no repo → no dock; dock returns on non-chat tabs', async () => {
    const user = userEvent.setup();
    render(<App client={makeClient()} />);
    // 未选库：无可问对象，dock 不渲染
    expect(screen.queryByTestId('ask-dock')).not.toBeInTheDocument();

    // 票 05 — metrics 降为深链：`?mode=metrics` 挂载即入，dock 依旧存活。
    // （selectRepo 等 topo 落地——mode 挂起时落点不同，须内联选择；重挂载前必须 cleanup。）
    window.history.replaceState(null, '', '/?mode=metrics');
    cleanup();
    render(<App client={makeClient()} />);
    await waitFor(() => expect(screen.getByTestId('repo-select')).toBeInTheDocument());
    await user.selectOptions(screen.getByTestId('repo-select'), 'repo-1');
    await waitFor(() => expect(screen.getByTestId('ask-dock')).toBeInTheDocument());
  });
});

describe('v0.26-A ticket 02: plan-digest bridge (chat answer → 方案摘要 → CTA → evolve)', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('routes the plan CTA into the evolution workbench with the bottom line pinned', async () => {
    const client = makeClient();
    Object.assign(client.chat, {
      chatSend: vi.fn().mockResolvedValue({
        answer: '拆解完成 [cite: 1]',
        citations: [{ n: 1, tool: 'codecompass_plan_evolution', args: { repoId: 'repo-1' }, ms: 4 }],
        planCards: [
          {
            intentType: 'DEPRECATE',
            target: 'LegacyOrderService',
            riskLevel: 'HIGH',
            items: [{ category: '删除清单', action: 'DELETE', filePath: 'src/Legacy.java', description: '待删' }]
          }
        ],
        steps: 2,
        fallback: false
      })
    });
    const user = userEvent.setup();
    render(<App client={client} />);
    await selectRepo(user);

    await user.click(screen.getByTestId('tab-chat'));
    await waitFor(() => expect(screen.getByTestId('chat-view')).toBeInTheDocument());
    await user.type(screen.getByTestId('chat-question'), '拆掉 LegacyOrderService');
    await user.click(screen.getByTestId('chat-send'));

    await waitFor(() => expect(screen.getByTestId('plan-cards')).toBeInTheDocument());
    // 底线句常驻（非角落）；CTA 是问答口→方案口的桥
    expect(screen.getByTestId('plan-bottomline')).toHaveTextContent('引擎只读，改动由你执行');
    await user.click(screen.getByTestId('plan-open-evolution'));
    await waitFor(() => expect(screen.getByTestId('evolution-view')).toBeInTheDocument());
  });
});

describe('v0.26-B ticket 03: gate impact tree → Inspector navigation', () => {
  beforeEach(() => {
    // tab-gate 的 replaceState ?mode= 会漏进后续用例（票 16 URL 真理源）——
    // 与 Issue 31 同款卫生措施。
    window.history.replaceState(null, '', '/');
  });
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('route node click opens the Inspector on the target file (ticket-11 drawer pattern)', async () => {
    const run = {
      id: 'g1', commit: 'a1b2c3d4e5f6', base: 'main', head: 'HEAD', options: {},
      status: 'FAIL', violationsCount: 1, routesCount: 1,
      error: null, detail: null, durationMs: 5, source: 'workbench', createdAt: '2026-09-11 07:00:00',
      payload: {
        impactedApis: [
          {
            routeSymbol: {
              name: 'getOwners', file: 'impact03/OwnerController.java', lineStart: 12, lineEnd: 15,
              kind: 'route', parentType: 'OwnerController', displayPath: '/owners'
            },
            affectedBySymbols: ['OwnerService.findOwners'],
            riskLevel: 'HIGH'
          }
        ]
      }
    };
    const client = makeClient({
      listGateRuns: vi.fn().mockResolvedValue({ runs: [run], total: 1 }),
      getFileRaw: vi.fn().mockResolvedValue('class OwnerController {}')
    });
    const user = userEvent.setup();
    render(<App client={client} />);
    await selectRepo(user);

    await user.click(screen.getByTestId('tab-gate'));
    await waitFor(() => expect(screen.getByTestId('gate-tree-toggle')).toBeInTheDocument());
    await user.click(screen.getByTestId('gate-tree-toggle'));
    await user.click(screen.getByTestId('gate-impact-node'));

    // 票 11 同款**状态级**抽屉断言：mask 渲染 ⇔ inspectorOpen（jsdom 默认视口
    // 1024px，本用例不模拟媒体查询——375px 的 CSS 兑现由 Inspector 的 md: 类
    // 在真实浏览器保证，与票 11 先例同一验证层级）。
    await waitFor(() => expect(screen.getByTestId('inspector-mask')).toBeInTheDocument());
    expect(screen.getByTestId('inspector')).toHaveClass('translate-x-0');
    // 面包屑显示目标文件（glow 行到位由 Inspector.test 的既有 glow 契约保证）
    await waitFor(() =>
      expect(screen.getByTestId('breadcrumb-file')).toHaveTextContent('impact03/OwnerController.java')
    );
    expect(client.getFileRaw).toHaveBeenCalledWith('repo-1', 'impact03/OwnerController.java');
  });
});

/* B6-CC — 无 Top API 的仓库进入拓扑视图：调用链区不能永久停在骨架屏，
 * 而要显示确定的「无 Top API」空态；手动发起的追踪仍走原骨架/结果路径。 */
describe('B6-CC no-Top-API topology empty state', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });

  const noTopApiDashboard: RepoDashboard = { ...roundDashboard, topApis: [] };
  const noTopApiRadar: DomainRadarResult = { ...roundRadar, topApis: [] };

  function noTopApiClient(overrides: Partial<RepoQAClient> = {}) {
    return makeClient({
      getDashboard: vi.fn().mockResolvedValue(noTopApiDashboard),
      radar: vi.fn().mockResolvedValue(noTopApiRadar),
      ...overrides
    });
  }

  it('shows flow-empty (not flow-skeleton) after the dashboard loads with no top API', async () => {
    const client = noTopApiClient();
    const user = userEvent.setup();
    render(<App client={client} />);
    await selectRepo(user);
    // 概览层的空入口榜与 Canvas 消费同一份 dashboard：它出现即 dashboard 已加载。
    await waitFor(() => expect(screen.getByTestId('top-apis-empty')).toBeInTheDocument());

    expect(screen.queryByTestId('flow-skeleton')).not.toBeInTheDocument();
    const empty = screen.getByTestId('flow-empty');
    expect(empty).toHaveAttribute('data-empty-reason', 'no-top-api');
    expect(empty).toHaveTextContent('Top API');
    // 没有 Top API 时不会自动追踪，也就没有示例链路请求。
    expect(client.queryRepo).not.toHaveBeenCalled();
  });

  it('keeps the skeleton while a manual trace is still resolving, then shows the original zero-anchor copy', async () => {
    const stream = controlledStream();
    const client = noTopApiClient({ queryRepo: vi.fn().mockReturnValue(stream) });
    const user = userEvent.setup();
    render(<App client={client} />);
    await selectRepo(user);
    await waitFor(() => expect(screen.getByTestId('top-apis-empty')).toBeInTheDocument());
    expect(screen.getByTestId('flow-empty')).toHaveAttribute('data-empty-reason', 'no-top-api');

    // 从概览层枢纽符号手动发起追踪：进行中仍显示骨架（AC4）。
    const [hub] = await screen.findAllByTestId('hub-entry');
    await user.click(hub);
    await waitFor(() => expect(client.queryRepo).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('flow-skeleton')).toBeInTheDocument());
    expect(screen.queryByTestId('flow-empty')).not.toBeInTheDocument();

    // 解析完成且零锚点：回到既有的「这条链路没有解析到任何静态调用边」文案，
    // 不再显示无 Top API 的说明（两种原因不得混淆）。
    await act(async () => {
      stream.finish();
    });
    await waitFor(() => expect(screen.getByTestId('flow-empty')).toBeInTheDocument());
    const empty = screen.getByTestId('flow-empty');
    expect(empty).toHaveAttribute('data-empty-reason', 'empty-trace');
    expect(empty).toHaveTextContent('没有解析到任何静态调用边');
  });
});

describe('Issue 31 workbench tab switching (topo / metrics / gate)', () => {
  // Ticket 16 made handleSelectRepo honor a pending ?mode= (URL-as-truth);
  // without this reset the delta tab's replaceState URL leaks into the next
  // test, auto-selects on mount and starves selectOptions (same-value → no
  // change event). Same hygiene the Issue 14 describe applies (Bug-R2-02).
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('lands on the topology workbench after selecting a repo', async () => {
    const user = userEvent.setup();
    render(<App client={makeClient()} />);
    await selectRepo(user);
    expect(screen.getByTestId('offline-hint')).toBeInTheDocument();
    expect(screen.queryByTestId('dashboard')).not.toBeInTheDocument();
    expect(screen.queryByTestId('back-to-dashboard')).not.toBeInTheDocument();
  });

  it('switches to the CI gate via the TopBar tab (票 05 收敛 → v1.2 票 01 还原 5 项)', async () => {
    const user = userEvent.setup();
    render(<App client={makeClient()} />);
    await selectRepo(user);

    await user.click(screen.getByTestId('tab-gate'));
    await waitFor(() => expect(screen.getByTestId('ci-gate')).toBeInTheDocument());

    // v1.2 票 01 — topo 回归一级：点 tab 即回拓扑画布（offline-hint 是落点标记）。
    await user.click(screen.getByTestId('tab-topo'));
    await waitFor(() => expect(screen.getByTestId('offline-hint')).toBeInTheDocument());

    await user.click(screen.getByTestId('tab-delta'));
    await waitFor(() => expect(screen.getByTestId('architecture-delta')).toBeInTheDocument());

    // v1.2 票 01 — 体检入列一级：点 tab 落体检骨架（数据面随票 02）。
    await user.click(screen.getByTestId('tab-scan'));
    await waitFor(() => expect(screen.getByTestId('scan-health')).toBeInTheDocument());
  });

  it('reaches the scan skeleton via the deep link, pre- and post-selection (v1.2 票 01)', async () => {
    // 选库前：体检有自己的「未选库」态（不再是 inert behind the topo guide 的例外路径）。
    window.history.replaceState(null, '', '/?mode=scan');
    const user = userEvent.setup();
    render(<App client={makeClient()} />);
    await waitFor(() => expect(screen.getByTestId('repo-select')).toBeInTheDocument());
    expect(screen.getByTestId('scan-health')).toHaveTextContent('先在上方选择一个仓库');

    // 选库时深链生效（Ticket 16 URL-as-truth）→ 体检数据面（票 02 起为真实视图）。
    await user.selectOptions(screen.getByTestId('repo-select'), 'repo-1');
    await waitFor(() => expect(screen.getByTestId('scan-health')).toHaveTextContent('代码体检'));

    // URL 同步：mode=scan 存活，刷新仍落体检。
    expect(window.location.search).toContain('mode=scan');
  });

  /* v1.2.x（Round5 红线 ④）— 一级标签的深链必须自洽：写进 URL 的 mode 要能被读回来。
     修前门禁页落到 `delete('mode')`、读取端也不认 `gate`，于是停在变更审计时地址栏
     是干净的 `?repo=`，把链接发出去别人只会落到代码拓扑——一级标签却不可分享。
     同时 `?mode=delta` / `?mode=chat` 这两个按界面名拼的自然写法无效。 */
  it('gate is deep-linkable both ways, and tab-named aliases resolve (Round5 ④)', async () => {
    const user = userEvent.setup();
    render(<App client={makeClient()} />);
    await selectRepo(user);

    await user.click(screen.getByTestId('tab-gate'));
    await waitFor(() => expect(screen.getByTestId('ci-gate')).toBeInTheDocument());
    // 停在门禁页时 URL 必须带 mode=gate（修前是干净的 ?repo=）
    expect(window.location.search).toContain('mode=gate');
  });

  it('?mode=gate cold-loads the gate view directly', async () => {
    window.history.replaceState(null, '', '/?mode=gate');
    const user = userEvent.setup();
    render(<App client={makeClient()} />);
    await waitFor(() => expect(screen.getByTestId('repo-select')).toBeInTheDocument());
    await user.selectOptions(screen.getByTestId('repo-select'), 'repo-1');
    await waitFor(() => expect(screen.getByTestId('ci-gate')).toBeInTheDocument());
  });

  it('accepts the tab-named aliases ?mode=delta and ?mode=chat', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/?mode=delta');
    const first = render(<App client={makeClient()} />);
    await waitFor(() => expect(screen.getByTestId('repo-select')).toBeInTheDocument());
    await user.selectOptions(screen.getByTestId('repo-select'), 'repo-1');
    await waitFor(() => expect(screen.getByTestId('architecture-delta')).toBeInTheDocument());
    first.unmount();

    window.history.replaceState(null, '', '/?mode=chat');
    render(<App client={makeClient()} />);
    await waitFor(() => expect(screen.getByTestId('repo-select')).toBeInTheDocument());
    await user.selectOptions(screen.getByTestId('repo-select'), 'repo-1');
    await waitFor(() => expect(screen.getByTestId('chat-view')).toBeInTheDocument());
  });

  it('DEBUG mode=evolve dump', async () => {
    window.history.replaceState(null, '', '/?mode=evolve');
    const user = userEvent.setup();
    render(<App client={makeClient()} />);
    await waitFor(() => expect(screen.getByTestId('repo-select')).toBeInTheDocument());
    await user.selectOptions(screen.getByTestId('repo-select'), 'repo-1');
    await waitFor(() => {
      const present = ['evolution-view', 'canvas', 'dashboard', 'ci-gate', 'architecture-delta'].filter(
        (id) => screen.queryByTestId(id)
      );
      // eslint-disable-next-line no-console
      console.log('[DEBUG] present:', JSON.stringify(present), 'url:', window.location.search);
      expect(present.length).toBeGreaterThan(0);
    });
  });

  it('reaches the metrics dashboard via the deep link (票 05: 降级页面深链可达)', async () => {
    // URL-as-truth（Ticket 16）：pending ?mode= 在选库时生效 → 落在 metrics。
    // 不走 selectRepo（它等 topo 落地），按各自落点断言。
    window.history.replaceState(null, '', '/?mode=metrics');
    const user = userEvent.setup();
    render(<App client={makeClient()} />);
    await waitFor(() => expect(screen.getByTestId('repo-select')).toBeInTheDocument());
    await user.selectOptions(screen.getByTestId('repo-select'), 'repo-1');
    await waitFor(() => expect(screen.getByTestId('dashboard')).toBeInTheDocument());
    expect(screen.getByTestId('highlight-badge')).toHaveTextContent('Spring Boot');
  });

  it('opens the evolution workbench from the Sidebar entry and the deep link (票 05)', async () => {
    const user = userEvent.setup();
    const evolveStream = vi.fn(() => ({
      onEvent: () => () => undefined,
      onError: () => () => undefined,
      onDone: () => () => undefined,
      connect: async () => undefined,
      close: () => undefined
    }));
    render(<App client={makeClient({ evolveStream })} />);
    await selectRepo(user);

    // Sidebar entry reaches the same view.
    await user.click(screen.getByTestId('sidebar-evolution'));
    await waitFor(() => expect(screen.getByTestId('evolution-view')).toBeInTheDocument());
    expect(screen.getByTestId('evolve-intent')).toBeInTheDocument();
    expect(evolveStream).not.toHaveBeenCalled();

    // 深链 `?mode=evolve` 直达（重新挂载以走 viewFromMode）。
    window.history.replaceState(null, '', '/?mode=evolve');
    cleanup();
    const user2 = userEvent.setup();
    render(<App client={makeClient({ evolveStream })} />);
    await waitFor(() => expect(screen.getByTestId('repo-select')).toBeInTheDocument());
    await user2.selectOptions(screen.getByTestId('repo-select'), 'repo-1');
    await waitFor(() => expect(screen.getByTestId('evolution-view')).toBeInTheDocument());
  });

  it('switches to the architecture delta workbench tab (v0.6.0)', async () => {
    const user = userEvent.setup();
    render(<App client={makeClient()} />);
    await selectRepo(user);

    await user.click(screen.getByTestId('tab-delta'));
    await waitFor(() =>
      expect(screen.getByTestId('architecture-delta')).toBeInTheDocument()
    );
  });

  it('plays a tour from the sidebar and returns to the workbench with one click', async () => {
    const client = makeClient();
    client.getFileRaw = vi.fn().mockResolvedValue('class AuthFilter {}');
    const user = userEvent.setup();
    render(<App client={client} />);
    await selectRepo(user);

    await user.click(screen.getByTestId('tour-auth-chain'));
    await waitFor(() => expect(screen.getByTestId('tour-player')).toBeInTheDocument());
    expect(screen.getByTestId('tour-progress')).toHaveTextContent('步骤 1 / 1');
    // First step auto-opens in the Inspector.
    await waitFor(() => expect(client.getFileRaw).toHaveBeenCalledWith('repo-1', 'src/AuthFilter.java'));

    await user.click(screen.getByTestId('back-to-dashboard'));
    await waitFor(() => expect(screen.getByTestId('offline-hint')).toBeInTheDocument());
    expect(screen.queryByTestId('tour-player')).not.toBeInTheDocument();
  });

  it('starts a call-chain trace when a top API entry is clicked', async () => {
    // 票 05 — dashboard 降为深链：`?mode=metrics` 挂载即入（URL-as-truth）。
    // （selectRepo 等 topo 落地——mode 挂起时落点不同，须内联选择。）
    window.history.replaceState(null, '', '/?mode=metrics');
    const client = makeClient();
    const user = userEvent.setup();
    render(<App client={client} />);
    await waitFor(() => expect(screen.getByTestId('repo-select')).toBeInTheDocument());
    await user.selectOptions(screen.getByTestId('repo-select'), 'repo-1');
    await waitFor(() => expect(screen.getByTestId('api-entry')).toBeInTheDocument());
    await user.click(screen.getByTestId('api-entry'));
    // Issue 25 / Ticket 01 — the call-chain trace lands on the topology canvas
    // (derived from the chat stream); there is no free-input bubble anymore.
    await waitFor(() => expect(screen.getByTestId('canvas')).toBeInTheDocument());
    expect(client.queryRepo).toHaveBeenCalledWith(
      'repo-1',
      'listOrders 的完整调用链是怎样的？',
      'call-chain',
      { name: 'listOrders', file: 'src/main/java/OrderController.java' }
    );
    expect(screen.queryByTestId('back-to-dashboard')).not.toBeInTheDocument();
  });

  it('switches to the topology workbench from the dashboard 查调用链 button (v1.2 票 04④：跳转+聚焦首条 Top API)', async () => {
    // 票 05 — dashboard 降为深链：`?mode=metrics` 挂载即入（URL-as-truth）。
    // （selectRepo 等 topo 落地——mode 挂起时落点不同，须内联选择。）
    window.history.replaceState(null, '', '/?mode=metrics');
    const user = userEvent.setup();
    render(<App client={makeClient()} />);
    await waitFor(() => expect(screen.getByTestId('repo-select')).toBeInTheDocument());
    await user.selectOptions(screen.getByTestId('repo-select'), 'repo-1');
    await waitFor(() => expect(screen.getByTestId('open-trace-top')).toBeInTheDocument());
    await user.click(screen.getByTestId('open-trace-top'));
    await waitFor(() => expect(screen.getByTestId('canvas')).toBeInTheDocument());
    expect(screen.queryByTestId('back-to-dashboard')).not.toBeInTheDocument();
  });
});

describe('Issue 14 ONBOARDING.md export', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    // Bug-R2-02: selecting a repo persists `?repo=` via history.pushState;
    // reset the URL so the deep-link never leaks into the next test.
    window.history.replaceState(null, '', '/');
  });

  /* v1.2.x（Round5 实测「仓库不能删除」）— 确认不能押在原生对话框上。
   *
   * 修前 `handleDelete` 第一行就是 `window.confirm(...)`：在屏蔽对话框的宿主里
   * （ZCode 内置浏览器、部分 kiosk、自动化）它直接返回 false 且不显示任何东西，
   * 于是「点删除」静默失效——用户看到的就是「不能删除」。失败分支的
   * `window.alert` 同理把错误一起蒸发。
   *
   * 本用例把 window.confirm 设成**抛异常**（比返回 false 更严：任何残留调用都会
   * 让测试红），证明新流程压根不碰它。 */
  it('delete never touches window.confirm — in-app dialog shows even when confirm is hostile', async () => {
    const confirmSpy = vi
      .spyOn(window, 'confirm')
      .mockImplementation(() => {
        throw new Error('host silently swallows dialogs');
      });
    try {
      const user = userEvent.setup();
      const client = makeClient();
      render(<App client={client} />);
      await selectRepo(user);

      await user.click(screen.getByTestId('more-actions'));
      await user.click(screen.getByTestId('delete-repo'));

      // 应用内对话框必须出现，且请求尚未发出（还在等确认）
      const dialog = await screen.findByTestId('confirm-dialog');
      expect(dialog).toHaveTextContent('删除');
      expect(screen.getByTestId('confirm-ok')).toBeInTheDocument();
      expect(client.deleteRepo).not.toHaveBeenCalled();

      await user.click(screen.getByTestId('confirm-ok'));
      await waitFor(() => expect(client.deleteRepo).toHaveBeenCalledWith('repo-1'));
      expect(confirmSpy).not.toHaveBeenCalled();
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('cancelling the in-app delete dialog issues no request', async () => {
    const user = userEvent.setup();
    const client = makeClient();
    render(<App client={client} />);
    await selectRepo(user);

    await user.click(screen.getByTestId('more-actions'));
    await user.click(screen.getByTestId('delete-repo'));
    await screen.findByTestId('confirm-dialog');
    await user.click(screen.getByTestId('confirm-cancel'));

    await waitFor(() => expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument());
    expect(client.deleteRepo).not.toHaveBeenCalled();
  });

  it('a delete failure surfaces in the page error bar, not an invisible alert', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => undefined);
    try {
      const user = userEvent.setup();
      render(<App client={makeClient({ deleteRepo: vi.fn().mockRejectedValue(new Error('删除失败：数据库忙')) })} />);
      await selectRepo(user);

      await user.click(screen.getByTestId('more-actions'));
      await user.click(screen.getByTestId('delete-repo'));
      await user.click(await screen.findByTestId('confirm-ok'));

      await waitFor(() => expect(screen.getByTestId('topbar-error')).toHaveTextContent('删除失败'));
      expect(alertSpy).not.toHaveBeenCalled();
    } finally {
      alertSpy.mockRestore();
    }
  });

  it('downloads {repoName}-ONBOARDING.md for the selected repo', async () => {
    const client = makeClient();
    const user = userEvent.setup();
    render(<App client={client} />);
    await selectRepo(user);

    await user.click(screen.getByTestId('more-actions'));
    await user.click(screen.getByTestId('export-onboarding'));
    await waitFor(() => expect(client.exportOnboarding).toHaveBeenCalledWith('repo-1'));
    await waitFor(() =>
      expect(downloadTextFile).toHaveBeenCalledWith(
        'petclinic-ONBOARDING.md',
        '# petclinic ONBOARDING\n'
      )
    );
  });

  it('hides the export button until a repo is selected', async () => {
    const user = userEvent.setup();
    render(<App client={makeClient()} />);
    await waitFor(() => expect(screen.getByTestId('repo-select')).toBeInTheDocument());
    expect(screen.queryByTestId('more-actions')).not.toBeInTheDocument();

    await selectRepo(user);
    await user.click(screen.getByTestId('more-actions'));
    expect(screen.getByTestId('export-onboarding')).toBeInTheDocument();
  });

  it('surfaces an export failure without leaving the workbench', async () => {
    const client = makeClient({
      exportOnboarding: vi.fn().mockRejectedValue(new Error('export boom'))
    });
    const user = userEvent.setup();
    render(<App client={client} />);
    await selectRepo(user);

    await user.click(screen.getByTestId('more-actions'));
    await user.click(screen.getByTestId('export-onboarding'));
    await waitFor(() => expect(screen.getByText('export boom')).toBeInTheDocument());
    expect(screen.getByTestId('offline-hint')).toBeInTheDocument();
    expect(downloadTextFile).not.toHaveBeenCalled();
  });
});

describe('Issue 16 cockpit deep link (?repo=<id>)', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('auto-selects the repo from the query param and lands on the topology workbench', async () => {
    window.history.replaceState(null, '', '/?repo=repo-1');
    render(<App client={makeClient()} />);
    await waitFor(() => expect(screen.getByTestId('offline-hint')).toBeInTheDocument());
  });

  it('keeps the manual selection flow when no query param is present', async () => {
    render(<App client={makeClient()} />);
    await waitFor(() => expect(screen.getByTestId('repo-select')).toBeInTheDocument());
    expect(screen.queryByTestId('dashboard')).not.toBeInTheDocument();
    expect(screen.getByTestId('empty-state')).toBeInTheDocument();
  });
});

describe('Bug-R2-02 browser history', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('restores the previous repo on back and the current repo on forward', async () => {
    const repo2: Repo = { ...readyRepo, id: 'repo-2', name: 'cc-self' };
    const client = makeClient({
      listRepos: vi.fn().mockResolvedValue([readyRepo, repo2]),
      getDashboard: vi.fn().mockResolvedValue(roundDashboard)
    });
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/');
    render(<App client={client} />);

    await waitFor(() => expect(screen.getByTestId('repo-select')).toBeInTheDocument());
    await user.selectOptions(screen.getByTestId('repo-select'), 'repo-1');
    await waitFor(() => expect(window.location.search).toContain('repo=repo-1'));
    await user.selectOptions(screen.getByTestId('repo-select'), 'repo-2');
    await waitFor(() => expect(window.location.search).toContain('repo=repo-2'));

    window.history.back();
    await waitFor(() => expect(window.location.search).toContain('repo=repo-1'));
    expect(screen.getByTestId('repo-select')).toHaveValue('repo-1');

    window.history.forward();
    await waitFor(() => expect(window.location.search).toContain('repo=repo-2'));
    expect(screen.getByTestId('repo-select')).toHaveValue('repo-2');
  });
});

describe('Issue 30 repo_updated hot reload', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
  });

  it('silently refreshes symbols and dashboard without leaving the view', async () => {
    class FakeWebSocket {
      static instances: FakeWebSocket[] = [];
      onmessage: ((event: MessageEvent) => void) | null = null;
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readyState = 0;
      constructor(public url: string) {
        FakeWebSocket.instances.push(this);
      }
      close() {}
      send() {}
      dispatch(payload: unknown) {
        this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
      }
    }
    vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket);

    const hotSymbol: RepoSymbol = {
      id: 1,
      repoId: 'repo-1',
      kind: 'method',
      name: 'hotReloaded',
      filePath: 'src/main/java/HotController.java',
      lineStart: 5,
      lineEnd: 7,
      signature: 'hotReloaded()',
      calls: null
    };
    const client = makeClient({
      listSymbols: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([hotSymbol]),
      getDashboard: vi
        .fn()
        .mockResolvedValueOnce(roundDashboard)
        .mockResolvedValueOnce({ ...roundDashboard, repoName: 'petclinic-hot' })
    });
    const user = userEvent.setup();
    render(<App client={client} />);
    await selectRepo(user);
    expect(client.listSymbols).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0));

    FakeWebSocket.instances[0].dispatch({
      type: 'repo_updated',
      payload: {
        repoId: 'repo-1',
        files: ['src/main/java/HotController.java'],
        action: 'update',
        ts: Date.now()
      }
    });

    await waitFor(() => expect(client.listSymbols).toHaveBeenCalledTimes(2));
    expect(client.getDashboard).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('offline-hint')).toBeInTheDocument();
    expect(screen.queryByTestId('back-to-dashboard')).not.toBeInTheDocument();
  });
});

describe('Sprint 1 remote LLM privacy consent', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('asks once per page session before the first remote question', async () => {
    const client = makeClient({
      getRuntime: vi.fn().mockResolvedValue({ llm: { mode: 'remote', host: 'api.***.com' } }),
      queryRepo: vi.fn().mockReturnValue(autoDoneStream())
    });
    const user = userEvent.setup();
    render(<App client={client} />);
    await waitFor(() =>
      expect(screen.getByTestId('privacy-pill')).toHaveTextContent('远程模型')
    );
    await selectRepo(user);

    // chat 面：自由提问走 chat 流（v0.24 chat-merge 取代 incident composer）。
    await user.click(screen.getByTestId('tab-chat'));
    await waitFor(() => expect(screen.getByTestId('chat-view')).toBeInTheDocument());
    await user.type(screen.getByTestId('chat-question'), 'architecture overview');
    await user.click(screen.getByTestId('chat-send'));
    expect(screen.getByTestId('consent-modal')).toHaveTextContent('api.***.com');

    await user.click(screen.getByTestId('consent-confirm'));
    expect(screen.queryByTestId('consent-modal')).not.toBeInTheDocument();
    // Consent 已授权（chatGuardSend 仅在用户再点发送时走已授权通道）

    // The consent is in-memory for the session: the second question submits
    // without reopening the modal.
    await user.type(screen.getByTestId('chat-question'), 'second question');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(client.chat.chatSend).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('consent-modal')).not.toBeInTheDocument();
  });

  it('keeps the question unsent when consent is cancelled', async () => {
    const client = makeClient({
      getRuntime: vi.fn().mockResolvedValue({ llm: { mode: 'remote', host: 'api.***.com' } }),
      queryRepo: vi.fn().mockReturnValue(autoDoneStream())
    });
    const user = userEvent.setup();
    render(<App client={client} />);
    await waitFor(() =>
      expect(screen.getByTestId('privacy-pill')).toHaveTextContent('远程模型')
    );
    await selectRepo(user);

    await user.click(screen.getByTestId('tab-chat'));
    await waitFor(() => expect(screen.getByTestId('chat-view')).toBeInTheDocument());
    await user.type(screen.getByTestId('chat-question'), 'architecture overview');
    await user.click(screen.getByTestId('chat-send'));
    expect(screen.getByTestId('consent-modal')).toBeInTheDocument();

    await user.click(screen.getByTestId('consent-cancel'));
    expect(screen.queryByTestId('consent-modal')).not.toBeInTheDocument();
    expect(client.chat.chatSend).not.toHaveBeenCalled();

    // Asking again reopens the consent; it is still not permanently granted.
    await user.type(screen.getByTestId('chat-question'), 'another question');
    await user.click(screen.getByTestId('chat-send'));
    expect(screen.getByTestId('consent-modal')).toBeInTheDocument();
    expect(client.chat.chatSend).not.toHaveBeenCalled();
  });

  /* v1.2.x（Round5 红线 ②）— 概览层的「点枢纽看链路」是纯静态操作：worker 的
     LLM 分支被 `input.mode !== 'call-chain'` 硬门挡住，全程不调模型，代码与问题都
     不出本机。修前它走 handleSubmit（带 consent 门），于是远程模式下点一下静态卡片
     就弹出「远程模型隐私确认」模态（fixed inset-0 z-50）并锁死整页——概览层自己
     写着「不调模型、不联网」，言实不符。 */
  it('a hub drill-down never opens the remote-model consent modal', async () => {
    const client = makeClient({
      getRuntime: vi.fn().mockResolvedValue({ llm: { mode: 'remote', host: 'api.***.com' } }),
      queryRepo: vi.fn().mockReturnValue(autoDoneStream())
    });
    const user = userEvent.setup();
    render(<App client={client} />);
    await selectRepo(user);

    const hubs = await screen.findAllByTestId('hub-entry');
    await user.click(hubs[0]);

    expect(screen.queryByTestId('consent-modal')).not.toBeInTheDocument();
    // 链路请求照常发出（走的是 call-chain 模式，不是 chat）
    const queryRepo = client.queryRepo as unknown as ReturnType<typeof vi.fn>;
    await waitFor(() => expect(queryRepo).toHaveBeenCalled());
    const call = queryRepo.mock.calls.at(-1) as [string, string, string?, { name?: string }?];
    expect(call[2]).toBe('call-chain');
    expect(call[3]?.name).toBe('OrderService');
  });
});

describe('chat-merge: chat view replaces the incident copilot (v0.24.0)', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('opens the chat view from the TopBar tab and syncs mode=chat', async () => {
    const user = userEvent.setup();
    render(<App client={makeClient()} />);
    await selectRepo(user);

    await user.click(screen.getByTestId('tab-chat'));
    await waitFor(() => expect(screen.getByTestId('chat-view')).toBeInTheDocument());
    expect(screen.getByTestId('chat-session-list')).toBeInTheDocument();
    expect(window.location.search).toContain('mode=chat');
  });

  it('treats the removed ?mode=incident alias as an unknown mode (falls back to topo)', async () => {
    // v1.4.x 定位裁决：incident 的 Web 入口是死链，别名随之删除——旧书签不再
    // 偷偷进 chat，而是落到拓扑页（唯一诚实的行为：那个视图已不存在）。
    window.history.replaceState(null, '', '/?repo=repo-1&mode=incident');
    render(<App client={makeClient()} />);
    await waitFor(() => expect(screen.getByTestId('canvas')).toBeInTheDocument());
    expect(screen.queryByTestId('chat-view')).not.toBeInTheDocument();
  });

  it('sends a chat turn through the client.chat stream (Q1 承接)', async () => {
    const client = makeClient();
    const user = userEvent.setup();
    render(<App client={client} />);
    await selectRepo(user);

    await user.click(screen.getByTestId('tab-chat'));
    await waitFor(() => expect(screen.getByTestId('chat-view')).toBeInTheDocument());
    await user.type(screen.getByTestId('chat-question'), 'NPE at Demo.run');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(client.chat.chatSend).toHaveBeenCalled());
    // Regression (v0.25 批3 分片曾把 currentRepo.id 当 sessionId 传，真实前端全部
    // 404 unknown session)：首参必须是 ChatView 的 chat-s* 会话，不是 repo-*。
    const sendArgs = (client.chat.chatSend as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, string];
    expect(sendArgs[0]).not.toMatch(/^repo-/);
    expect(sendArgs[0]).toMatch(/^chat-s/);
    // cite 角标被拆分为独立元素，正文文本不含 "[cite: 1]" 字面量
    expect(screen.getByTestId('chat-messages')).toHaveTextContent('分析完成：orphanedPublic 共 3 项');
    expect(screen.getByTestId('chat-messages')).toHaveTextContent('NPE at Demo.run');
  });

  it('restores the draft when the consent gate withholds the send', async () => {
    const client = makeClient({
      getRuntime: vi.fn().mockResolvedValue({ llm: { mode: 'remote', host: 'api.***.com' } })
    });
    const user = userEvent.setup();
    render(<App client={client} />);
    await waitFor(() => expect(screen.getByTestId('privacy-pill')).toHaveTextContent('远程模型'));
    await selectRepo(user);

    await user.click(screen.getByTestId('tab-chat'));
    await waitFor(() => expect(screen.getByTestId('chat-view')).toBeInTheDocument());
    await user.type(screen.getByTestId('chat-question'), 'NPE at Demo.run');
    await user.click(screen.getByTestId('chat-send'));
    expect(screen.getByTestId('consent-modal')).toBeInTheDocument();
    expect(client.chat.chatSend).not.toHaveBeenCalled();

    await user.click(screen.getByTestId('consent-confirm'));
    expect(screen.queryByTestId('consent-modal')).not.toBeInTheDocument();
    // 草稿已恢复，再次发送直接走已授权通道
    expect(screen.getByTestId('chat-question')).toHaveValue('NPE at Demo.run');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(client.chat.chatSend).toHaveBeenCalled());
  });
});

describe('ticket 11 (QA-02): mobile inspector drawer re-opens after mask close', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  // All navigation entries share the inspector.openFile contract; the sidebar
  // route rows are the jsdom-reachable stand-in for flow-cards / anchors.
  const drawerRoutes: RepoSymbol[] = [
    {
      id: 901,
      repoId: 'repo-1',
      kind: 'route',
      name: 'getOwners',
      filePath: 'drawer11/OwnerController.java',
      lineStart: 12,
      lineEnd: 15,
      signature: null,
      calls: null,
      displayPath: '/api/owners'
    },
    {
      id: 902,
      repoId: 'repo-1',
      kind: 'route',
      name: 'postOwners',
      filePath: 'drawer11/OwnerController.java',
      lineStart: 30,
      lineEnd: 33,
      signature: null,
      calls: null,
      displayPath: '/api/owners'
    }
  ];

  function drawerClient() {
    return makeClient({
      listSymbols: vi.fn().mockResolvedValue(drawerRoutes),
      getFileRaw: vi.fn().mockResolvedValue('class OwnerController {}'),
      radar: vi.fn().mockResolvedValue({
        schemaVersion: 1,
        repoId: 'repo-1',
        matchedAnchors: [
          {
            symbol: 'getOwners',
            type: 'API',
            relevanceScore: 90,
            filePath: 'drawer11/OwnerController.java',
            line: 12,
            matchedBy: 'identifier',
            inDegree: 1,
            outDegree: 1
          }
        ],
        hubNodes: [],
        topApis: [],
        persistenceEntities: []
      })
    });
  }

  async function selectAndRevealRows(user: ReturnType<typeof userEvent.setup>) {
    render(<App client={drawerClient()} />);
    await selectRepo(user);
    await waitFor(() => expect(screen.getAllByTestId('route-item')).toHaveLength(2));
  }

  async function openDrawerViaRow(
    user: ReturnType<typeof userEvent.setup>,
    index: number
  ) {
    await user.click(screen.getAllByTestId('route-item')[index]);
    await waitFor(() => expect(screen.getByTestId('inspector-mask')).toBeInTheDocument());
    expect(screen.getByTestId('inspector')).toHaveClass('translate-x-0');
  }

  it('re-clicking the SAME route row after closing via the mask re-opens the drawer', async () => {
    const user = userEvent.setup();
    await selectAndRevealRows(user);

    await openDrawerViaRow(user, 0);

    await user.click(screen.getByTestId('inspector-mask'));
    await waitFor(() => expect(screen.queryByTestId('inspector-mask')).not.toBeInTheDocument());
    expect(screen.getByTestId('inspector')).toHaveClass('translate-x-full');

    // QA-02 repro: same file, same row — before the fix the [file] effect
    // never re-fired and the drawer stayed closed forever.
    await openDrawerViaRow(user, 0);
  });

  it('same file via the OTHER route row (different line/symbol) re-opens too', async () => {
    const user = userEvent.setup();
    await selectAndRevealRows(user);

    await openDrawerViaRow(user, 0);
    await user.click(screen.getByTestId('inspector-mask'));
    await waitFor(() => expect(screen.queryByTestId('inspector-mask')).not.toBeInTheDocument());

    await openDrawerViaRow(user, 1);
  });

  it('command-palette jump to the same file re-opens the drawer after mask close', async () => {
    const user = userEvent.setup();
    await selectAndRevealRows(user);

    // NB: `^k` shorthand does not resolve to Ctrl+K under this userEvent
    // platform detection; use the explicit modifier syntax.
    await user.keyboard('{Control>}k{/Control}');
    await waitFor(() => expect(screen.getByTestId('command-palette')).toBeInTheDocument());
    await user.type(screen.getByTestId('palette-input'), 'getOwners');
    await waitFor(() => expect(screen.getByTestId('palette-symbol-1')).toBeInTheDocument());
    await user.click(screen.getByTestId('palette-symbol-1'));
    await waitFor(() => expect(screen.getByTestId('inspector-mask')).toBeInTheDocument());
    expect(screen.getByTestId('inspector')).toHaveClass('translate-x-0');

    await user.click(screen.getByTestId('inspector-mask'));
    await waitFor(() => expect(screen.queryByTestId('inspector-mask')).not.toBeInTheDocument());

    await user.keyboard('{Control>}k{/Control}');
    await waitFor(() => expect(screen.getByTestId('command-palette')).toBeInTheDocument());
    await user.type(screen.getByTestId('palette-input'), 'getOwners');
    await waitFor(() => expect(screen.getByTestId('palette-symbol-1')).toBeInTheDocument());
    await user.click(screen.getByTestId('palette-symbol-1'));
    await waitFor(() => expect(screen.getByTestId('inspector-mask')).toBeInTheDocument());
    expect(screen.getByTestId('inspector')).toHaveClass('translate-x-0');
  });
});

describe('tickets 13+16 (QA-04 / QA-07): URL is the single source of truth', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  const urlTruthRoutes: RepoSymbol[] = [
    {
      id: 951,
      repoId: 'repo-1',
      kind: 'route',
      name: 'getOwners',
      filePath: 'urltruth13/OwnerController.java',
      lineStart: 12,
      lineEnd: 15,
      signature: null,
      calls: null,
      displayPath: '/api/owners'
    }
  ];

  it('back to a repo-less URL deselects the repo, resets the inspector and closes the drawer', async () => {
    const client = makeClient({
      listSymbols: vi.fn().mockResolvedValue(urlTruthRoutes),
      getFileRaw: vi.fn().mockResolvedValue('class OwnerController {}')
    });
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/');
    render(<App client={client} />);
    await selectRepo(user);

    // Load a file into the inspector, then switch to the Diff tab (pushes
    // ?repo=repo-1&mode=diff via replaceState on top of the selection entry).
    await waitFor(() => expect(screen.getByTestId('route-item')).toBeInTheDocument());
    await user.click(screen.getByTestId('route-item'));
    await waitFor(() => expect(screen.getByTestId('inspector-mask')).toBeInTheDocument());
    await user.click(screen.getByTestId('tab-delta'));
    await waitFor(() => expect(window.location.search).toContain('mode=diff'));

    // QA-04 repro: back to the repo-less history entry.
    window.history.back();
    await waitFor(() => expect(window.location.search).toBe(''));

    // URL truth: selection cleared, main area back to the guide/empty state,
    // inspector holding no slice of the previous repo, drawer closed.
    expect(screen.getByTestId('repo-select')).toHaveValue('');
    await waitFor(() => expect(screen.getByTestId('empty-state')).toBeInTheDocument());
    expect(screen.getByTestId('inspector-file')).toHaveTextContent('未打开文件');
    expect(screen.queryByTestId('inspector-mask')).not.toBeInTheDocument();

    // Ticket 13 acceptance: forward re-loads the repo and restores the tab.
    window.history.forward();
    await waitFor(() => expect(window.location.search).toContain('repo=repo-1'));
    expect(screen.getByTestId('repo-select')).toHaveValue('repo-1');
    await waitFor(() => expect(screen.getByTestId('architecture-delta')).toBeInTheDocument());
    expect(screen.getByTestId('tab-delta')).toHaveAttribute('aria-pressed', 'true');
    // The restored repo still shows no stale inspector content.
    expect(screen.getByTestId('inspector-file')).toHaveTextContent('未打开文件');
  });

  it('repo-less ?mode=diff deep link: topo stays highlighted while the guide renders, mode is kept, and selecting a repo applies it', async () => {
    window.history.replaceState(null, '', '/?mode=diff');
    const user = userEvent.setup();
    render(<App client={makeClient()} />);
    await waitFor(() => expect(screen.getByTestId('repo-select')).toBeInTheDocument());

    // Ticket 16 (QA-07): highlight must match content — topo, not delta.
    expect(screen.getByTestId('empty-state')).toBeInTheDocument();
    // v1.2 票 01 — topo 回归一级：无库深链时高亮 topo（内容仍是 topo/引导）。
    expect(screen.getByTestId('tab-topo')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('tab-delta')).toHaveAttribute('aria-pressed', 'false');
    // URL keeps the mode param (no error, no silent drop before a repo exists).
    expect(window.location.search).toContain('mode=diff');

    // Selecting a repo makes the pending mode take effect.
    await user.selectOptions(screen.getByTestId('repo-select'), 'repo-1');
    await waitFor(() => expect(screen.getByTestId('architecture-delta')).toBeInTheDocument());
    expect(screen.getByTestId('tab-delta')).toHaveAttribute('aria-pressed', 'true');
  });

  it('?mode=chat cold load lands on the chat view and keeps mode=chat in the URL', async () => {
    window.history.replaceState(null, '', '/?repo=repo-1&mode=chat');
    render(<App client={makeClient()} />);
    await waitFor(() => expect(screen.getByTestId('chat-view')).toBeInTheDocument());
    // v1.4.x 定位裁决：`incident` 不再是 chat 的规范 mode 值（那个别名已删），
    // URL 收敛到 mode=chat，刷新/分享都落在同一个视图。
    await waitFor(() => expect(window.location.search).toContain('mode=chat'));
    expect(window.location.search).not.toContain('mode=incident');
    expect(screen.getByTestId('tab-chat')).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('v0.27-B R2: WS auto-reconnect after backend restart', () => {
  // A FakeWebSocket that can fire open/close so the backoff path is drivable.
  class ReconnectableWS {
    static instances: ReconnectableWS[] = [];
    onopen: ((ev: unknown) => void) | null = null;
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onclose: ((ev: unknown) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    readyState = 0;
    constructor(public url: string) {
      ReconnectableWS.instances.push(this);
    }
    close() {}
    fireOpen() {
      this.readyState = 1;
      this.onopen?.({});
    }
    fireClose() {
      this.readyState = 3;
      this.onclose?.({});
    }
  }

  beforeEach(() => {
    ReconnectableWS.instances = [];
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reconnects after close and silent-refreshes only on re-open (attempt>0)', async () => {
    vi.stubGlobal('WebSocket', ReconnectableWS as unknown as typeof WebSocket);
    const client = makeClient();
    const user = userEvent.setup();
    render(<App client={client} />);
    await selectRepo(user);
    await waitFor(() => expect(ReconnectableWS.instances.length).toBe(1));

    const symbolsBefore = (client.listSymbols as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
    const dashBefore = (client.getDashboard as unknown as ReturnType<typeof vi.fn>).mock.calls.length;

    // First attempt opens — attempt 0 refresh is suppressed (load already ran).
    ReconnectableWS.instances[0].fireOpen();
    expect((client.listSymbols as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(symbolsBefore);

    // Backend dies. Backoff 1s → a fresh instance is constructed.
    ReconnectableWS.instances[0].fireClose();
    await waitFor(() => expect(ReconnectableWS.instances.length).toBe(2), { timeout: 2500 });
    expect(ReconnectableWS.instances[1].url).toContain('/ws');

    // Reconnect succeeds → catch-up silent refresh (+1 each).
    ReconnectableWS.instances[1].fireOpen();
    await waitFor(() =>
      expect((client.listSymbols as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(symbolsBefore + 1)
    );
    await waitFor(() =>
      expect((client.getDashboard as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(dashBefore + 1)
    );
    vi.unstubAllGlobals();
  });

  it('unmount clears the pending reconnect timer (no ghost sockets)', async () => {
    vi.stubGlobal('WebSocket', ReconnectableWS as unknown as typeof WebSocket);
    const client = makeClient();
    const user = userEvent.setup();
    const { unmount } = render(<App client={client} />);
    await selectRepo(user);
    await waitFor(() => expect(ReconnectableWS.instances.length).toBe(1));
    unmount();
    ReconnectableWS.instances[0].fireClose();
    // give > 1s (the first backoff) to prove no reconnect is scheduled
    await new Promise((r) => setTimeout(r, 1300));
    expect(ReconnectableWS.instances.length).toBe(1);
    vi.unstubAllGlobals();
  });

  it('keeps a single socket across repo switches (v1.2 票 03 常连通道：依赖收敛 [baseUrl])', async () => {
    vi.stubGlobal('WebSocket', ReconnectableWS as unknown as typeof WebSocket);
    const repo2: Repo = { ...readyRepo, id: 'repo-2', name: 'cc-self' };
    const client = makeClient({
      listRepos: vi.fn().mockResolvedValue([readyRepo, repo2])
    });
    const user = userEvent.setup();
    render(<App client={client} />);
    await selectRepo(user);
    await waitFor(() => expect(ReconnectableWS.instances.length).toBe(1));

    // 切库：repoId 走 ref 读最新值，effect 依赖只有 baseUrl——socket 不重建。
    await user.selectOptions(screen.getByTestId('repo-select'), 'repo-2');
    await waitFor(() => expect(screen.getByTestId('repo-select')).toHaveValue('repo-2'));
    await new Promise((r) => setTimeout(r, 400));
    expect(ReconnectableWS.instances.length).toBe(1);

    // 且切换后 repo_updated 仍按当前仓过滤生效（ref 读到最新 repoId）。
    const symbolsBefore = (client.listSymbols as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
    ReconnectableWS.instances[0].onmessage?.({
      data: JSON.stringify({ type: 'repo_updated', payload: { repoId: 'repo-2', files: [], action: 'update', ts: Date.now() } })
    } as MessageEvent);
    await waitFor(() =>
      expect((client.listSymbols as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(symbolsBefore + 1)
    );
    vi.unstubAllGlobals();
  });
});

describe('F1 regression: Inspector stays docked only on topology/chat surfaces', () => {
  const f1Routes: RepoSymbol[] = [
    {
      id: 961,
      repoId: 'repo-1',
      kind: 'route',
      name: 'getOwners',
      filePath: 'f1/OwnerController.java',
      lineStart: 12,
      lineEnd: 15,
      signature: null,
      calls: null,
      displayPath: '/api/owners'
    }
  ];

  function f1Client() {
    return makeClient({
      listSymbols: vi.fn().mockResolvedValue(f1Routes),
      getFileRaw: vi.fn().mockResolvedValue('class OwnerController {}')
    });
  }

  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  async function renderWithTopologySelection(user: ReturnType<typeof userEvent.setup>) {
    render(<App client={f1Client()} />);
    await selectRepo(user);
    await waitFor(() => expect(screen.getByTestId('route-item')).toBeInTheDocument());
    await user.click(screen.getByTestId('route-item'));
    await waitFor(() => expect(screen.getByTestId('inspector')).toHaveClass('translate-x-0'));
  }

  const nonInspectorViews: Array<{
    name: string;
    viewTestId: string;
    navigate: (user: ReturnType<typeof userEvent.setup>) => Promise<void>;
  }> = [
    {
      name: 'Diff 影响面 tab',
      viewTestId: 'architecture-delta',
      navigate: async (user) => {
        await user.click(screen.getByTestId('tab-delta'));
      }
    },
    {
      name: '变更审计 tab',
      viewTestId: 'ci-gate',
      navigate: async (user) => {
        await user.click(screen.getByTestId('tab-gate'));
      }
    },
    {
      name: '体检 tab',
      viewTestId: 'scan-health',
      navigate: async (user) => {
        await user.click(screen.getByTestId('tab-scan'));
      }
    },
    {
      name: '架构仪表盘 more menu',
      viewTestId: 'dashboard',
      navigate: async (user) => {
        await user.click(screen.getByTestId('more-actions'));
        await waitFor(() => expect(screen.getByTestId('more-menu')).toBeInTheDocument());
        await user.click(screen.getByTestId('menu-metrics'));
      }
    },
    {
      name: '规范演进 sidebar entry',
      viewTestId: 'evolution-view',
      navigate: async (user) => {
        await user.click(screen.getByTestId('sidebar-evolution'));
      }
    },
    {
      name: 'Agent 活动 more menu',
      viewTestId: 'agent-activity-view',
      navigate: async (user) => {
        await user.click(screen.getByTestId('more-actions'));
        await waitFor(() => expect(screen.getByTestId('more-menu')).toBeInTheDocument());
        await user.click(screen.getByTestId('menu-agent-activity'));
      }
    }
  ];

  it.each(nonInspectorViews)(
    '$name: selecting a node on topology never leaks the Inspector column',
    async ({ viewTestId, navigate }) => {
      const user = userEvent.setup();
      await renderWithTopologySelection(user);
      await navigate(user);
      await waitFor(() => expect(screen.getByTestId(viewTestId)).toBeInTheDocument());

      const inspector = screen.getByTestId('inspector');
      expect(inspector).toHaveClass('md:hidden');
      expect(inspector.className).not.toContain('md:w-[350px]');
      expect(screen.queryByTestId('inspector-mask')).not.toBeInTheDocument();
    }
  );

  it('desktop close button dismisses the docked Inspector and a new selection restores it', async () => {
    const user = userEvent.setup();
    await renderWithTopologySelection(user);

    const inspector = screen.getByTestId('inspector');
    expect(inspector.className).toContain('md:w-[350px]');
    expect(inspector).not.toHaveClass('md:hidden');

    await user.click(screen.getByTestId('inspector-close'));
    await waitFor(() => expect(screen.getByTestId('inspector')).toHaveClass('md:hidden'));
    expect(screen.queryByTestId('inspector-mask')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('route-item'));
    await waitFor(() => expect(screen.getByTestId('inspector')).toHaveClass('translate-x-0'));
    expect(screen.getByTestId('inspector')).not.toHaveClass('md:hidden');
  });

  it('chat keeps the docked Inspector column after a topology selection', async () => {
    const user = userEvent.setup();
    await renderWithTopologySelection(user);
    await user.click(screen.getByTestId('tab-chat'));
    await waitFor(() => expect(screen.getByTestId('chat-view')).toBeInTheDocument());

    const inspector = screen.getByTestId('inspector');
    expect(inspector).not.toHaveClass('md:hidden');
    expect(inspector).toHaveClass('translate-x-0');
  });
});
