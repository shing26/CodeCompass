import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ImportRepoModal } from './ImportRepoModal';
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
  id: 'repo-clone-1',
  name: 'demo',
  repoUrl: 'git://127.0.0.1:19418/demo.git',
  localPath: 'C:/data/clones/demo-123',
  status: 'indexing',
  fileCount: 0,
  symbolCount: 0
};

const clonedIndexingRepo: Repo = {
  ...indexingRepo,
  fileCount: 12
};

function baseProps(overrides: Partial<Parameters<typeof ImportRepoModal>[0]> = {}) {
  return {
    open: true,
    onClose: vi.fn(),
    onImportLocal: vi.fn().mockResolvedValue(undefined),
    onPreviewLocal: vi.fn().mockResolvedValue({
      path: 'C:/projects/spring-petclinic',
      fileCount: 47,
      javaFileCount: 9,
      xmlFileCount: 2,
      skippedDirCount: 2,
      skippedDirs: ['.git', 'node_modules']
    }),
    onCloneRemote: vi.fn().mockResolvedValue(indexingRepo),
    repos: [] as Repo[],
    ...overrides
  };
}

describe('ImportRepoModal — repository ingestion hub (Issue 19)', () => {
  it('switches between the local and GitHub tabs', async () => {
    const user = userEvent.setup();
    render(<ImportRepoModal {...baseProps()} />);

    expect(screen.getByTestId('import-name')).toBeInTheDocument();
    expect(screen.queryByTestId('import-url')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('import-tab-remote'));
    expect(screen.getByTestId('import-url')).toBeInTheDocument();
    expect(screen.queryByTestId('import-name')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('import-tab-local'));
    expect(screen.getByTestId('import-name')).toBeInTheDocument();
  });

  it('submits a local import, enters the background phase, and closes when the row reaches ready (v1.2 票 03 202 语义)', async () => {
    const user = userEvent.setup();
    const imported: Repo = { ...indexingRepo, id: 'repo-local-1', localPath: 'C:/projects/spring-petclinic' };
    const onImportLocal = vi.fn().mockResolvedValue(imported);
    const onClose = vi.fn();
    const { rerender } = render(
      <ImportRepoModal {...baseProps({ onImportLocal, onClose, repos: [] })} />
    );

    await user.type(screen.getByTestId('import-name'), 'petclinic');
    await user.type(screen.getByTestId('import-path'), 'C:/projects/spring-petclinic');
    await user.click(screen.getByTestId('import-submit'));

    await waitFor(() =>
      expect(onImportLocal).toHaveBeenCalledWith(
        'petclinic',
        'C:/projects/spring-petclinic'
      )
    );
    // 202：不立刻关——进入后台索引阶段，「取消」变「后台继续」（关了索引照跑）。
    await waitFor(() => expect(screen.getByTestId('import-background-hint')).toBeInTheDocument());
    expect(screen.getByText('后台继续')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    // catalog 行翻 ready → 自动关（与 clone 同款收口）。
    rerender(
      <ImportRepoModal
        {...baseProps({ onImportLocal, onClose, repos: [{ ...imported, status: 'ready' }] })}
      />
    );
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('shows live indexing feedback in the background phase (Bug-12 传承)', async () => {
    const user = userEvent.setup();
    const imported: Repo = { ...indexingRepo, id: 'repo-local-1' };
    const onImportLocal = vi.fn().mockResolvedValue(imported);
    const onClose = vi.fn();
    const { rerender } = render(
      <ImportRepoModal {...baseProps({ onImportLocal, onClose })} />
    );

    await user.type(screen.getByTestId('import-name'), 'big-repo');
    await user.type(screen.getByTestId('import-path'), 'C:/projects/big-repo');
    await user.click(screen.getByTestId('import-submit'));

    await waitFor(() =>
      expect(screen.getByTestId('import-progress')).toHaveTextContent('正在启动导入…')
    );

    // 目标行出现在目录且 catalog 报出文件数 → 进度区实时展示（按 localImportingRepoId 精确匹配）
    rerender(
      <ImportRepoModal
        {...baseProps({
          onImportLocal,
          onClose,
          repos: [{ ...imported, fileCount: 12 }]
        })}
      />
    );
    await waitFor(() =>
      expect(screen.getByTestId('import-progress')).toHaveTextContent('正在解析代码结构…')
    );
    expect(screen.getByTestId('import-progress')).toHaveTextContent('12');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('shows live parsed/total AST progress when the backend reports counts', async () => {
    const user = userEvent.setup();
    const imported: Repo = { ...indexingRepo, id: 'repo-local-1' };
    const onImportLocal = vi.fn().mockResolvedValue(imported);
    const onClose = vi.fn();
    const { rerender } = render(
      <ImportRepoModal {...baseProps({ onImportLocal, onClose })} />
    );

    await user.type(screen.getByTestId('import-name'), 'big-repo');
    await user.type(screen.getByTestId('import-path'), 'C:/projects/big-repo');
    await user.click(screen.getByTestId('import-submit'));

    rerender(
      <ImportRepoModal
        {...baseProps({
          onImportLocal,
          onClose,
          repos: [
            {
              ...imported,
              fileCount: 0,
              indexParsed: 45,
              indexTotal: 120
            }
          ]
        })}
      />
    );
    await waitFor(() =>
      expect(screen.getByTestId('import-progress')).toHaveTextContent(
        '正在解析代码结构…（45/120）'
      )
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  it('B10-E: 并发导入时进度只显示本次目标仓库，不借用先出现的 indexing 行', async () => {
    const user = userEvent.setup();
    const imported: Repo = { ...indexingRepo, id: 'repo-local-1' };
    const onImportLocal = vi.fn().mockResolvedValue(imported);
    const onClose = vi.fn();
    // 另一个先出现、仍在 indexing 的仓库：若进度回落到「第一个 indexing 行」，
    // 界面就会显示 3/77（或 999 个文件），而不是本次导入的计数。
    const otherIndexing: Repo = {
      ...indexingRepo,
      id: 'repo-other',
      name: 'other',
      fileCount: 999,
      indexParsed: 3,
      indexTotal: 77
    };
    const { rerender } = render(
      <ImportRepoModal {...baseProps({ onImportLocal, onClose })} />
    );

    await user.type(screen.getByTestId('import-name'), 'big-repo');
    await user.type(screen.getByTestId('import-path'), 'C:/projects/big-repo');
    await user.click(screen.getByTestId('import-submit'));

    // 目标行后出现：顺序是 [别的 indexing 行, 本次导入行]。
    rerender(
      <ImportRepoModal
        {...baseProps({
          onImportLocal,
          onClose,
          repos: [
            otherIndexing,
            { ...imported, fileCount: 0, indexParsed: 45, indexTotal: 120 }
          ]
        })}
      />
    );

    await waitFor(() =>
      expect(screen.getByTestId('import-progress')).toHaveTextContent('正在解析代码结构…')
    );
    const progress = screen.getByTestId('import-progress');
    expect(progress).toHaveTextContent('正在解析代码结构…（45/120）');
    expect(progress).not.toHaveTextContent('3/77');
    expect(progress).not.toHaveTextContent('999');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('concurrent indexing: progress comes from the local target, never another indexing repo', async () => {
    const user = userEvent.setup();
    const target: Repo = {
      ...indexingRepo,
      id: 'repo-local-target',
      name: 'target-repo',
      fileCount: 0,
      indexParsed: 45,
      indexTotal: 120
    };
    const otherIndexing: Repo = {
      ...indexingRepo,
      id: 'repo-other',
      name: 'other-repo',
      fileCount: 999,
      indexParsed: 900,
      indexTotal: 1000
    };
    const onImportLocal = vi.fn().mockResolvedValue(target);
    const onClose = vi.fn();
    const { rerender } = render(
      <ImportRepoModal {...baseProps({ onImportLocal, onClose, repos: [otherIndexing] })} />
    );

    await user.type(screen.getByTestId('import-name'), 'target-repo');
    await user.type(screen.getByTestId('import-path'), 'C:/projects/target-repo');
    await user.click(screen.getByTestId('import-submit'));

    rerender(
      <ImportRepoModal
        {...baseProps({ onImportLocal, onClose, repos: [otherIndexing, target] })}
      />
    );

    await waitFor(() =>
      expect(screen.getByTestId('import-progress')).toHaveTextContent('正在解析代码结构…（45/120）')
    );
    // 另一个 indexing 仓库计数不得泄漏进来
    expect(screen.getByTestId('import-progress')).not.toHaveTextContent('999');
    expect(screen.getByTestId('import-progress')).not.toHaveTextContent('900');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('shows the resolved absolute path and the relative-resolution note (v1.4 ticket 03)', async () => {
    const user = userEvent.setup();
    const onPreviewLocal = vi.fn().mockResolvedValue({
      path: 'services/control-plane',
      resolvedPath: 'D:/CodeCompass/services/control-plane',
      wasRelative: true,
      fileCount: 120,
      javaFileCount: 0,
      xmlFileCount: 0,
      skippedDirCount: 1,
      skippedDirs: ['node_modules']
    });
    render(<ImportRepoModal {...baseProps({ onPreviewLocal })} />);
    await user.type(screen.getByTestId('import-path'), 'services/control-plane');
    await waitFor(() =>
      expect(screen.getByTestId('import-preview-resolved')).toHaveTextContent(
        '将导入：D:/CodeCompass/services/control-plane'
      )
    );
    expect(screen.getByTestId('import-preview-resolved')).toHaveTextContent(
      '相对路径按服务所在目录解析'
    );
  });

  it('shows a pre-import preview with file and skipped-dir counts (Round 2 B4)', async () => {
    const user = userEvent.setup();
    const onPreviewLocal = vi.fn().mockResolvedValue({
      path: 'C:/projects/spring-petclinic',
      fileCount: 47,
      javaFileCount: 9,
      xmlFileCount: 3,
      skippedDirCount: 2,
      skippedDirs: ['.git', 'node_modules']
    });
    render(<ImportRepoModal {...baseProps({ onPreviewLocal })} />);

    await user.type(
      screen.getByTestId('import-path'),
      'C:/projects/spring-petclinic'
    );
    await waitFor(() => expect(onPreviewLocal).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.getByTestId('import-preview')).toHaveTextContent('将索引 47 个文件')
    );
    expect(screen.getByTestId('import-preview')).toHaveTextContent(
      '含 9 个 Java 文件、3 个 XML 资源'
    );
    expect(screen.getByTestId('import-preview')).toHaveTextContent('跳过 2 个目录');
    expect(screen.getByTestId('import-preview')).toHaveTextContent('.git');
    expect(screen.getByTestId('import-preview')).toHaveTextContent('node_modules');
  });

  it('surfaces a preview failure without blocking the local import flow', async () => {
    const user = userEvent.setup();
    const onPreviewLocal = vi
      .fn()
      .mockRejectedValue(new Error('local path is not a directory'));
    render(<ImportRepoModal {...baseProps({ onPreviewLocal })} />);

    await user.type(screen.getByTestId('import-name'), 'demo');
    await user.type(screen.getByTestId('import-path'), 'C:/nope');
    await waitFor(() =>
      expect(screen.getByTestId('import-preview-error')).toHaveTextContent(
        'local path is not a directory'
      )
    );
    expect(screen.getByTestId('import-submit')).toBeEnabled();
    // C5: preview failure is an error, not a warning hint — align with the other
    // two error surfaces in this modal (role="alert" + text-danger).
    const previewError = screen.getByTestId('import-preview-error');
    expect(previewError).toHaveAttribute('role', 'alert');
    expect(previewError).toHaveClass('text-danger');
  });

  it('clones a remote repo with url + branch (cloning → indexing → auto-close)', async () => {
    const user = userEvent.setup();
    let releaseClone: (repo: Repo) => void = () => {};
    const onCloneRemote = vi.fn().mockReturnValue(
      new Promise<Repo>((resolve) => {
        releaseClone = resolve;
      })
    );
    const onClose = vi.fn();
    const { rerender } = render(<ImportRepoModal {...baseProps({ onCloneRemote, onClose })} />);

    await user.click(screen.getByTestId('import-tab-remote'));
    await user.type(
      screen.getByTestId('import-url'),
      'https://github.com/org/demo.git'
    );
    await user.type(screen.getByTestId('import-branch'), 'main');
    await user.click(screen.getByTestId('import-clone-submit'));

    // Phase 1: cloning.
    await waitFor(() =>
      expect(screen.getByTestId('import-clone-progress')).toHaveTextContent(
        '正在克隆仓库…'
      )
    );
    expect(onCloneRemote).toHaveBeenCalledWith(
      'https://github.com/org/demo.git',
      'main'
    );

    // Clone lands → repo flips to indexing (async server-side index).
    releaseClone(indexingRepo);
    await waitFor(() =>
      expect(screen.getByTestId('import-clone-progress')).toHaveTextContent(
        '正在索引并分析…'
      )
    );
    expect(onClose).not.toHaveBeenCalled();

    // Catalog polling reports indexed file counts while still indexing.
    rerender(<ImportRepoModal {...baseProps({ onCloneRemote, onClose, repos: [clonedIndexingRepo] })} />);
    await waitFor(() =>
      expect(screen.getByTestId('import-clone-progress')).toHaveTextContent(
        '（12 个文件）'
      )
    );

    // Repo becomes ready → dialog auto-closes.
    rerender(
      <ImportRepoModal
        {...baseProps({ onCloneRemote, onClose, repos: [{ ...readyRepo, id: indexingRepo.id }] })}
      />
    );
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('calls onCloneRemote without a branch when the field is empty', async () => {
    const user = userEvent.setup();
    const onCloneRemote = vi.fn().mockResolvedValue(indexingRepo);
    render(<ImportRepoModal {...baseProps({ onCloneRemote })} />);

    await user.click(screen.getByTestId('import-tab-remote'));
    await user.type(screen.getByTestId('import-url'), 'https://github.com/org/demo.git');
    await user.click(screen.getByTestId('import-clone-submit'));

    await waitFor(() =>
      expect(onCloneRemote).toHaveBeenCalledWith(
        'https://github.com/org/demo.git',
        undefined
      )
    );
  });

  it('surfaces a clone failure without closing the dialog', async () => {
    const user = userEvent.setup();
    const onCloneRemote = vi.fn().mockRejectedValue(new Error('clone failed'));
    const onClose = vi.fn();
    render(<ImportRepoModal {...baseProps({ onCloneRemote, onClose })} />);

    await user.click(screen.getByTestId('import-tab-remote'));
    await user.type(screen.getByTestId('import-url'), 'https://github.com/org/nope.git');
    await user.click(screen.getByTestId('import-clone-submit'));

    await waitFor(() =>
      expect(screen.getByTestId('import-dialog')).toHaveTextContent('clone failed')
    );
    expect(screen.getByTestId('import-dialog')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('surfaces a local import failure without closing the dialog', async () => {
    const user = userEvent.setup();
    const onImportLocal = vi.fn().mockRejectedValue(new Error('path not found'));
    render(<ImportRepoModal {...baseProps({ onImportLocal })} />);

    await user.type(screen.getByTestId('import-name'), 'bad');
    await user.type(screen.getByTestId('import-path'), 'C:/nope');
    await user.click(screen.getByTestId('import-submit'));

    await waitFor(() =>
      expect(screen.getByTestId('import-dialog')).toHaveTextContent('path not found')
    );
    expect(screen.getByTestId('import-dialog')).toBeInTheDocument();
  });

  it('v1.2 票 03: over-limit reject arrives on the row (async) with suggested subdirs and re-imports on click', async () => {
    const user = userEvent.setup();
    const indexingRow: Repo = { ...indexingRepo, id: 'repo-local-2' };
    const overLimitRow: Repo = {
      ...readyRepo,
      id: 'repo-local-2',
      status: 'error',
      error: 'repo exceeds 3000 files (found 4200); import a submodule or repo root instead',
      suggestedSubdirs: ['packages', 'apps']
    };
    const onImportLocal = vi.fn().mockResolvedValue(indexingRow);
    const onClose = vi.fn();
    const { rerender } = render(
      <ImportRepoModal {...baseProps({ onImportLocal, onClose, repos: [] })} />
    );

    await user.type(screen.getByTestId('import-name'), 'monorepo');
    await user.type(screen.getByTestId('import-path'), 'C:/big');
    await user.click(screen.getByTestId('import-submit'));
    await waitFor(() => expect(screen.getByTestId('import-background-hint')).toBeInTheDocument());

    // 严格异步：超限拒绝是行上的 error（含 suggestedSubdirs），catalog 翻到后入册
    rerender(
      <ImportRepoModal {...baseProps({ onImportLocal, onClose, repos: [overLimitRow] })} />
    );
    await waitFor(() =>
      expect(screen.getByTestId('import-suggested-subdirs')).toBeInTheDocument()
    );
    // The dialog stays open and shows the backend's real error.
    expect(screen.getByTestId('import-dialog')).toHaveTextContent(/repo exceeds 3000 files/);
    expect(onClose).not.toHaveBeenCalled();

    await user.click(screen.getAllByTestId('import-suggested-subdir')[0]);
    await waitFor(() => expect(onImportLocal).toHaveBeenCalledTimes(2));
    expect(onImportLocal).toHaveBeenLastCalledWith('monorepo', 'C:/big/packages');
  });

  it('reports an indexing error once the cloned repo flips to error', async () => {
    const user = userEvent.setup();
    let releaseClone: (repo: Repo) => void = () => {};
    const onCloneRemote = vi.fn().mockReturnValue(
      new Promise<Repo>((resolve) => {
        releaseClone = resolve;
      })
    );
    const onClose = vi.fn();
    const { rerender } = render(<ImportRepoModal {...baseProps({ onCloneRemote, onClose })} />);

    await user.click(screen.getByTestId('import-tab-remote'));
    await user.type(screen.getByTestId('import-url'), 'https://github.com/org/demo.git');
    await user.click(screen.getByTestId('import-clone-submit'));
    releaseClone(indexingRepo);

    await waitFor(() =>
      expect(screen.getByTestId('import-clone-progress')).toHaveTextContent(
        '正在索引并分析…'
      )
    );

    rerender(
      <ImportRepoModal
        {...baseProps({
          onCloneRemote,
          onClose,
          repos: [{ ...indexingRepo, status: 'error', error: 'parser exploded' }]
        })}
      />
    );
    await waitFor(() =>
      expect(screen.getByTestId('import-dialog')).toHaveTextContent('parser exploded')
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes on Escape (Bug-11)', async () => {
    const onClose = vi.fn();
    render(<ImportRepoModal {...baseProps({ onClose })} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('loads the built-in sample and closes once it is accepted (v1.4 ticket 01)', async () => {
    const user = userEvent.setup();
    const onLoadSample = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    render(<ImportRepoModal {...baseProps({ onLoadSample, onClose })} />);
    await user.click(screen.getByTestId('import-sample'));
    await waitFor(() => expect(onLoadSample).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('hides the sample shortcut when the callback is absent', () => {
    render(<ImportRepoModal {...baseProps()} />);
    expect(screen.queryByTestId('import-sample')).not.toBeInTheDocument();
  });

  // —— C3: state-surface semantics (import modal) ———
  // These assertions are red on the pre-C3 implementation: it had no sample
  // error state, no role="alert" on any error surface, and no max-height /
  // overflow classes on the panel.

  it('C3: a failed sample load shows a danger alert and the button can retry without closing', async () => {
    const user = userEvent.setup();
    const onLoadSample = vi
      .fn()
      .mockRejectedValueOnce(new Error('sample exploded'))
      .mockResolvedValueOnce(undefined);
    const onClose = vi.fn();
    render(<ImportRepoModal {...baseProps({ onLoadSample, onClose })} />);

    const sampleButton = screen.getByTestId('import-sample');
    await user.click(sampleButton);

    // Visible, screen-reader-announced failure; dialog stays open.
    await waitFor(() =>
      expect(screen.getByTestId('import-sample-error')).toHaveTextContent('sample exploded')
    );
    expect(screen.getByTestId('import-sample-error')).toHaveAttribute('role', 'alert');
    expect(screen.getByRole('alert')).toHaveTextContent('sample exploded');
    expect(onClose).not.toHaveBeenCalled();

    // The button recovers and a second click retries the load.
    expect(sampleButton).toBeEnabled();
    await user.click(sampleButton);
    await waitFor(() => expect(onLoadSample).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('C3: the local import error container has role="alert" and danger styling', async () => {
    const user = userEvent.setup();
    const onImportLocal = vi.fn().mockRejectedValue(new Error('path not found'));
    render(<ImportRepoModal {...baseProps({ onImportLocal })} />);

    await user.type(screen.getByTestId('import-name'), 'bad');
    await user.type(screen.getByTestId('import-path'), 'C:/nope');
    await user.click(screen.getByTestId('import-submit'));

    await waitFor(() => expect(screen.getByTestId('import-local-error')).toBeInTheDocument());
    const error = screen.getByTestId('import-local-error');
    expect(error).toHaveAttribute('role', 'alert');
    expect(error).toHaveClass('text-danger');
    expect(error).toHaveTextContent('path not found');
  });

  it('C3: the remote clone error container has role="alert" and danger styling', async () => {
    const user = userEvent.setup();
    const onCloneRemote = vi.fn().mockRejectedValue(new Error('clone failed'));
    render(<ImportRepoModal {...baseProps({ onCloneRemote })} />);

    await user.click(screen.getByTestId('import-tab-remote'));
    await user.type(screen.getByTestId('import-url'), 'https://github.com/org/nope.git');
    await user.click(screen.getByTestId('import-clone-submit'));

    await waitFor(() => expect(screen.getByTestId('import-remote-error')).toBeInTheDocument());
    const error = screen.getByTestId('import-remote-error');
    expect(error).toHaveAttribute('role', 'alert');
    expect(error).toHaveClass('text-danger');
    expect(error).toHaveTextContent('clone failed');
  });

  it('C3: the panel caps its height and scrolls so bottom actions stay reachable', () => {
    render(<ImportRepoModal {...baseProps({ onLoadSample: vi.fn() })} />);

    const panel = screen.getByTestId('import-dialog-panel');
    expect(panel).toHaveClass('max-h-[calc(100vh-2rem)]');
    expect(panel).toHaveClass('overflow-y-auto');
    // Width must stay 26rem — desktop look unchanged.
    expect(panel).toHaveClass('w-[26rem]');
  });

  it('C3: clone-retry guidance stays a warning hint without role="alert"', async () => {
    const user = userEvent.setup();
    let releaseClone: (repo: Repo) => void = () => {};
    const onCloneRemote = vi.fn().mockReturnValue(
      new Promise<Repo>((resolve) => {
        releaseClone = resolve;
      })
    );
    const { rerender } = render(<ImportRepoModal {...baseProps({ onCloneRemote })} />);

    await user.click(screen.getByTestId('import-tab-remote'));
    await user.type(screen.getByTestId('import-url'), 'https://github.com/org/demo.git');
    await user.click(screen.getByTestId('import-clone-submit'));
    await waitFor(() =>
      expect(screen.getByTestId('import-clone-progress')).toHaveTextContent('正在克隆仓库…')
    );

    rerender(
      <ImportRepoModal
        {...baseProps({ onCloneRemote, cloneRetry: { attempt: 2, backoffMs: 3000 } })}
      />
    );
    const hint = screen.getByTestId('import-clone-retry');
    expect(hint).toHaveClass('text-warning');
    expect(hint).not.toHaveAttribute('role');
    releaseClone(indexingRepo);
  });
});
