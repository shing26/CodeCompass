import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RepoOverview } from './RepoOverview';
import type { DomainRadarResult, Repo, RepoDashboard } from '../types';
import type { RepoQAClient } from '../client/RepoQAClient';

const readyRepo: Repo = {
  id: 'repo-1',
  name: 'petclinic',
  localPath: 'C:/projects/spring-petclinic',
  branch: 'main',
  status: 'ready',
  fileCount: 40,
  symbolCount: 2109,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z'
};

const dashboard: RepoDashboard = {
  repoId: 'repo-1',
  repoName: 'petclinic',
  techStack: { summary: [], highlights: ['Spring Boot', 'Maven'] },
  config: { topology: [], maskedValues: true },
  scale: {
    routes: 42,
    services: 18,
    repositories: 12,
    advices: 3,
    plainClasses: 120,
    interfaces: 31,
    methods: 980,
    fields: 640,
    configKeys: 26,
    files: 187
  },
  topApis: Array.from({ length: 7 }, (_, i) => ({
    name: `handler${i}`,
    controller: 'OrderController',
    filePath: 'src/OrderController.ts',
    lineStart: 10 + i,
    depth: 3,
    hops: [`handler${i}`, 'service', 'mapper']
  }))
};

const radar: DomainRadarResult = {
  schemaVersion: 1,
  repoId: 'repo-1',
  matchedAnchors: [],
  hubNodes: [
    { symbol: 'OrderService', inDegree: 118, outDegree: 94, pagerank: 0.213, role: 'SERVICE' },
    { symbol: 'AuthFilter', inDegree: 64, outDegree: 71, pagerank: 0.147, role: 'SERVICE' },
    { symbol: 'OrderMapper', inDegree: 40, outDegree: 3, pagerank: 0.098, role: 'DATA_MAPPER' },
    { symbol: 'OrderController', inDegree: 2, outDegree: 41, pagerank: 0.081, role: 'CONTROLLER' },
    { symbol: 'OwnerRepository', inDegree: 22, outDegree: 1, pagerank: 0.05, role: 'SERVICE' },
    { symbol: 'LegacyAdapter', inDegree: 9, outDegree: 2, pagerank: 0.02, role: 'SERVICE' }
  ],
  topApis: [],
  persistenceEntities: ['Order', 'Owner', 'Visit']
};

function makeClient(over: Partial<RepoQAClient> = {}) {
  return { radar: vi.fn().mockResolvedValue(radar), ...over } as unknown as RepoQAClient;
}

function renderOverview(props: Partial<Parameters<typeof RepoOverview>[0]> = {}) {
  const onTraceApi = vi.fn();
  const onTraceSymbol = vi.fn();
  const onRetryDashboard = vi.fn();
  render(
    <RepoOverview
      repo={readyRepo}
      client={makeClient()}
      dashboard={dashboard}
      dashboardLoading={false}
      dashboardError={null}
      onRetryDashboard={onRetryDashboard}
      onTraceApi={onTraceApi}
      onTraceSymbol={onTraceSymbol}
      {...props}
    />
  );
  return { onTraceApi, onTraceSymbol, onRetryDashboard };
}

describe('v1.2 票 08（R4-7）拓扑概览层', () => {
  it('answers「这仓库是什么」from static facts: stack highlights + scale + hubs', async () => {
    renderOverview();
    expect(screen.getByTestId('repo-overview')).toBeInTheDocument();
    expect(screen.getByText('这仓库是什么')).toBeInTheDocument();
    expect(screen.getAllByTestId('highlight-badge')[0]).toHaveTextContent('Spring Boot');
    // 规模来自 dashboard（App 的 useDashboard 全局数据，本组件不重复请求）
    expect(screen.getByTestId('scale-routes')).toHaveTextContent('42');
    expect(screen.getByTestId('scale-methods')).toHaveTextContent('980');
    // 枢纽来自 radar：显示确定性度数，不显示 PageRank 小数
    const hubs = await screen.findByTestId('hub-nodes');
    expect(hubs).toHaveTextContent('OrderService');
    expect(hubs).toHaveTextContent('被调 118 · 调用 94');
    expect(hubs).toHaveTextContent('数据映射');
    expect(hubs).not.toHaveTextContent('0.2130');
  });

  it('caps hubs at five and states how many entries the Top API list hides', async () => {
    renderOverview();
    const hubs = await screen.findByTestId('hub-nodes');
    expect(hubs.querySelectorAll('[data-testid="hub-entry"]')).toHaveLength(5);
    expect(screen.getByTestId('top-apis').querySelectorAll('[data-testid="api-entry"]')).toHaveLength(5);
    expect(screen.getByTestId('top-apis-more')).toHaveTextContent('另有 2 个入口未展示');
  });

  it('reports the persistence layer size as a plain count', async () => {
    renderOverview();
    expect(await screen.findByTestId('persistence-line')).toHaveTextContent('持久层：3 个仓储 / 映射 / 模型类');
  });

  it('drills into a hub symbol through the shared call-chain entry', async () => {
    const user = userEvent.setup();
    const { onTraceSymbol, onTraceApi } = renderOverview();
    const hubs = await screen.findByTestId('hub-nodes');
    await user.click(hubs.querySelectorAll('[data-testid="hub-entry"]')[0] as HTMLElement);
    expect(onTraceSymbol).toHaveBeenCalledWith('OrderService');

    await user.click(screen.getAllByTestId('api-entry')[0]);
    expect(onTraceApi).toHaveBeenCalledWith(dashboard.topApis[0]);
  });

  it('keeps scale and entries usable when only the radar call fails', async () => {
    renderOverview({ client: makeClient({ radar: vi.fn().mockRejectedValue(new Error('boom')) }) });
    await waitFor(() => expect(screen.getByTestId('overview-hub-retry')).toBeInTheDocument());
    expect(screen.getByTestId('scale-routes')).toHaveTextContent('42');
    expect(screen.getByTestId('top-apis')).toBeInTheDocument();
  });

  it('keeps the hubs when only the dashboard call fails (two independent sources)', async () => {
    renderOverview({ dashboard: null, dashboardError: 'dashboard failed: 500' });
    await waitFor(() => expect(screen.getByTestId('hub-nodes')).toBeInTheDocument());
    expect(screen.getByTestId('hub-nodes')).toHaveTextContent('OrderService');
    expect(screen.queryByTestId('scale-routes')).not.toBeInTheDocument();
  });

  it('surfaces a dashboard failure with a retry instead of an empty stage', async () => {
    const { onRetryDashboard } = renderOverview({ dashboard: null, dashboardError: 'dashboard failed: 500' });
    expect(screen.getByTestId('overview-retry')).toBeInTheDocument();
    expect(screen.getByText('dashboard failed: 500')).toBeInTheDocument();
    // radar 仍在后台 resolve——等它落地再收尾，避免 act 警告掩盖真实断言。
    await waitFor(() => expect(screen.getByTestId('hub-nodes')).toBeInTheDocument());
    expect(onRetryDashboard).toBeDefined();
  });

  it('renders nothing for a repo that is not indexed yet (no empty shell)', () => {
    renderOverview({ repo: { ...readyRepo, status: 'indexing' } });
    expect(screen.queryByTestId('repo-overview')).not.toBeInTheDocument();
  });

  /* v1.2.x（Round5）— 非 ready 时必须**说明原因**而不是整块消失。
   * 实测撞到：某仓的行永远停在 indexing（上个进程索引被打断、任务丢失），
   * 概览层因 status !== 'ready' 返回 null，用户只看到一个空画布——不知道在等什么、
   * 也不知道下面该点什么。DELETE/reindex 此时还都返回 409。 */
  it('explains the indexing state instead of silently disappearing', () => {
    renderOverview({ repo: { ...readyRepo, status: 'indexing' } });
    const card = screen.getByTestId('repo-overview-pending');
    expect(card).toHaveTextContent('正在索引');
    expect(card).toHaveTextContent('文件监视');
    // 结构数据本身仍不该出现（没有完整索引就不给数字）
    expect(screen.queryByTestId('repo-overview')).not.toBeInTheDocument();
  });

  it('points at 重新索引 when the index failed, and shows why', () => {
    renderOverview({
      repo: { ...readyRepo, status: 'error', error: '上次索引没有跑完（进程中断或任务丢失）' }
    });
    const card = screen.getByTestId('repo-overview-pending');
    expect(card).toHaveTextContent('重新索引');
    expect(card).toHaveTextContent('上次索引没有跑完');
  });
});

/* 证据面（codecompass-surface-20261201）— pending 态补真实字段，不给空壳。 */
describe('证据面：索引真实态（codecompass-surface-20261201）', () => {
  it('shows the real localPath and parse progress while indexing', () => {
    renderOverview({
      repo: {
        ...readyRepo,
        status: 'indexing',
        localPath: 'C:/projects/petclinic-live',
        indexParsed: 12,
        indexTotal: 40
      }
    });
    const card = screen.getByTestId('repo-overview-pending');
    expect(screen.getByTestId('repo-overview-local-path')).toHaveTextContent(
      'C:/projects/petclinic-live'
    );
    expect(screen.getByTestId('repo-overview-progress')).toHaveTextContent('12/40');
    expect(card).toHaveTextContent('正在索引');
  });

  it('shows real counts for a non-ready repo when they are non-zero', () => {
    renderOverview({
      repo: { ...readyRepo, status: 'indexing', fileCount: 40, symbolCount: 2109 }
    });
    const counts = screen.getByTestId('repo-overview-counts');
    expect(counts).toHaveTextContent('40 个文件');
    expect(counts).toHaveTextContent('2109 个符号');
  });

  it('never renders misleading zero counts for a non-ready repo', () => {
    renderOverview({
      repo: { ...readyRepo, status: 'indexing', fileCount: 0, symbolCount: 0 }
    });
    expect(screen.queryByTestId('repo-overview-counts')).not.toBeInTheDocument();
    const card = screen.getByTestId('repo-overview-pending');
    expect(card).not.toHaveTextContent('0 个文件');
    expect(card).not.toHaveTextContent('0 个符号');
  });

  it('keeps the original error text in the failed state', () => {
    renderOverview({
      repo: { ...readyRepo, status: 'error', error: '索引进程被中断：EACCES' }
    });
    expect(screen.getByTestId('repo-overview-pending')).toHaveTextContent('索引进程被中断：EACCES');
  });
});
