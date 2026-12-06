import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ArchitectureDeltaView } from './ArchitectureDeltaView';
import type {
  ArchitectureDeltaReport,
  Repo
} from '../types';

vi.mock('../client/mermaidRenderer', () => ({
  renderMermaid: vi.fn(async () => '<svg />')
}));

const readyRepo: Repo = {
  id: 'repo-1',
  name: 'petclinic',
  localPath: 'C:/petclinic',
  branch: 'main',
  status: 'ready',
  fileCount: 47,
  symbolCount: 344,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
};

const delta: ArchitectureDeltaReport = {
  schemaVersion: 1,
  base: 'origin/main',
  head: 'HEAD',
  addedRoutes: [
    {
      name: 'GET /api/reports',
      file: 'src/api/reports.ts',
      lineStart: 4,
      lineEnd: 4,
      kind: 'route',
      displayPath: '/api/reports'
    }
  ],
  removedRoutes: [
    {
      name: 'GET /api/health',
      file: 'src/app.py',
      lineStart: 3,
      lineEnd: 3,
      kind: 'route',
      displayPath: '/api/health'
    }
  ],
  brokenEdges: [
    {
      from: { file: 'src/api/client.ts', method: 'loadOrders', line: 3 },
      to: { file: 'src/api/client.ts', method: 'missingThing', line: 3 }
    }
  ],
  impactedApis: [
    {
      routeSymbol: {
        name: 'listOrders',
        file: 'src/main/java/com/demo/OrdersController.java',
        lineStart: 5,
        lineEnd: 5,
        kind: 'route',
        parentType: 'OrdersController',
        displayPath: '/api/orders'
      },
      affectedBySymbols: ['findAll'],
      riskLevel: 'HIGH'
    }
  ],
  mermaid: '```mermaid\ngraph TD\n```'
};

const deltaWithoutMermaid: ArchitectureDeltaReport = { ...delta, mermaid: undefined };

describe('ArchitectureDeltaView (v0.6.0)', () => {
  it('runs the delta analysis and renders added/removed/broken/impact sections', async () => {
    const user = userEvent.setup();
    const getArchitectureDelta = vi.fn().mockResolvedValue(delta);
    render(
      <ArchitectureDeltaView
        repo={readyRepo}
        client={{ getArchitectureDelta }}
      />
    );

    await user.click(screen.getByTestId('delta-run'));
    await waitFor(() =>
      expect(getArchitectureDelta).toHaveBeenCalledWith(
        'repo-1',
        'origin/main',
        'HEAD'
      )
    );

    expect(screen.getByTestId('delta-added')).toHaveTextContent('1');
    expect(screen.getByTestId('delta-removed')).toHaveTextContent('1');
    expect(screen.getByTestId('delta-broken')).toHaveTextContent('1');
    expect(screen.getByTestId('delta-impact')).toHaveTextContent('1');
    expect(screen.getAllByText(/\/api\/reports/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/\/api\/health/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/missingThing/).length).toBeGreaterThan(0);
    // v1.2 票 04②（V27-6）— 与 gate 树同权威：中文展示映射 + 统一 tone
    //（修前这里是英文原值 + 黄/蓝/绿裸类，同概念两套配色）。
    const risk = screen.getByText('高风险');
    expect(risk.className).toContain('text-danger');
    expect(screen.getByTestId('delta-markdown')).toHaveTextContent('Architecture Delta');
  });

  it('shows an empty state before a repo is selected', () => {
    render(
      <ArchitectureDeltaView
        repo={null}
        client={{ getArchitectureDelta: vi.fn() }}
      />
    );
    expect(screen.getByTestId('architecture-delta-empty')).toBeInTheDocument();
  });

  it('v0.6 closeout: renders the delta mermaid diagram when the field is present', async () => {
    const user = userEvent.setup();
    const getArchitectureDelta = vi.fn().mockResolvedValue(delta);
    render(
      <ArchitectureDeltaView
        repo={readyRepo}
        client={{ getArchitectureDelta }}
      />
    );
    await user.click(screen.getByTestId('delta-run'));
    await waitFor(() =>
      expect(screen.getByTestId('delta-diagram')).toBeInTheDocument()
    );
    await waitFor(() =>
      expect(screen.getByTestId('mermaid-svg')).toBeInTheDocument()
    );
  });

  it('v0.6 closeout: omits the diagram section when mermaid is missing', async () => {
    const user = userEvent.setup();
    const getArchitectureDelta = vi.fn().mockResolvedValue(deltaWithoutMermaid);
    render(
      <ArchitectureDeltaView
        repo={readyRepo}
        client={{ getArchitectureDelta }}
      />
    );
    await user.click(screen.getByTestId('delta-run'));
    await waitFor(() => expect(screen.getByTestId('delta-added')).toBeInTheDocument());
    expect(screen.queryByTestId('delta-diagram')).not.toBeInTheDocument();
  });

  it('defaults the base ref to the repo default branch (R3-Bug-02)', async () => {
    const user = userEvent.setup();
    const getArchitectureDelta = vi.fn().mockResolvedValue(delta);
    render(
      <ArchitectureDeltaView
        repo={{ ...readyRepo, defaultBranch: 'master' }}
        client={{ getArchitectureDelta }}
      />
    );
    await user.click(screen.getByTestId('delta-run'));
    await waitFor(() =>
      expect(getArchitectureDelta).toHaveBeenCalledWith('repo-1', 'master', 'HEAD')
    );
  });

  it('renders a one-line error with the raw git output collapsed (R3-Bug-02)', async () => {
    const user = userEvent.setup();
    const failure = Object.assign(
      new Error('无法解析 git 引用 "origin/main" — 请确认它存在于当前仓库。'),
      { detail: 'git diff failed: fatal: ambiguous argument' }
    );
    const getArchitectureDelta = vi.fn().mockRejectedValue(failure);
    render(
      <ArchitectureDeltaView repo={readyRepo} client={{ getArchitectureDelta }} />
    );
    await user.click(screen.getByTestId('delta-run'));
    await waitFor(() =>
      expect(screen.getByTestId('delta-error-detail')).toBeInTheDocument()
    );
    expect(screen.getByTestId('architecture-delta')).toHaveTextContent('无法解析 git 引用');
  });

  it('ticket 14: non-ready repo disables delta-run with rebuild guidance and never hits the client', async () => {
    const user = userEvent.setup();
    const getArchitectureDelta = vi.fn();
    const idleRepo: Repo = { ...readyRepo, status: 'idle' };
    render(
      <ArchitectureDeltaView repo={idleRepo} client={{ getArchitectureDelta }} />
    );
    const run = screen.getByTestId('delta-run');
    expect(run).toBeDisabled();
    expect(run).toHaveAttribute(
      'title',
      '该仓库尚未索引完成或无可用 Git 引用，请先在「更多操作」重建索引。'
    );
    await waitFor(() =>
      expect(screen.getByTestId('delta-not-ready-hint')).toHaveTextContent('重建索引')
    );
    // Pointer-events bypass would still be guarded inside runDelta.
    await user.click(run).catch(() => undefined);
    expect(getArchitectureDelta).not.toHaveBeenCalled();
  });
});

describe('ArchitectureDeltaView — 结果列表跳转 (C8)', () => {
  // 断边两端用不同 file/line，才能证明 from / to 各自路由到自己的目标。
  const navigableDelta: ArchitectureDeltaReport = {
    ...delta,
    brokenEdges: [
      {
        from: { file: 'src/api/client.ts', method: 'loadOrders', line: 3 },
        to: { file: 'src/api/orders.ts', method: 'fetchOrders', line: 12 }
      }
    ]
  };

  async function runDelta(
    report: ArchitectureDeltaReport,
    onNavigate?: (file: string, line: number) => void
  ) {
    const user = userEvent.setup();
    const getArchitectureDelta = vi.fn().mockResolvedValue(report);
    render(
      <ArchitectureDeltaView
        repo={readyRepo}
        client={{ getArchitectureDelta }}
        onNavigate={onNavigate}
      />
    );
    await user.click(screen.getByTestId('delta-run'));
    await waitFor(() => expect(screen.getByTestId('delta-added')).toBeInTheDocument());
    return user;
  }

  it('navigates to the added route file and line on click (AC1)', async () => {
    const onNavigate = vi.fn();
    const user = await runDelta(navigableDelta, onNavigate);
    await user.click(screen.getByTestId('delta-added-route'));
    expect(onNavigate).toHaveBeenCalledWith('src/api/reports.ts', 4);
  });

  it('navigates to the removed route file and line on click (AC1)', async () => {
    const onNavigate = vi.fn();
    const user = await runDelta(navigableDelta, onNavigate);
    await user.click(screen.getByTestId('delta-removed-route'));
    expect(onNavigate).toHaveBeenCalledWith('src/app.py', 3);
  });

  it('gives a broken edge two distinguishable navigable ends (AC1)', async () => {
    const onNavigate = vi.fn();
    const user = await runDelta(navigableDelta, onNavigate);
    expect(screen.getByText('调用方')).toBeInTheDocument();
    expect(screen.getByText('被调用方')).toBeInTheDocument();

    const from = screen.getByTestId('delta-edge-from');
    const to = screen.getByTestId('delta-edge-to');
    expect(from).toHaveTextContent('loadOrders');
    expect(to).toHaveTextContent('fetchOrders');

    await user.click(from);
    expect(onNavigate).toHaveBeenLastCalledWith('src/api/client.ts', 3);
    await user.click(to);
    expect(onNavigate).toHaveBeenLastCalledWith('src/api/orders.ts', 12);
  });

  it('navigates an impacted API through routeSymbol.file/lineStart (AC1)', async () => {
    const onNavigate = vi.fn();
    const user = await runDelta(navigableDelta, onNavigate);
    await user.click(screen.getByTestId('delta-impact-route'));
    expect(onNavigate).toHaveBeenCalledWith(
      'src/main/java/com/demo/OrdersController.java',
      5
    );
  });

  it('renders entries as native buttons activatable from the keyboard (AC2)', async () => {
    const onNavigate = vi.fn();
    const user = await runDelta(navigableDelta, onNavigate);

    const entry = screen.getByTestId('delta-added-route');
    expect(entry.tagName).toBe('BUTTON');
    entry.focus();
    expect(entry).toHaveFocus();

    await user.keyboard('{Enter}');
    expect(onNavigate).toHaveBeenCalledWith('src/api/reports.ts', 4);

    onNavigate.mockClear();
    await user.keyboard(' ');
    expect(onNavigate).toHaveBeenCalledWith('src/api/reports.ts', 4);
  });

  it('degrades entries with empty file or invalid line to plain text (AC3)', async () => {
    const onNavigate = vi.fn();
    const degraded: ArchitectureDeltaReport = {
      ...navigableDelta,
      addedRoutes: [
        { name: 'GET /api/no-file', file: '', lineStart: 7, lineEnd: 7, kind: 'route' }
      ],
      removedRoutes: [
        {
          name: 'GET /api/no-line',
          file: 'src/api/legacy.ts',
          lineStart: 0,
          lineEnd: 0,
          kind: 'route'
        }
      ],
      brokenEdges: [
        {
          from: { file: 'src/api/client.ts', method: 'caller', line: Number.NaN },
          to: { file: '', method: 'callee', line: 5 }
        }
      ],
      impactedApis: [
        {
          routeSymbol: {
            name: 'missingFile',
            file: '   ',
            lineStart: 5,
            lineEnd: 5,
            kind: 'route'
          },
          affectedBySymbols: ['findAll'],
          riskLevel: 'LOW'
        }
      ]
    };

    const user = await runDelta(degraded, onNavigate);

    expect(screen.queryByTestId('delta-added-route')).not.toBeInTheDocument();
    expect(screen.queryByTestId('delta-removed-route')).not.toBeInTheDocument();
    expect(screen.queryByTestId('delta-edge-from')).not.toBeInTheDocument();
    expect(screen.queryByTestId('delta-edge-to')).not.toBeInTheDocument();
    expect(screen.queryByTestId('delta-impact-route')).not.toBeInTheDocument();

    const plainText = screen.getByText('GET /api/no-file @ :7');
    expect(plainText.tagName).toBe('SPAN');
    await user.click(plainText);
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it('keeps entries as plain text when no onNavigate handler is wired (AC3)', async () => {
    await runDelta(navigableDelta);
    expect(screen.queryByTestId('delta-added-route')).not.toBeInTheDocument();
    expect(screen.queryByTestId('delta-impact-route')).not.toBeInTheDocument();
    // 既有文本渲染保持不变。
    expect(screen.getAllByText(/\/api\/reports/).length).toBeGreaterThan(0);
  });
});
