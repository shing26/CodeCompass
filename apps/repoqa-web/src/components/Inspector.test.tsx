import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Inspector, type InspectorProps } from './Inspector';
import type { Repo } from '../types';

// Fake Monaco editor surface, shared between the mocked Editor component and
// the tests so we can assert reveal/decorations calls. The model's uri.path
// mirrors the wrapper's current `path` prop (simulating the model swap that
// real @monaco-editor/react performs when the file changes).
const editorProbe = vi.hoisted(() => {
  const collection = { clear: vi.fn(), dispose: vi.fn() };
  let currentPath = '';
  let simulateDelay = false;
  const modelListeners: Array<() => void> = [];
  return {
    revealLineInCenter: vi.fn(),
    onDidChangeModel: vi.fn((fn: () => void) => {
      modelListeners.push(fn);
      return { dispose: vi.fn() };
    }),
    getModel: vi.fn(() => ({
      uri: { path: currentPath },
      getLineMaxColumn: vi.fn(() => 120)
    })),
    createDecorationsCollection: vi.fn(() => collection),
    lastCollection: () => collection,
    setPath: (p: string) => {
      if (!simulateDelay) currentPath = p;
    },
    setDelayed: (v: boolean) => {
      simulateDelay = v;
    },
    emitModelChange: () => {
      for (const listener of [...modelListeners]) listener();
    },
    clearAll: () => {
      currentPath = '';
      simulateDelay = false;
      modelListeners.length = 0;
      editorProbe.revealLineInCenter.mockClear();
      editorProbe.getModel.mockClear();
      editorProbe.createDecorationsCollection.mockClear();
      editorProbe.onDidChangeModel.mockClear();
      collection.clear.mockClear();
      collection.dispose.mockClear();
    }
  };
});

// Render a fake @monaco-editor/react Editor: surface props as data attributes
// and hand the probe editor to the real onMount so the glow effect can run.
vi.mock('@monaco-editor/react', async () => {
  const React = await import('react');
  const MockEditor = (props: {
    value?: string;
    defaultLanguage?: string;
    path?: string;
    onMount?: (ed: unknown) => void;
  }) => {
    // Simulate the model swap synchronously: the current model's uri.path
    // follows the `path` prop on every render.
    editorProbe.setPath(props.path ?? '');
    React.useEffect(() => {
      props.onMount?.(editorProbe);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return React.createElement('div', {
      'data-testid': 'monaco-editor',
      'data-value': props.value,
      'data-language': props.defaultLanguage,
      'data-path': props.path
    });
  };
  return {
    loader: { config: vi.fn() },
    // Inspector imports Editor as the default export.
    default: MockEditor,
    Editor: MockEditor
  };
});

// The side-effect import pulls in the real monaco-worker wiring; tests never
// instantiate an editor, so stub it out.
vi.mock('../client/monacoSetup', () => ({ monaco: {} }));

function baseProps(overrides: Partial<InspectorProps> = {}): InspectorProps {
  return {
    file: null,
    text: null,
    loading: false,
    error: null,
    glow: null,
    onBack: vi.fn(),
    onForward: vi.fn(),
    canGoBack: false,
    canGoForward: false,
    // Bug-04: drawer props introduced with the responsive layout.
    open: true,
    onClose: vi.fn(),
    ...overrides
  };
}

describe('Inspector (ticket 05)', () => {
  beforeEach(() => {
    editorProbe.clearAll();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows guidance while no file is open', () => {
    render(<Inspector {...baseProps()} />);
    expect(screen.getByTestId('inspector-file')).toHaveTextContent('未打开文件');
    expect(screen.getByText(/点击图上节点或源码卡片/)).toBeInTheDocument();
    expect(screen.queryByTestId('monaco-editor')).not.toBeInTheDocument();
  });

  it('shows a loading indicator while a file is loading', () => {
    render(<Inspector {...baseProps({ loading: true, file: 'A.java' })} />);
    expect(screen.getByText(/文件加载中/)).toBeInTheDocument();
    expect(screen.queryByTestId('monaco-editor')).not.toBeInTheDocument();
  });

  it('shows a friendly error instead of the editor when loading fails', () => {
    render(<Inspector {...baseProps({ error: '404 path not found', file: 'A.java' })} />);
    expect(screen.getByTestId('inspector-error')).toHaveTextContent('404 path not found');
    expect(screen.queryByTestId('monaco-editor')).not.toBeInTheDocument();
  });

  it('renders the Monaco editor with the right language and contents', () => {
    render(
      <Inspector
        {...baseProps({ file: 'src/main/java/OwnerController.java', text: 'public class OwnerController {' })}
      />
    );
    const editor = screen.getByTestId('monaco-editor');
    expect(editor).toHaveAttribute('data-language', 'java');
    expect(editor).toHaveAttribute('data-value', 'public class OwnerController {');
    expect(editor).toHaveAttribute('data-path', 'src/main/java/OwnerController.java');
  });

  it('reveals the target line and adds a glow decoration when glow is active', () => {
    vi.useFakeTimers();
    render(<Inspector {...baseProps({ file: 'A.java', text: 'content', glow: { line: 12, lineEnd: 15 } })} />);
    // The mock Editor calls onMount from its own effect; the Inspector's glow
    // effect then waits one tick for the model swap.
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(editorProbe.revealLineInCenter).toHaveBeenCalledWith(12);
    expect(editorProbe.createDecorationsCollection).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(editorProbe.lastCollection().clear).toHaveBeenCalled();
  });

  it('does not glow when the target line is inactive (no navigation yet)', () => {
    vi.useFakeTimers();
    render(<Inspector {...baseProps({ file: 'A.java', text: 'content' })} />);
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(editorProbe.revealLineInCenter).not.toHaveBeenCalled();
    expect(editorProbe.createDecorationsCollection).not.toHaveBeenCalled();
  });

  it('re-glows when navigating to a new line (effect depends on glow, not mount)', () => {
    vi.useFakeTimers();
    const { rerender } = render(
      <Inspector {...baseProps({ file: 'A.java', text: 'content', glow: { line: 3 } })} />
    );
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(editorProbe.revealLineInCenter).toHaveBeenCalledWith(3);

    rerender(
      <Inspector
        {...baseProps({
          file: 'B.java',
          text: 'more',
          glow: { line: 99 },
          canGoBack: true
        })}
      />
    );
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(editorProbe.revealLineInCenter).toHaveBeenCalledWith(99);
  });

  it('Bug-R2-03: delayed Monaco model swap still glows once the model changes', () => {
    vi.useFakeTimers();
    editorProbe.setDelayed(true);
    render(
      <Inspector
        {...baseProps({ file: 'B.java', text: 'more', glow: { line: 99 } })}
      />
    );
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(editorProbe.revealLineInCenter).not.toHaveBeenCalled();

    editorProbe.setDelayed(false);
    editorProbe.setPath('B.java');
    act(() => {
      editorProbe.emitModelChange();
    });
    expect(editorProbe.revealLineInCenter).toHaveBeenCalledWith(99);
    expect(editorProbe.createDecorationsCollection).toHaveBeenCalledTimes(1);
  });

  it('Bug-R2-03: matches Monaco model paths that carry a leading slash', () => {
    vi.useFakeTimers();
    editorProbe.setDelayed(true);
    render(
      <Inspector
        {...baseProps({ file: 'B.java', text: 'more', glow: { line: 99 } })}
      />
    );
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(editorProbe.revealLineInCenter).not.toHaveBeenCalled();

    editorProbe.setDelayed(false);
    editorProbe.setPath('/B.java');
    act(() => {
      editorProbe.emitModelChange();
    });
    expect(editorProbe.revealLineInCenter).toHaveBeenCalledWith(99);
    expect(editorProbe.createDecorationsCollection).toHaveBeenCalledTimes(1);
  });

  it('Bug-R2-03: bounded timer still glows when the model path never matches', () => {
    vi.useFakeTimers();
    editorProbe.setDelayed(true);
    render(
      <Inspector
        {...baseProps({ file: 'B.java', text: 'more', glow: { line: 99 } })}
      />
    );
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(editorProbe.revealLineInCenter).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(editorProbe.revealLineInCenter).toHaveBeenCalledWith(99);
    expect(editorProbe.createDecorationsCollection).toHaveBeenCalledTimes(1);
  });

  it('routes back/forward clicks and disables buttons by stack position', () => {
    const onBack = vi.fn();
    const onForward = vi.fn();
    render(
      <Inspector
        {...baseProps({ file: 'A.java', text: 'content', canGoBack: true, canGoForward: false, onBack, onForward })}
      />
    );
    const back = screen.getByTestId('inspector-back');
    const forward = screen.getByTestId('inspector-forward');
    expect(back).not.toBeDisabled();
    expect(forward).toBeDisabled();

    fireEvent.click(back);
    expect(onBack).toHaveBeenCalledTimes(1);
    fireEvent.click(forward);
    expect(onForward).not.toHaveBeenCalled();
  });

  it('Issue 28: copies the agent context through the callback when a file is open', async () => {
    const onCopyAgentContext = vi.fn().mockResolvedValue(undefined);
    render(
      <Inspector
        {...baseProps({
          file: 'src/main/java/OrderController.java',
          text: 'content',
          onCopyAgentContext
        })}
      />
    );
    const button = screen.getByTestId('copy-agent-context');
    await act(async () => {
      fireEvent.click(button);
    });
    expect(onCopyAgentContext).toHaveBeenCalledTimes(1);
  });

  it('Issue 28: hides the copy button until a file is open', () => {
    render(<Inspector {...baseProps()} />);
    expect(screen.queryByTestId('copy-agent-context')).not.toBeInTheDocument();
  });

  it('v1.4 ticket 07: exports the single-file HTML report for the focused symbol', async () => {
    const onExportHtml = vi.fn();
    render(
      <Inspector
        {...baseProps({
          file: 'src/main/java/OrderController.java',
          text: 'content',
          symbolName: 'hello',
          onExportHtml
        })}
      />
    );
    const button = screen.getByTestId('export-html-report');
    await act(async () => {
      fireEvent.click(button);
    });
    expect(onExportHtml).toHaveBeenCalledTimes(1);
  });

  it('v1.4 ticket 07: hides the HTML export button without a handler or symbol', () => {
    render(<Inspector {...baseProps({ file: 'a.ts', text: 'x', symbolName: 'hello' })} />);
    expect(screen.queryByTestId('export-html-report')).not.toBeInTheDocument();
    render(<Inspector {...baseProps({ file: 'a.ts', text: 'x', onExportHtml: vi.fn() })} />);
    expect(screen.queryByTestId('export-html-report')).not.toBeInTheDocument();
  });

  it('Issue 31: shows the token budget progress and line range in the header', () => {
    render(
      <Inspector
        {...baseProps({
          file: 'src/main/java/OwnerController.java',
          text: 'public class OwnerController {',
          glow: { line: 88, lineEnd: 112 },
          usage: { input: 1600, output: 1820, total: 3420, source: 'provider' }
        })}
      />
    );
    expect(screen.getByTestId('inspector-line')).toHaveTextContent('88 ~ 112');
    expect(screen.getByTestId('inspector-token-budget')).toHaveTextContent('3,420 / 6,000 Tokens');
  });
});

describe('Inspector breadcrumb (v0.11 Stage 4)', () => {
  beforeEach(() => {
    editorProbe.clearAll();
  });

  it('renders repo > file > symbol segments for the open file', () => {
    render(
      <Inspector
        {...baseProps({
          repoName: 'petclinic',
          file: 'src/main/java/OwnerController.java',
          text: 'content',
          symbolName: 'listOwners'
        })}
      />
    );
    expect(screen.getByTestId('inspector-breadcrumb')).toBeInTheDocument();
    expect(screen.getByTestId('breadcrumb-repo')).toHaveTextContent('petclinic');
    expect(screen.getByTestId('breadcrumb-file')).toHaveTextContent(
      'src/main/java/OwnerController.java'
    );
    expect(screen.getByTestId('breadcrumb-symbol')).toHaveTextContent('listOwners');
  });

  it("navigates to the file's first line when the file segment is clicked", async () => {
    const onOpenFile = vi.fn();
    const user = userEvent.setup();
    render(
      <Inspector
        {...baseProps({
          repoName: 'petclinic',
          file: 'src/main/java/OwnerController.java',
          text: 'content',
          onOpenFile
        })}
      />
    );
    await user.click(screen.getByTestId('breadcrumb-file'));
    expect(onOpenFile).toHaveBeenCalledWith('src/main/java/OwnerController.java', 1);
  });

  it('invokes onBackToDashboard when the repo segment is clicked', async () => {
    const onBackToDashboard = vi.fn();
    const user = userEvent.setup();
    render(
      <Inspector
        {...baseProps({
          repoName: 'petclinic',
          file: 'A.java',
          text: 'content',
          onBackToDashboard
        })}
      />
    );
    await user.click(screen.getByTestId('breadcrumb-repo'));
    expect(onBackToDashboard).toHaveBeenCalledTimes(1);
  });

  it('keeps the current line when the symbol segment is clicked', async () => {
    const onOpenFile = vi.fn();
    const user = userEvent.setup();
    render(
      <Inspector
        {...baseProps({
          repoName: 'petclinic',
          file: 'A.java',
          text: 'content',
          glow: { line: 42 },
          symbolName: 'listOwners',
          onOpenFile
        })}
      />
    );
    await user.click(screen.getByTestId('breadcrumb-symbol'));
    expect(onOpenFile).toHaveBeenCalledWith('A.java', 42, undefined, 'listOwners');
  });
});

describe('Inspector reverse-deps panel (v0.6 closeout)', () => {
  beforeEach(() => {
    editorProbe.clearAll();
  });

  const openFileProps = (overrides: Partial<InspectorProps> = {}): InspectorProps =>
    baseProps({
      file: 'src/main/java/OwnerController.java',
      text: 'content',
      symbolName: 'addOwner',
      ...overrides
    });

  it('hides the panel when the navigation carries no symbol name', () => {
    render(<Inspector {...baseProps({ file: 'A.java', text: 'content' })} />);
    expect(screen.queryByTestId('inspector-reverse-deps')).not.toBeInTheDocument();
  });

  it('shows a loading hint while callers resolve', () => {
    render(
      <Inspector
        {...openFileProps({
          reverseDeps: { result: null, loading: true, error: null }
        })}
      />
    );
    expect(screen.getByTestId('reverse-deps-loading')).toBeInTheDocument();
  });

  it('renders caller chips with the call-site line and a count badge', () => {
    render(
      <Inspector
        {...openFileProps({
          reverseDeps: {
            result: {
              repoId: 'r1',
              target: { name: 'addOwner', file: 'src/OwnerController.java', line: 30 },
              callers: [
                {
                  file: 'src/main/java/OwnerUi.java',
                  method: 'openAddForm',
                  line: 12,
                  callLine: 44
                }
              ],
              count: 1,
              fallback: false
            },
            loading: false,
            error: null
          }
        })}
      />
    );
    expect(screen.getByTestId('reverse-deps-count')).toHaveTextContent('1');
    const chip = screen.getByTestId('reverse-deps-caller');
    expect(chip).toHaveTextContent('openAddForm');
    expect(chip).toHaveTextContent('OwnerUi.java L44');
  });

  it('shows an explicit empty state when the symbol has no static callers', () => {
    render(
      <Inspector
        {...openFileProps({
          reverseDeps: {
            result: {
              repoId: 'r1',
              target: { name: 'main', file: 'src/App.java', line: 1 },
              callers: [],
              count: 0,
              fallback: false
            },
            loading: false,
            error: null
          }
        })}
      />
    );
    expect(screen.getByTestId('reverse-deps-empty')).toBeInTheDocument();
  });

  it('falls back to a muted hint when the symbol cannot be resolved', () => {
    render(
      <Inspector
        {...openFileProps({
          reverseDeps: {
            result: null,
            loading: false,
            error: 'listReverseDeps failed: 400 : Start symbol not found: nope'
          }
        })}
      />
    );
    expect(screen.getByTestId('reverse-deps-error')).toBeInTheDocument();
    expect(screen.queryByTestId('reverse-deps-count')).not.toBeInTheDocument();
  });

  it('navigates to the call site (callLine) with the caller method as symbol', () => {
    const onOpenFile = vi.fn();
    render(
      <Inspector
        {...openFileProps({
          reverseDeps: {
            result: {
              repoId: 'r1',
              target: { name: 'addOwner', file: 'src/OwnerController.java', line: 30 },
              callers: [
                { file: 'src/main/java/OwnerUi.java', method: 'openAddForm', line: 12, callLine: 44 }
              ],
              count: 1,
              fallback: false
            },
            loading: false,
            error: null
          },
          onOpenFile
        })}
      />
    );
    fireEvent.click(screen.getByTestId('reverse-deps-caller'));
    expect(onOpenFile).toHaveBeenCalledWith(
      'src/main/java/OwnerUi.java',
      44,
      undefined,
      'openAddForm'
    );
  });
});

/* 证据面（codecompass-surface-20261201）— commit 指纹、等价调用、file:line 锚点。 */
const evidenceRepo: Repo = {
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
const FULL_HASH = '0123456789abcdef0123456789abcdef01234567';

describe('证据面：Inspector commit 事实（codecompass-surface-20261201）', () => {
  const renderWithCommit = (commit: string | undefined) =>
    render(
      <Inspector
        {...baseProps({
          repo: { ...evidenceRepo, ...(commit === undefined ? {} : { commit }) },
          file: 'src/main/java/OwnerController.java',
          text: 'content'
        })}
      />
    );

  it('shows the first seven characters of a 40-character hash', () => {
    renderWithCommit(FULL_HASH);
    expect(screen.getByTestId('evidence-commit')).toHaveTextContent('0123456');
    expect(screen.getByTestId('evidence-commit')).not.toHaveTextContent(FULL_HASH);
  });

  it('marks a dirty tree next to the short hash', () => {
    renderWithCommit(`${FULL_HASH}+dirty`);
    expect(screen.getByTestId('evidence-commit')).toHaveTextContent('0123456');
    expect(screen.getByTestId('evidence-commit')).toHaveTextContent('有未提交改动');
  });

  it('shows 未纳入版本控制 for an unversioned tree', () => {
    renderWithCommit('unversioned');
    expect(screen.getByTestId('evidence-commit')).toHaveTextContent('未纳入版本控制');
  });

  it('shows 未记录 when the repo carries no commit field', () => {
    renderWithCommit(undefined);
    expect(screen.getByTestId('evidence-commit')).toHaveTextContent('未记录');
  });
});

describe('证据面：Inspector 等价调用（codecompass-surface-20261201）', () => {
  it('renders the CLI command and the matching MCP tool, copying text on click', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, 'clipboard', {
      value: { writeText },
      configurable: true
    });
    render(
      <Inspector
        {...baseProps({
          repo: evidenceRepo,
          file: 'src/main/java/OwnerController.java',
          text: 'content',
          symbolName: 'listOrders'
        })}
      />
    );
    const command = screen.getByTestId('evidence-mcp-command');
    expect(command).toHaveTextContent(
      'codecompass trace listOrders C:/projects/spring-petclinic --json'
    );
    expect(command).toHaveTextContent('codecompass_trace_call_chain');

    await act(async () => {
      fireEvent.click(command);
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0][0]).toContain(
      'codecompass trace listOrders C:/projects/spring-petclinic --json'
    );
    delete (window.navigator as { clipboard?: unknown }).clipboard;
  });

  it('shows 未记录 instead of inventing a call when no symbol is focused', () => {
    render(
      <Inspector
        {...baseProps({
          repo: evidenceRepo,
          file: 'src/main/java/OwnerController.java',
          text: 'content'
        })}
      />
    );
    expect(screen.getByTestId('evidence-mcp-command')).toHaveTextContent('未记录');
  });
});

describe('证据面：反向依赖 file:line 锚点（codecompass-surface-20261201）', () => {
  const callerResult = {
    repoId: 'r1',
    target: { name: 'addOwner', file: 'src/OwnerController.java', line: 30 },
    callers: [
      { file: 'src/main/java/OwnerUi.java', method: 'openAddForm', line: 12, callLine: 44 }
    ],
    count: 1,
    fallback: false
  };

  it('renders the caller file and its declaration line', () => {
    render(
      <Inspector
        {...baseProps({
          file: 'src/main/java/OwnerController.java',
          text: 'content',
          symbolName: 'addOwner',
          reverseDeps: { result: callerResult, loading: false, error: null }
        })}
      />
    );
    expect(screen.getByTestId('reverse-deps-caller-anchor')).toHaveTextContent(
      'src/main/java/OwnerUi.java:12'
    );
  });

  it('opens ReverseCaller.file at ReverseCaller.line with the caller method', () => {
    const onOpenFile = vi.fn();
    render(
      <Inspector
        {...baseProps({
          file: 'src/main/java/OwnerController.java',
          text: 'content',
          symbolName: 'addOwner',
          reverseDeps: { result: callerResult, loading: false, error: null },
          onOpenFile
        })}
      />
    );
    fireEvent.click(screen.getByTestId('reverse-deps-caller-anchor'));
    expect(onOpenFile).toHaveBeenCalledWith(
      'src/main/java/OwnerUi.java',
      12,
      undefined,
      'openAddForm'
    );
  });
});

/* 证据面回归（round 2）— 窄屏抽屉 Esc、截断命令的全文 tooltip、长路径锚点。 */
describe('证据面：窄屏抽屉键盘出口（round 2）', () => {
  afterEach(() => {
    delete (window as { matchMedia?: unknown }).matchMedia;
  });

  it('closes the off-canvas drawer on Escape', () => {
    const onClose = vi.fn();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => ({ matches: true })
    });
    render(<Inspector {...baseProps({ open: true, onClose })} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ignores Escape when the inspector renders as the docked desktop panel', () => {
    const onClose = vi.fn();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => ({ matches: false })
    });
    render(<Inspector {...baseProps({ open: true, onClose })} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('does not close the drawer while an aria-modal dialog owns Escape', () => {
    const onClose = vi.fn();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => ({ matches: true })
    });
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    document.body.appendChild(modal);
    try {
      render(<Inspector {...baseProps({ open: true, onClose })} />);
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      modal.remove();
    }
  });

  it('does not close the drawer while the TopBar more-menu owns Escape', () => {
    const onClose = vi.fn();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => ({ matches: true })
    });
    const menu = document.createElement('div');
    menu.setAttribute('data-testid', 'more-menu');
    document.body.appendChild(menu);
    try {
      render(<Inspector {...baseProps({ open: true, onClose })} />);
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      menu.remove();
    }
  });

  it('does not close the drawer while the model dropdown owns Escape', () => {
    const onClose = vi.fn();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => ({ matches: true })
    });
    const menu = document.createElement('div');
    menu.setAttribute('data-testid', 'topbar-model-menu');
    document.body.appendChild(menu);
    try {
      render(<Inspector {...baseProps({ open: true, onClose })} />);
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      menu.remove();
    }
  });

  // 真实浏览器里 TopBar 的 Esc handler 也在 window 冒泡阶段：它关菜单后 React
  // 在本轮派发的微任务里就把菜单摘出 DOM，冒泡阶段再查已经查不到。抽屉必须
  // 在捕获阶段就判完浮层，这个用例把「同一次 keydown 里菜单被摘掉」复现出来。
  it('still sees the overlay when a bubble listener removes it during the same keydown', () => {
    const onClose = vi.fn();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => ({ matches: true })
    });
    const menu = document.createElement('div');
    menu.setAttribute('data-testid', 'topbar-model-menu');
    document.body.appendChild(menu);
    const closeMenuFirst = () => menu.remove();
    window.addEventListener('keydown', closeMenuFirst);
    try {
      render(<Inspector {...baseProps({ open: true, onClose })} />);
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', closeMenuFirst);
      menu.remove();
    }
  });
});

describe('证据面：截断文本仍可读全文（round 2）', () => {
  it('exposes the exact copy payload as the command tooltip', () => {
    render(
      <Inspector
        {...baseProps({
          repo: evidenceRepo,
          file: 'src/main/java/OwnerController.java',
          text: 'content',
          symbolName: 'listOrders'
        })}
      />
    );
    const command = screen.getByTestId('evidence-mcp-command');
    expect(command).toHaveAttribute(
      'title',
      'codecompass trace listOrders C:/projects/spring-petclinic --json\nMCP: codecompass_trace_call_chain'
    );
    expect(command).toHaveTextContent('MCP: codecompass_trace_call_chain');
  });

  it('keeps the full file:line in the caller anchor title for long paths', () => {
    const longCaller = {
      file: 'apps/repoqa-web/src/components/ArchitectureDeltaView.tsx',
      method: 'renderDelta',
      line: 41,
      callLine: 349
    };
    render(
      <Inspector
        {...baseProps({
          file: 'apps/repoqa-web/src/client/statusLabel.ts',
          text: 'content',
          symbolName: 'statusLabel',
          reverseDeps: {
            result: {
              repoId: 'r1',
              target: { name: 'statusLabel', file: 'x', line: 1 },
              callers: [longCaller],
              count: 1,
              fallback: false
            },
            loading: false,
            error: null
          }
        })}
      />
    );
    const anchor = screen.getByTestId('reverse-deps-caller-anchor');
    expect(anchor).toHaveTextContent(
      'apps/repoqa-web/src/components/ArchitectureDeltaView.tsx:41'
    );
    expect(anchor).toHaveAttribute(
      'title',
      'apps/repoqa-web/src/components/ArchitectureDeltaView.tsx:41'
    );
    expect(anchor.querySelector('.truncate')).not.toBeNull();
  });
});
