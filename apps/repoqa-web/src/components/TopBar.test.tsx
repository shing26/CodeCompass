import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TopBar } from './TopBar';
import type { Repo } from '../types';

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

const indexingRepo: Repo = {
  ...readyRepo,
  id: 'repo-2',
  name: 'big-repo',
  status: 'indexing',
  fileCount: 131,
  symbolCount: 0
};

beforeEach(() => {
  window.localStorage.clear();
  document.documentElement.dataset.theme = 'clean';
});

function baseProps(overrides: Partial<Parameters<typeof TopBar>[0]> = {}) {
  return {
    repos: [readyRepo],
    currentRepo: null,
    loading: false,
    error: null,
    onSelectRepo: vi.fn(),
    onImportLocal: vi.fn(),
    onPreviewLocal: vi.fn().mockResolvedValue({
      path: 'C:/petclinic',
      fileCount: 47,
      javaFileCount: 9,
      skippedDirCount: 2,
      skippedDirs: ['.git', 'node_modules']
    }),
    onCloneRemote: vi.fn().mockResolvedValue(readyRepo),
    onExport: vi.fn(),
    onReindex: vi.fn(),
    onDelete: vi.fn(),
    onToggleSidebar: vi.fn(),
    sidebarOpen: false,
    llmMode: 'none' as const,
    activeView: 'chat' as const,
    onSelectView: vi.fn(),
    onCopyAgentContext: vi.fn(),
    canCopyAgentContext: false,
    ...overrides
  };
}

describe('TopBar import dialog', () => {
  it('forwards onPickFolder to the modal so the browse button renders on Windows (QA-01)', async () => {
    // jsdom 默认 navigator.platform 为空串——显式伪装 Win 宿主，锁死
    // TopBar→ImportRepoModal 的透传接线（QA 回归抓到的组合层零覆盖缺陷）。
    const original = Object.getOwnPropertyDescriptor(window.navigator, 'platform');
    Object.defineProperty(window.navigator, 'platform', {
      value: 'Win32',
      configurable: true
    });
    try {
      const user = userEvent.setup();
      render(<TopBar {...baseProps({ onPickFolder: vi.fn() })} />);
      await user.click(screen.getByTestId('open-import'));
      expect(screen.getByTestId('import-browse')).toBeInTheDocument();
    } finally {
      if (original) {
        Object.defineProperty(window.navigator, 'platform', original);
      } else {
        delete (window.navigator as { platform?: string }).platform;
      }
    }
  });

  it('renders no browse button when onPickFolder is not provided', async () => {
    const user = userEvent.setup();
    render(<TopBar {...baseProps()} />);
    await user.click(screen.getByTestId('open-import'));
    expect(screen.queryByTestId('import-browse')).not.toBeInTheDocument();
  });

  it('closes the dialog on Escape (Bug-11)', async () => {
    const user = userEvent.setup();
    render(<TopBar {...baseProps()} />);
    await user.click(screen.getByTestId('open-import'));
    expect(screen.getByTestId('import-dialog')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByTestId('import-dialog')).not.toBeInTheDocument()
    );
  });

  it('only reacts to Escape while the dialog is open (Bug-11)', async () => {
    const user = userEvent.setup();
    render(<TopBar {...baseProps()} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('import-dialog')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('open-import'));
    expect(screen.getByTestId('import-dialog')).toBeInTheDocument();
  });

  it('shows live indexing feedback once the 202 row lands in the catalog (Bug-12 传承)', async () => {
    const user = userEvent.setup();
    let release: (repo: Repo) => void = () => {};
    const pending = new Promise<Repo>((resolve) => {
      release = resolve;
    });
    const onImportLocal = vi.fn().mockReturnValue(pending);

    const { rerender } = render(<TopBar {...baseProps({ onImportLocal })} />);
    await user.click(screen.getByTestId('open-import'));
    await user.type(screen.getByTestId('import-name'), 'big-repo');
    await user.type(
      screen.getByTestId('import-path'),
      'C:/projects/big-repo'
    );
    await user.click(screen.getByTestId('import-submit'));

    // POST 未返回时没有目标身份 → 只给既有 bootstrap 文案
    await waitFor(() =>
      expect(screen.getByTestId('import-progress')).toHaveTextContent('正在启动导入…')
    );

    // 202 行返回并进入 catalog → 进度只读该行的计数
    release(indexingRepo);
    rerender(
      <TopBar {...baseProps({ onImportLocal, repos: [readyRepo, indexingRepo] })} />
    );
    await waitFor(() =>
      expect(screen.getByTestId('import-progress')).toHaveTextContent('正在解析代码结构…')
    );
    expect(screen.getByTestId('import-progress')).toHaveTextContent('131');

    // Import completes → dialog closes.
    rerender(
      <TopBar
        {...baseProps({
          onImportLocal,
          repos: [readyRepo, { ...indexingRepo, status: 'ready' }]
        })}
      />
    );
    await waitFor(() =>
      expect(screen.queryByTestId('import-dialog')).not.toBeInTheDocument()
    );
  });

  it('shows a bootstrapping hint before the first poll finds the repo (Bug-12)', async () => {
    const user = userEvent.setup();
    let release: (repo: Repo) => void = () => {};
    const pending = new Promise<Repo>((resolve) => {
      release = resolve;
    });

    render(
      <TopBar
        {...baseProps({
          onImportLocal: vi.fn().mockReturnValue(pending)
        })}
      />
    );
    await user.click(screen.getByTestId('open-import'));
    await user.type(screen.getByTestId('import-name'), 'big-repo');
    await user.type(
      screen.getByTestId('import-path'),
      'C:/projects/big-repo'
    );
    await user.click(screen.getByTestId('import-submit'));

    await waitFor(() =>
      expect(screen.getByTestId('import-progress')).toHaveTextContent('正在启动导入…')
    );

    release(readyRepo);
    await waitFor(() =>
      expect(screen.queryByTestId('import-dialog')).not.toBeInTheDocument()
    );
  });

  it('exposes reindex and delete actions for the selected repo', async () => {
    const user = userEvent.setup();
    const onReindex = vi.fn();
    const onDelete = vi.fn();
    render(
      <TopBar
        {...baseProps({
          currentRepo: readyRepo,
          onReindex,
          onDelete
        })}
      />
    );

    await user.click(screen.getByTestId('more-actions'));
    await user.click(screen.getByTestId('reindex-repo'));
    expect(onReindex).toHaveBeenCalledWith(readyRepo);

    await user.click(screen.getByTestId('more-actions'));
    await user.click(screen.getByTestId('delete-repo'));
    expect(onDelete).toHaveBeenCalledWith(readyRepo);
  });

  it('closes the more-menu on Escape and returns focus to the trigger (R3-Bug-04)', async () => {
    const user = userEvent.setup();
    render(<TopBar {...baseProps({ currentRepo: readyRepo })} />);

    await user.click(screen.getByTestId('more-actions'));
    expect(screen.getByTestId('more-menu')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('more-menu')).not.toBeInTheDocument());
    expect(screen.getByTestId('more-actions')).toHaveFocus();
  });
});

describe('TopBar workbench header (Issue 31)', () => {
  it('shows the watcher state capsule for a ready repo', () => {
    render(<TopBar {...baseProps({ currentRepo: readyRepo })} />);
    expect(screen.getByTestId('watcher-status')).toHaveTextContent('文件监视：就绪');
    expect(screen.getByTestId('masked-badge')).toHaveTextContent('13 条规则已脱敏');
  });

  it('switches the active segmented tab (票 05: 一级导航 3 项)', async () => {
    const user = userEvent.setup();
    const onSelectView = vi.fn();
    render(<TopBar {...baseProps({ currentRepo: readyRepo, onSelectView })} />);
    expect(screen.getByTestId('tab-chat')).toHaveAttribute('aria-pressed', 'true');

    await user.click(screen.getByTestId('tab-gate'));
    expect(onSelectView).toHaveBeenCalledWith('gate');
    await user.click(screen.getByTestId('tab-delta'));
    expect(onSelectView).toHaveBeenCalledWith('delta');
  });

  it('v1.2.x: model capsule shows the active profile and hot-switches on pick', async () => {
    const user = userEvent.setup();
    const onSwitchModel = vi.fn();
    render(
      <TopBar
        {...baseProps({
          currentRepo: readyRepo,
          modelInfo: { profiles: ['deepseek-v4-flash', 'gpt-4o'], active: 'deepseek-v4-flash', configured: true },
          onSwitchModel
        })}
      />
    );
    const capsule = screen.getByTestId('topbar-model');
    expect(capsule).toHaveTextContent('deepseek-v4-flash');
    expect(capsule).toHaveAttribute('aria-label', '切换模型（当前 deepseek-v4-flash）');

    await user.click(capsule);
    expect(screen.getByTestId('topbar-model-menu')).toBeInTheDocument();
    await user.click(screen.getByTestId('topbar-model-option-gpt-4o'));
    expect(onSwitchModel).toHaveBeenCalledWith('gpt-4o');
  });

  /** B7-E — 让异步切换的 rejection/resolution 与随后的 setState 落盘。 */
  async function flushSwitch() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it('B7-E: 切换失败时胶囊旁给出可见错误，显示值仍是 modelInfo.active', async () => {
    const user = userEvent.setup();
    const onSwitchModel = vi.fn().mockRejectedValue(new Error('switchModel failed: 500'));
    render(
      <TopBar
        {...baseProps({
          currentRepo: readyRepo,
          modelInfo: { profiles: ['deepseek-v4-flash', 'gpt-4o'], active: 'deepseek-v4-flash', configured: true },
          onSwitchModel
        })}
      />
    );

    await user.click(screen.getByTestId('topbar-model'));
    await user.click(screen.getByTestId('topbar-model-option-gpt-4o'));
    await flushSwitch();

    const alert = screen.getByTestId('topbar-model-error');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveTextContent('模型切换失败');
    expect(onSwitchModel).toHaveBeenCalledWith('gpt-4o');

    // 未生效的档位不得成为胶囊/菜单的当前值
    expect(screen.getByTestId('topbar-model')).toHaveTextContent('deepseek-v4-flash');
    await user.click(screen.getByTestId('topbar-model'));
    expect(screen.getByTestId('topbar-model-option-deepseek-v4-flash')).toHaveTextContent('✓');
    expect(screen.getByTestId('topbar-model-option-gpt-4o')).not.toHaveTextContent('✓');
  });

  it('B7-E: 切换成功不出现错误提示（成功路径不回归）', async () => {
    const user = userEvent.setup();
    const onSwitchModel = vi.fn().mockResolvedValue(undefined);
    render(
      <TopBar
        {...baseProps({
          currentRepo: readyRepo,
          modelInfo: { profiles: ['deepseek-v4-flash', 'gpt-4o'], active: 'deepseek-v4-flash', configured: true },
          onSwitchModel
        })}
      />
    );

    await user.click(screen.getByTestId('topbar-model'));
    await user.click(screen.getByTestId('topbar-model-option-gpt-4o'));
    await flushSwitch();

    expect(onSwitchModel).toHaveBeenCalledWith('gpt-4o');
    expect(screen.queryByTestId('topbar-model-error')).not.toBeInTheDocument();
  });

  it('B7-E: 切换仓库后清除上一次模型切换失败提示', async () => {
    const user = userEvent.setup();
    const onSwitchModel = vi.fn().mockRejectedValue(new Error('switchModel failed: 500'));
    const props = baseProps({
      currentRepo: readyRepo,
      modelInfo: { profiles: ['deepseek-v4-flash', 'gpt-4o'], active: 'deepseek-v4-flash', configured: true },
      onSwitchModel
    });
    const { rerender } = render(<TopBar {...props} />);

    await user.click(screen.getByTestId('topbar-model'));
    await user.click(screen.getByTestId('topbar-model-option-gpt-4o'));
    await flushSwitch();
    expect(screen.getByTestId('topbar-model-error')).toHaveTextContent('模型切换失败');

    // 切到另一个仓库：上一次的失败提示不再适用（TopBar 不随仓库重挂载）
    rerender(<TopBar {...props} currentRepo={{ ...readyRepo, id: 'repo-2', name: 'other-repo' }} />);
    expect(screen.queryByTestId('topbar-model-error')).not.toBeInTheDocument();
  });

  it('v1.2.x: unconfigured LLM shows the muted capsule state', () => {
    render(
      <TopBar
        {...baseProps({
          currentRepo: readyRepo,
          modelInfo: { profiles: [], active: '', configured: false }
        })}
      />
    );
    expect(screen.getByTestId('topbar-model')).toHaveAttribute('aria-label', '模型未配置');
    fireEvent.click(screen.getByTestId('topbar-model'));
    expect(screen.getByTestId('topbar-model-menu')).toHaveTextContent('无可用模型配置');
  });

  it('v1.2.x R4-4: the header error bar is dismissible (× button calls back)', async () => {
    const user = userEvent.setup();
    const onDismissError = vi.fn();
    render(
      <TopBar
        {...baseProps({
          currentRepo: readyRepo,
          error: '导入失败：路径不可读',
          onDismissError
        })}
      />
    );
    expect(screen.getByTestId('topbar-error')).toHaveTextContent('导入失败：路径不可读');
    await user.click(screen.getByTestId('topbar-error-dismiss'));
    expect(onDismissError).toHaveBeenCalledTimes(1);
  });

  it('v1.2.x R4-18: the masking pill opens a rules summary panel', async () => {
    const user = userEvent.setup();
    render(<TopBar {...baseProps({ currentRepo: readyRepo })} />);
    await user.click(screen.getByTestId('masked-badge'));
    const panel = screen.getByTestId('mask-help');
    expect(panel).toHaveTextContent('私钥块');
    expect(panel).toHaveTextContent('入库前');
  });

  it('renders the staged indexing progress stepper (v0.6.0)', () => {
    render(
      <TopBar
        {...baseProps({
          currentRepo: indexingRepo,
          indexingProgress: {
            repoId: 'repo-2',
            phase: 'AST_EXTRACTION',
            phaseLabel: '代码解析',
            currentFile: 'src/App.java',
            processedFiles: 10,
            totalFiles: 131,
            percent: 15
          }
        })}
      />
    );
    expect(screen.getByTestId('status-stepper')).toBeInTheDocument();
    expect(screen.getByTestId('status-step-AST_EXTRACTION')).toBeInTheDocument();
    expect(screen.getByTestId('status-progress')).toHaveAttribute('aria-valuenow', '15');
    expect(screen.getByTestId('status-current-file')).toHaveTextContent('src/App.java');
  });

  it('disables the TopBar agent-context copy button until a file is open', async () => {
    const user = userEvent.setup();
    const onCopyAgentContext = vi.fn();
    render(
      <TopBar
        {...baseProps({
          currentRepo: readyRepo,
          onCopyAgentContext,
          canCopyAgentContext: false
        })}
      />
    );
    const copy = screen.getByTestId('topbar-copy-context');
    expect(copy).toBeDisabled();
    await user.click(copy);
    expect(onCopyAgentContext).not.toHaveBeenCalled();
  });
});

describe('TopBar theme toggle', () => {
  it('switches the document between clean and cyber themes', async () => {
    const user = userEvent.setup();
    render(<TopBar {...baseProps()} />);
    const button = screen.getByTestId('theme-toggle');
    expect(document.documentElement.dataset.theme).toBe('clean');
    expect(button).toHaveTextContent('赛博');

    await user.click(button);
    expect(document.documentElement.dataset.theme).toBe('cyber');
    expect(button).toHaveTextContent('清爽');

    await user.click(button);
    expect(document.documentElement.dataset.theme).toBe('clean');
    expect(button).toHaveTextContent('赛博');
  });
});

describe('TopBar tab tooltips (v0.26-A ticket 01, 问现状/要方案)', () => {
  it('chat/evolve tooltips carry the positioning sentences, gate reflects the run-history ability', () => {
    render(<TopBar {...baseProps({ currentRepo: readyRepo })} />);
    // Q2 定位句：问答口=问现状（可查证），演进口=要方案（+底线声明）
    expect(screen.getByTestId('tab-chat')).toHaveAttribute(
      'title',
      '问现状：架构、链路、风险都基于代码事实，结论可逐条按证据查证'
    );
    // 内部语言与已退场词禁入用户可见 tooltip（分写构造=copy-guard 封条自豁免）
    for (const tab of ['tab-chat', 'tab-gate', 'tab-delta']) {
      const title = screen.getByTestId(tab).getAttribute('title') ?? '';
      expect(title).not.toMatch(new RegExp(['读' + '侧', '写' + '侧', '推演' + '卡', '约定' + '冲突', '落' + '位'].join('|')));
    }
    // gate tooltip 随 B02 已升级（工作台内运行+运行史），不再只提复制命令
    expect(screen.getByTestId('tab-gate').getAttribute('title')).toContain('运行史');
  });

  it('every tab button exposes its positioning sentence as a native tooltip (wiring, was dead config)', () => {
    render(<TopBar {...baseProps({ currentRepo: readyRepo })} />);
    // 票 05 收敛后三条一级页签的 title 仍全部可达 hover 层（topo/metrics/evolve
    // 的 tooltip 随页签降级移除——视图本身经深链保留）。
    for (const id of ['chat', 'gate', 'delta']) {
      expect(screen.getByTestId(`tab-${id}`).getAttribute('title')).toBeTruthy();
    }
  });
});
