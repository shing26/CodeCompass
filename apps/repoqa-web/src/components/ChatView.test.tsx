// ChatView tests (v0.24.0 chat-merge): sessions, streaming, cite deep-links
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChatView } from './ChatView';
import { ApiError } from '../client/errorCodes';
import type { RepoQAClient, ChatTurnResult } from '../client/RepoQAClient';
import type { TraceStep } from '../types';
import type { ChatHintEvent, ChatProgressEvent } from '../../../../packages/contracts/src/index';

function makeChatClient(overrides: Partial<RepoQAClient['chat']> = {}): RepoQAClient['chat'] {
  const defaults = {
    listSessions: vi.fn().mockResolvedValue([
      { id: 'chat-s1', repoId: 'repo-1', title: '会话 A', createdAt: '2026-09-07T00:00:00Z' }
    ]),
    createSession: vi
      .fn()
      .mockResolvedValue({ id: 'chat-s2', repoId: 'repo-1', title: '会话 B', createdAt: '' }),
    messages: vi.fn().mockResolvedValue([
      { id: 1, sessionId: 'chat-s1', role: 'user', content: '上一问', citations: null },
      {
        id: 2,
        sessionId: 'chat-s1',
        role: 'assistant',
        content: '结论 [cite: 1]',
        citations: JSON.stringify([
          { n: 1, tool: 'codecompass_diagnose', args: { repoId: 'repo-1', symbolOrMethod: 'OwnerRepository.findAll' }, ms: 3 }
        ])
      }
    ]),
    chatSend: vi.fn().mockResolvedValue({
      answer: '本轮结论 [cite: 1]',
      citations: [{ n: 1, tool: 'codecompass_scan', args: { repoId: 'repo-1' }, ms: 4 }],
      steps: 2,
      fallback: false
    }),
    switchModel: vi.fn().mockResolvedValue(undefined),
    deleteSession: vi.fn().mockResolvedValue(undefined),
    modelInfo: vi.fn().mockResolvedValue({ profiles: ['default'], active: 'default', configured: true })
  };
  return { ...defaults, ...overrides } as unknown as RepoQAClient['chat'];
}

function renderChat(
  chatClientOverrides: Partial<RepoQAClient['chat']> = {},
  onSendImpl?: (
    message: string,
    handlers: {
      onDelta: (t: string) => void;
      onProgress?: (e: ChatProgressEvent) => void;
      onHint?: (e: ChatHintEvent) => void;
    },
    sessionId: string,
    signal?: AbortSignal
  ) => Promise<ChatTurnResult | null>,
  props: Partial<Parameters<typeof ChatView>[0]> = {}
) {
  const chatClient = makeChatClient(chatClientOverrides);
  const client = { chat: chatClient } as unknown as RepoQAClient;
  const onNavigate = vi.fn();
  render(
    <ChatView
      {...props}
      client={client}
      repoId="repo-1"
      repoName="petclinic"
      onNavigate={onNavigate}
      onBackToWorkbench={vi.fn()}
      onSend={
        onSendImpl ??
        (async (message, handlers) => {
          handlers.onDelta('流式前缀 ');
          return chatClient.chatSend('chat-s1', message, handlers);
        })
      }
    />
  );
  return { chatClient, onNavigate };
}

describe('v1.2.x（Round5 R5-05）流式可感知 / 可中断', () => {
  /** 一个永不自己结束的流：只有外部 abort 才收口——真实等待中的最坏形态。 */
  function hangingSend() {
    return (_m: string, handlers: { onDelta: (t: string) => void }, _sid: string, signal?: AbortSignal) =>
      new Promise<ChatTurnResult>((_resolve, reject) => {
        handlers.onDelta('开头几个字 ');
        signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
  }

  it('busy 时把发送键换成停止键，并把 signal 交给调用方', async () => {
    const user = userEvent.setup();
    renderChat({}, hangingSend());
    await user.click(await screen.findByTestId('chat-new-session'));
    await user.type(screen.getByTestId('chat-question'), '慢慢想');
    await user.click(screen.getByTestId('chat-send'));

    const stop = await screen.findByTestId('chat-stop');
    expect(stop).toBeInTheDocument();
    // 修前 busy 时只有一个禁用态的「…」，没有出口
    expect(screen.queryByTestId('chat-send')).not.toBeInTheDocument();
  });

  it('点停止 → abort 生效、部分内容保留、如实标注已停止且不弹错误', async () => {
    const user = userEvent.setup();
    renderChat({}, hangingSend());
    await user.click(await screen.findByTestId('chat-new-session'));
    await user.type(screen.getByTestId('chat-question'), '慢慢想');
    await user.click(screen.getByTestId('chat-send'));
    await screen.findByTestId('chat-stop');

    await user.click(screen.getByTestId('chat-stop'));

    await waitFor(() => expect(screen.getByText(/已停止/)).toBeInTheDocument());
    // 已收到的部分内容不丢
    expect(screen.getByText(/开头几个字/)).toBeInTheDocument();
    // 用户主动停止不是错误
    expect(screen.queryByTestId('chat-error')).not.toBeInTheDocument();
    // 停止后发送键回来，可以再问
    expect(await screen.findByTestId('chat-send')).toBeInTheDocument();
  });

  it('等待期如实显示已用时与首字延迟（R5-05：修前只有三个点）', async () => {
    const user = userEvent.setup();
    renderChat({}, hangingSend());
    await user.click(await screen.findByTestId('chat-new-session'));
    await user.type(screen.getByTestId('chat-question'), '慢慢想');
    await user.click(screen.getByTestId('chat-send'));

    const timing = await screen.findByTestId('chat-timing');
    await waitFor(() => expect(timing).toHaveTextContent(/首字/));
    expect(timing).toHaveTextContent(/已用/);
  });
});

describe('ChatView (chat-merge Q4)', () => {
  it('renders persisted messages with clickable cite badges after opening a session', async () => {
    const user = userEvent.setup();
    const { onNavigate } = renderChat();
    await waitFor(() => expect(screen.getByText('会话 A')).toBeInTheDocument());
    await user.click(screen.getByText('会话 A'));
    await waitFor(() => expect(screen.getByText('上一问')).toBeInTheDocument());
    expect(screen.getByText('结论')).toBeInTheDocument();
    await user.click(screen.getByText('1', { selector: '.chat-cite' }));
    expect(screen.getByTestId('chat-cite-detail').textContent).toContain('codecompass_diagnose');
    await user.click(screen.getByText('在拓扑中查看 →'));
    expect(onNavigate).toHaveBeenCalledWith('OwnerRepository.findAll');
  });

  it('streams a new turn and swaps in the sanitized done.answer (QA-01 回写)', async () => {
    const user = userEvent.setup();
    const { chatClient } = renderChat(
      {},
      async (_message, handlers) => {
        handlers.onDelta('正在分析…（流式残片）');
        return { answer: '最终干净结论', citations: [], steps: 3, fallback: false };
      }
    );
    await waitFor(() => expect(screen.getByTestId('chat-new-session')).toBeInTheDocument());
    await user.click(screen.getByTestId('chat-new-session'));
    await user.type(screen.getByTestId('chat-question'), 'scan 一下');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(screen.getByText('最终干净结论')).toBeInTheDocument());
    // R2-03 + QA-01：流式残片被净化后的 done.answer 回写覆盖；
    // onSend 直连替换（本测绕过 chatSend）——chatClient 仅断言未被旁路调用
    expect(screen.queryByText('正在分析…')).not.toBeInTheDocument();
    expect(chatClient.chatSend).not.toHaveBeenCalled();
  });

  it('creates a session from the sidebar button when none is active', async () => {
    const user = userEvent.setup();
    const chatClientOverrides: Partial<RepoQAClient['chat']> = {
      listSessions: vi.fn().mockResolvedValue([])
    };
    const { chatClient } = renderChat(chatClientOverrides);
    await waitFor(() => expect(screen.getByTestId('chat-new-session')).toBeInTheDocument());
    await user.click(screen.getByTestId('chat-new-session'));
    await waitFor(() => expect(chatClient.createSession).toHaveBeenCalledWith('repo-1'));
  });
});

describe('ChatView read-side naming (v0.26-A ticket 01)', () => {
  it('brands the entry 架构问答 (no 助手) and folds the read-only bottom line into the empty state', async () => {
    renderChat({ listSessions: vi.fn().mockResolvedValue([]) });
    await waitFor(() => expect(screen.getByTestId('chat-view')).toBeInTheDocument());
    // 入口名唯一化：去"助手"
    const brand = screen.getByTestId('chat-brand');
    expect(brand).toHaveTextContent('架构问答');
    expect(brand.textContent).not.toContain('助手');
    // 空态底线声明常驻（与 [cite] 溯源句同段）
    expect(screen.getByTestId('chat-messages')).toHaveTextContent('引擎只读，改动由你执行');
  });

  it('titles a fresh session 新会话 (canonical, was 新对话)', async () => {
    renderChat({ listSessions: vi.fn().mockResolvedValue([]) });
    await waitFor(() => expect(screen.getByTestId('chat-session-title')).toBeInTheDocument());
    expect(screen.getByTestId('chat-session-title')).toHaveTextContent('新会话 · petclinic');
  });
});

describe('ChatView layout completion (v0.27-UI ticket 01)', () => {
  // 骨架 CSS 从未存在（裸 HTML 根因）——本轮以 Tailwind 语义类补全，
  // jsdom 不装 CSS，断言类名/DOM 结构即布局契约。
  it('composer is a sticky bottom bar with an auto-growing textarea', async () => {
    renderChat({ listSessions: vi.fn().mockResolvedValue([]) });
    await waitFor(() => expect(screen.getByTestId('chat-question')).toBeInTheDocument());
    const composer = screen.getByTestId('chat-question').closest('.chat-composer');
    expect(composer).not.toBeNull();
    expect(composer).toHaveClass('sticky', 'bottom-0');
    expect(screen.getByTestId('chat-question')).toHaveAttribute('rows', '1');
  });

  it('messages render as role bubbles: assistant self-start surface, user self-end accent', async () => {
    const user = userEvent.setup();
    renderChat();
    await waitFor(() => expect(screen.getByTestId('chat-question')).toBeInTheDocument());
    await user.type(screen.getByTestId('chat-question'), '这个仓库架构如何？');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(screen.getByTestId('chat-messages').querySelector('.chat-msg.user')).toBeTruthy());

    const userBubble = screen.getByTestId('chat-messages').querySelector('.chat-msg.user');
    const assistantBubble = screen.getByTestId('chat-messages').querySelector('.chat-msg.assistant');
    expect(userBubble?.className).toMatch(/self-end/);
    const userBubbleClasses = (userBubble?.className ?? '').split(/\s+/);
    expect(userBubbleClasses).toContain('bg-accent');
    expect(userBubbleClasses).toContain('text-on-accent');
    expect(userBubbleClasses).not.toContain('bg-accent/10');
    await waitFor(() => expect(assistantBubble?.textContent).toContain('本轮结论'));
    expect(assistantBubble?.className).toMatch(/self-start/);
    expect(assistantBubble?.className).toMatch(/bg-surface/);
  });

  it('narrow-screen session sidebar is off-canvas and toggles via ☰ with a backdrop', async () => {
    const user = userEvent.setup();
    renderChat({ listSessions: vi.fn().mockResolvedValue([]) });
    await waitFor(() => expect(screen.getByTestId('chat-view')).toBeInTheDocument());
    const side = document.querySelector('.chat-side');
    expect(side).not.toBeNull();
    // 默认收起（md: 以上由 md:translate-x-0 静态展开，jsdom 只看类）
    expect(side?.className).toMatch(/-translate-x-full/);
    expect(screen.queryByTestId('chat-side-backdrop')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('chat-side-toggle'));
    expect(side?.className).toMatch(/(^|\s)translate-x-0(\s|$)/);
    expect(screen.getByTestId('chat-side-backdrop')).toBeInTheDocument();

    await user.click(screen.getByTestId('chat-side-backdrop'));
    expect(side?.className).toMatch(/-translate-x-full/);
    expect(screen.queryByTestId('chat-side-backdrop')).not.toBeInTheDocument();
  });

  it('v0.27-B R3: renders human guidance (not the raw server sentence) when a coded error arrives', async () => {
    const user = userEvent.setup();
    renderChat(
      {},
      async () => {
        throw new ApiError('unknown session', 'chat_session_not_found', 404);
      }
    );
    await waitFor(() => expect(screen.getByTestId('chat-new-session')).toBeInTheDocument());
    await user.click(screen.getByTestId('chat-new-session'));
    await user.type(screen.getByTestId('chat-question'), '随便一问');
    await user.click(screen.getByTestId('chat-send'));
    const box = await waitFor(() => {
      const el = screen.getByTestId('chat-error');
      expect(el.textContent).toContain('这个会话已经不在了');
      return el;
    });
    // 指引之外保留原始错误供本机排障
    expect(box.textContent).toContain('unknown session');
    // v1.2.x（R4-15）— 零输出失败不留空白 assistant 泡：error 出现时消息流里
    // 不应残留一个空 content 的流式占位。
    const emptyAssistant = document.querySelectorAll('.chat-msg.assistant');
    expect(Array.from(emptyAssistant).every((el) => (el.textContent ?? '').trim() !== '')).toBe(
      true
    );
  });
});

describe('v1.2 票 05 a11y（V27-15）', () => {
  it('v1.2.x R4-19: shows the draft-ready hint after privacy consent (no silent non-send)', () => {
    renderChat({}, undefined, { draftReady: true, onDismissDraftReady: vi.fn() });
    const hint = screen.getByTestId('chat-draft-ready');
    expect(hint).toHaveTextContent('点「发送」发出');
  });

  it('message area is an aria log landmark with explicit polite liveness', async () => {
    renderChat();
    const log = await screen.findByTestId('chat-messages');
    expect(log).toHaveAttribute('role', 'log');
    expect(log).toHaveAttribute('aria-live', 'polite');
    expect(log).toHaveAttribute('aria-atomic', 'false');
    expect(log).toHaveAttribute('aria-label', '对话消息');
  });

  it('folds a long persisted answer behind 展开全文 and restores it fully on expand', async () => {
    const long = 'A'.repeat(3000); // > LONG_ANSWER_CHARS (2400)
    // fireEvent（同步）而非 userEvent：3k 字符的 DOM 下 userEvent 的可交互性
    // 检查会把 5s 用例预算磨穿（本用例只验证折叠契约，不需要指针语义）。
    renderChat({
      messages: vi.fn().mockResolvedValue([
        { id: 1, sessionId: 'chat-s1', role: 'user', content: '长问题', citations: null },
        { id: 2, sessionId: 'chat-s1', role: 'assistant', content: long, citations: null }
      ])
    });
    await waitFor(() => expect(screen.getByText('会话 A')).toBeInTheDocument());
    fireEvent.click(screen.getByText('会话 A'));
    const toggle = await screen.findByTestId('chat-expand-answer');
    expect(toggle).toHaveTextContent('展开全文');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    // 折叠态：正文被截断（不出现 2401 连续的 A），读屏/DOM 节点回到可控量级
    const logText = () => screen.getByTestId('chat-messages').textContent ?? '';
    expect(logText().includes('A'.repeat(2401))).toBe(false);

    fireEvent.click(toggle);
    expect(screen.getByTestId('chat-expand-answer')).toHaveAttribute('aria-expanded', 'true');
    // 展开态：折叠态不丢内容——完整回放（3000 个 A 全在）
    expect(logText().includes('A'.repeat(3000))).toBe(true);

    fireEvent.click(screen.getByTestId('chat-expand-answer'));
    expect(logText().includes('A'.repeat(3000))).toBe(false);
  });

  it('short answers carry no fold control', async () => {
    renderChat();
    await screen.findByTestId('chat-messages');
    await waitFor(() => expect(screen.getByText(/结论/)).toBeInTheDocument());
    expect(screen.queryByTestId('chat-expand-answer')).not.toBeInTheDocument();
  });

  it('v1.2 收口：折叠切点不切半 [cite: N]（残片不渲染成字面文本）', async () => {
    // 第 ~2396 字符处起是一个 cite——暴力 slice 会产出 "[cite: 12" 字面残片。
    const content = `${'A'.repeat(2395)}[cite: 12] 尾部说明`;
    renderChat({
      messages: vi.fn().mockResolvedValue([
        { id: 1, sessionId: 'chat-s1', role: 'user', content: '长问题', citations: null },
        {
          id: 2,
          sessionId: 'chat-s1',
          role: 'assistant',
          content,
          citations: JSON.stringify([{ n: 12, tool: 'codecompass_scan', args: {}, ms: 1 }])
        }
      ])
    });
    await waitFor(() => expect(screen.getByText('会话 A')).toBeInTheDocument());
    fireEvent.click(screen.getByText('会话 A'));
    const toggle = await screen.findByTestId('chat-expand-answer');
    // 折叠态：残片被剥掉——既无完整角标文本也无 "[cite: 1" 半截残片
    expect(screen.getByTestId('chat-messages').textContent).not.toContain('[cite:');
    fireEvent.click(toggle);
    // 展开后完整内容里 cite 是可点的角标（不是字面文本）
    await waitFor(() =>
      expect(screen.getByTestId('chat-expand-answer')).toHaveAttribute('aria-expanded', 'true')
    );
    expect(screen.getByTestId('chat-messages').textContent).not.toContain('[cite:');
  });
});
// ---------- v1.8 chat 进度与慢提示（ADR-0024） ----------

describe('v1.8 服务端进度与慢提示（ADR-0024）', () => {
  function progressSend(hint: ChatHintEvent) {
    return (
      _m: string,
      handlers: {
        onDelta: (t: string) => void;
        onProgress?: (e: ChatProgressEvent) => void;
        onHint?: (e: ChatHintEvent) => void;
      },
      _sid: string,
      signal?: AbortSignal
    ) =>
      new Promise<ChatTurnResult>((_resolve, reject) => {
        handlers.onProgress?.({ phase: 'tool', step: 2, tool: 'codecompass_scan', turnId: 't', elapsedMs: 10 });
        handlers.onHint?.(hint);
        signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
  }

  async function startTurn() {
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('chat-new-session'));
    await user.type(screen.getByTestId('chat-question'), '慢慢想');
    await user.click(screen.getByTestId('chat-send'));
    return user;
  }

  it('进度行如实显示正在调用的工具与步号', async () => {
    renderChat({}, progressSend({ code: 'SLOW_FIRST_TOKEN', elapsedMs: 15000, profile: 'default', profilesAvailable: 2 }));
    await startTurn();
    const line = await screen.findByTestId('chat-progress');
    expect(line).toHaveTextContent('正在调用 codecompass_scan（第 2 步）');
  });

  it('慢提示在多档位时给出「切换档位」建议', async () => {
    renderChat({}, progressSend({ code: 'SLOW_FIRST_TOKEN', elapsedMs: 15000, profile: 'default', profilesAvailable: 2 }));
    await startTurn();
    const hint = await screen.findByTestId('chat-hint');
    expect(hint).toHaveTextContent('模型响应较慢');
    expect(hint).toHaveTextContent('切换档位');
  });

  it('只有单档位时不建议切换档位', async () => {
    renderChat({}, progressSend({ code: 'VERY_SLOW_FIRST_TOKEN', elapsedMs: 45000, profile: 'default', profilesAvailable: 1 }));
    await startTurn();
    const hint = await screen.findByTestId('chat-hint');
    expect(hint).toHaveTextContent('模型响应很慢');
    expect(hint).not.toHaveTextContent('切换档位');
  });

  it('轮次结束后进度行与提示都清空（不残留成假状态）', async () => {
    renderChat({}, async (_m, handlers) => {
      handlers.onProgress?.({ phase: 'model', step: 1, turnId: 't', elapsedMs: 0 });
      return { answer: '完成', citations: [], steps: 1, fallback: false };
    });
    await startTurn();
    await waitFor(() => expect(screen.getByText('完成')).toBeInTheDocument());
    expect(screen.queryByTestId('chat-progress')).not.toBeInTheDocument();
    expect(screen.queryByTestId('chat-hint')).not.toBeInTheDocument();
  });
});
describe('v1.8 进度行在答案开始流式输出后退场（ADR-0024）', () => {
  it('首个 delta 到达后 chat-progress 消失（busy 仍为真）', async () => {
    const user = userEvent.setup();
    renderChat({}, (_m, handlers, _sid, signal) =>
      new Promise<ChatTurnResult>((_resolve, reject) => {
        handlers.onProgress?.({ phase: 'model', step: 1, turnId: 't', elapsedMs: 0 });
        window.setTimeout(() => handlers.onDelta('答案片段'), 300);
        signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      })
    );
    await user.click(await screen.findByTestId('chat-new-session'));
    await user.type(screen.getByTestId('chat-question'), '慢慢想');
    await user.click(screen.getByTestId('chat-send'));
    expect(await screen.findByTestId('chat-progress')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/答案片段/)).toBeInTheDocument());
    await waitFor(() => expect(screen.queryByTestId('chat-progress')).not.toBeInTheDocument());
    expect(screen.getByTestId('chat-stop')).toBeInTheDocument();
  });
});

describe('design-ime-enter：IME 组合中的 Enter 不发送', () => {
  async function flushAsyncWork() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it('isComposing 为真时 Enter 不发送，草稿保留', async () => {
    const onSend = vi.fn(
      async (_message: string): Promise<ChatTurnResult> => ({ answer: '已发送', citations: [], steps: 1, fallback: false })
    );
    renderChat({}, onSend);
    const textarea = await screen.findByTestId('chat-question');
    fireEvent.change(textarea, { target: { value: '半截问题' } });

    fireEvent.keyDown(textarea, { key: 'Enter', isComposing: true });
    await flushAsyncWork();

    expect(onSend).not.toHaveBeenCalled();
    expect(textarea).toHaveValue('半截问题');
  });

  it('keyCode 229（输入法组合中）时 Enter 不发送', async () => {
    const onSend = vi.fn(
      async (_message: string): Promise<ChatTurnResult> => ({ answer: '已发送', citations: [], steps: 1, fallback: false })
    );
    renderChat({}, onSend);
    const textarea = await screen.findByTestId('chat-question');
    fireEvent.change(textarea, { target: { value: '选词中' } });

    fireEvent.keyDown(textarea, { key: 'Enter', keyCode: 229 });
    await flushAsyncWork();

    expect(onSend).not.toHaveBeenCalled();
    expect(textarea).toHaveValue('选词中');
  });

  it('普通 Enter 仍然发送，Shift+Enter 仍然不发送', async () => {
    const onSend = vi.fn(
      async (_message: string): Promise<ChatTurnResult> => ({ answer: '已发送', citations: [], steps: 1, fallback: false })
    );
    renderChat({}, onSend);
    const textarea = await screen.findByTestId('chat-question');
    fireEvent.change(textarea, { target: { value: '正常问题' } });

    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true });
    await flushAsyncWork();
    expect(onSend).not.toHaveBeenCalled();

    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][0]).toBe('正常问题');
  });
});

// ---------- B7-E 模型切换失败反馈 ----------

describe('B7-E 模型切换失败可见且显示值回退', () => {
  const modelInfo = { profiles: ['default', 'alt'], active: 'default', configured: true };

  /** 让异步切换的 rejection/resolution 与随后的 setState 落盘。 */
  async function flushSwitch() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it('切换失败：hint 显示「模型切换失败」，select 仍停在原 active', async () => {
    const onSwitchModel = vi.fn().mockRejectedValue(new Error('switchModel failed: 500'));
    renderChat({}, undefined, { modelInfo, onSwitchModel });
    const select = (await screen.findByTestId('chat-model-select')) as HTMLSelectElement;
    expect(select).toHaveValue('default');

    fireEvent.change(select, { target: { value: 'alt' } });
    await flushSwitch();

    expect(onSwitchModel).toHaveBeenCalledWith('alt');
    expect(screen.getByText(/模型切换失败/)).toBeInTheDocument();
    // 未生效的档位不得留在显示值上
    expect(select).toHaveValue('default');
  });

  it('切换成功后不出现错误文案，hint 恢复「热切换即时生效」', async () => {
    const onSwitchModel = vi.fn().mockResolvedValue(undefined);
    renderChat({}, undefined, { modelInfo, onSwitchModel });
    const select = await screen.findByTestId('chat-model-select');

    fireEvent.change(select, { target: { value: 'alt' } });
    await flushSwitch();

    expect(onSwitchModel).toHaveBeenCalledWith('alt');
    expect(screen.getByText('热切换即时生效')).toBeInTheDocument();
    expect(screen.queryByText(/模型切换失败/)).not.toBeInTheDocument();
  });

  it('失败后再次选择即重试：成功后错误文案清除', async () => {
    const onSwitchModel = vi
      .fn()
      .mockRejectedValueOnce(new Error('switchModel failed: 500'))
      .mockResolvedValueOnce(undefined);
    renderChat({}, undefined, { modelInfo, onSwitchModel });
    const select = await screen.findByTestId('chat-model-select');

    fireEvent.change(select, { target: { value: 'alt' } });
    await flushSwitch();
    expect(screen.getByText(/模型切换失败/)).toBeInTheDocument();

    fireEvent.change(select, { target: { value: 'alt' } });
    await flushSwitch();

    expect(screen.getByText('热切换即时生效')).toBeInTheDocument();
    expect(screen.queryByText(/模型切换失败/)).not.toBeInTheDocument();
    expect(onSwitchModel).toHaveBeenCalledTimes(2);
  });
});

describe('design-c2 聊天失败恢复路径', () => {
  it('发送失败后保留原文、失败落在本轮条目并带重试入口', async () => {
    const user = userEvent.setup();
    renderChat({}, async () => {
      throw new ApiError('boom', 'chat_run_failed', 500);
    });
    await user.click(await screen.findByTestId('chat-new-session'));
    await user.type(screen.getByTestId('chat-question'), '失败的一问');
    await user.click(screen.getByTestId('chat-send'));

    const failed = await screen.findByTestId('chat-turn-error');
    expect(failed).toHaveAttribute('role', 'alert');
    expect(failed).toHaveTextContent('本轮回答失败');
    expect(failed).toHaveTextContent('失败的一问');
    expect(screen.getByTestId('chat-question')).toHaveValue('失败的一问');
    expect(screen.getByTestId('chat-retry')).toBeInTheDocument();
    expect(screen.getByTestId('chat-messages').querySelectorAll('.chat-msg.user')).toHaveLength(1);
    // 错误仍对读屏可感知，且顶部错误条没有替代条目级失败态
    expect(screen.getByTestId('chat-error')).toHaveTextContent('回答中途出错');
  });

  it('重试复用同一条目、不新增 user 气泡，成功后清除失败标记', async () => {
    const user = userEvent.setup();
    let calls = 0;
    const onSend = vi.fn(async (_message: string): Promise<ChatTurnResult | null> => {
      calls += 1;
      if (calls === 1) throw new ApiError('boom', 'chat_run_failed', 500);
      return { answer: '重试成功', citations: [], steps: 1, fallback: false };
    });
    renderChat({}, onSend);
    await user.click(await screen.findByTestId('chat-new-session'));
    await user.type(screen.getByTestId('chat-question'), '重试的一问');
    await user.click(screen.getByTestId('chat-send'));

    await screen.findByTestId('chat-retry');
    await user.click(screen.getByTestId('chat-retry'));

    await waitFor(() => expect(screen.getByText('重试成功')).toBeInTheDocument());
    expect(screen.queryByTestId('chat-turn-error')).not.toBeInTheDocument();
    expect(screen.queryByTestId('chat-retry')).not.toBeInTheDocument();
    expect(screen.getByTestId('chat-messages').querySelectorAll('.chat-msg.user')).toHaveLength(1);
    expect(screen.getByTestId('chat-messages').querySelectorAll('.chat-msg.assistant')).toHaveLength(1);
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onSend.mock.calls[0][0]).toBe('重试的一问');
    expect(onSend.mock.calls[1][0]).toBe('重试的一问');
  });

  it('回填原文可恢复空 composer，但不覆盖用户重新输入的新内容', async () => {
    const user = userEvent.setup();
    renderChat({}, async () => {
      throw new ApiError('boom', 'chat_run_failed', 500);
    });
    await user.click(await screen.findByTestId('chat-new-session'));
    await user.type(screen.getByTestId('chat-question'), '原始失败问题');
    await user.click(screen.getByTestId('chat-send'));

    const ta = screen.getByTestId('chat-question');
    await screen.findByTestId('chat-refill');
    await user.clear(ta);
    await user.click(screen.getByTestId('chat-refill'));
    expect(ta).toHaveValue('原始失败问题');

    await user.clear(ta);
    await user.type(ta, '已经重新输入的新内容');
    await user.click(screen.getByTestId('chat-refill'));
    expect(ta).toHaveValue('已经重新输入的新内容');
  });

  it('busy 时 textarea 保持可编辑，但 Enter 不会重复发送', async () => {
    const user = userEvent.setup();
    const onSend = vi.fn(
      (_m: string, _handlers: unknown, _sid: string, signal?: AbortSignal) =>
        new Promise<ChatTurnResult>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        })
    );
    renderChat({}, onSend);
    await user.click(await screen.findByTestId('chat-new-session'));
    await user.type(screen.getByTestId('chat-question'), '慢慢想');
    await user.click(screen.getByTestId('chat-send'));

    const ta = screen.getByTestId('chat-question');
    await screen.findByTestId('chat-stop');
    expect(ta).not.toBeDisabled();
    await user.type(ta, '继续输入');
    expect(ta).toHaveValue('继续输入');
    await act(async () => {
      fireEvent.keyDown(ta, { key: 'Enter' });
    });
    expect(onSend).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId('chat-stop'));
  });

  it('主动停止仍显示已停止语义，不渲染失败条目或错误条', async () => {
    const user = userEvent.setup();
    const onSend = vi.fn(
      (_m: string, handlers: { onDelta: (t: string) => void }, _sid: string, signal?: AbortSignal) =>
        new Promise<ChatTurnResult>((_resolve, reject) => {
          handlers.onDelta('中断前已收到的部分答案');
          signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        })
    );
    renderChat({}, onSend);
    await user.click(await screen.findByTestId('chat-new-session'));
    await user.type(screen.getByTestId('chat-question'), '可以停吗');
    await user.click(screen.getByTestId('chat-send'));

    await user.click(await screen.findByTestId('chat-stop'));
    await waitFor(() => expect(screen.getByTestId('chat-timing')).toHaveTextContent('已停止'));
    expect(screen.getByText(/中断前已收到的部分答案/)).toBeInTheDocument();
    expect(screen.queryByTestId('chat-turn-error')).not.toBeInTheDocument();
    expect(screen.queryByTestId('chat-retry')).not.toBeInTheDocument();
    expect(screen.queryByTestId('chat-error')).not.toBeInTheDocument();
  });
});

describe('B9-E 会话删除与标题即时刷新', () => {
  it('点删除 → 确认框 → 确认后调用 deleteSession、刷新列表并清空当前会话', async () => {
    const user = userEvent.setup();
    let sessions = [
      { id: 'chat-s1', repoId: 'repo-1', title: '会话 A', createdAt: '2026-09-07T00:00:00Z' }
    ];
    const listSessions = vi.fn(async () => sessions);
    const deleteSession = vi.fn(async () => {
      sessions = [];
    });
    renderChat({ listSessions, deleteSession });

    await waitFor(() => expect(screen.getByText('会话 A')).toBeInTheDocument());
    // 打开它，删除后必须清空当前消息区与 activeSession。
    await user.click(screen.getByText('会话 A'));
    await waitFor(() => expect(screen.getByText('上一问')).toBeInTheDocument());

    const del = screen.getByLabelText('删除会话「会话 A」');
    expect(del.tagName).toBe('BUTTON');
    await user.click(del);
    expect(screen.getByTestId('confirm-dialog')).toBeInTheDocument();
    const callsBefore = listSessions.mock.calls.length;

    await user.click(screen.getByTestId('confirm-ok'));

    await waitFor(() => expect(deleteSession).toHaveBeenCalledWith('chat-s1'));
    await waitFor(() => expect(listSessions.mock.calls.length).toBeGreaterThan(callsBefore));
    await waitFor(() => expect(screen.queryByText('会话 A')).not.toBeInTheDocument());
    expect(screen.queryByText('上一问')).not.toBeInTheDocument();
    expect(screen.getByTestId('chat-session-title')).toHaveTextContent('新会话 · petclinic');
  });

  it('取消确认不调用 deleteSession', async () => {
    const user = userEvent.setup();
    const { chatClient } = renderChat();
    await waitFor(() => expect(screen.getByText('会话 A')).toBeInTheDocument());

    await user.click(screen.getByLabelText('删除会话「会话 A」'));
    expect(screen.getByTestId('confirm-dialog')).toBeInTheDocument();
    await user.click(screen.getByTestId('confirm-cancel'));

    expect(chatClient.deleteSession).not.toHaveBeenCalled();
    expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
    expect(screen.getByText('会话 A')).toBeInTheDocument();
  });

  it('一轮问答结束后刷新列表并把侧栏标题换成服务端升级后的标题', async () => {
    const user = userEvent.setup();
    let upgraded = false;
    const listSessions = vi.fn(async () => [
      {
        id: 'chat-s2',
        repoId: 'repo-1',
        title: upgraded ? '升级后的摘要标题' : '未命名会话 · 09-07 00:00',
        createdAt: '2026-09-07T00:00:00Z'
      }
    ]);
    const onSend = vi.fn(async (_message: string, handlers: { onDelta: (t: string) => void }) => {
      // 服务端在首条消息入库时升级标题（CM-03），下一次 listSessions 才可见。
      upgraded = true;
      handlers.onDelta('答案片段');
      return { answer: '最终答案', citations: [], steps: 1, fallback: false };
    });
    renderChat({ listSessions }, onSend);

    await waitFor(() => expect(screen.getByText('未命名会话 · 09-07 00:00')).toBeInTheDocument());
    const callsBefore = listSessions.mock.calls.length;

    await user.type(screen.getByTestId('chat-question'), '第一问');
    await user.click(screen.getByTestId('chat-send'));

    await waitFor(() => expect(screen.getByText('最终答案')).toBeInTheDocument());
    await waitFor(() => expect(listSessions.mock.calls.length).toBeGreaterThan(callsBefore));
    await waitFor(() =>
      expect(screen.getByTestId('chat-session-title')).toHaveTextContent('升级后的摘要标题')
    );
    // 侧栏行也同步成新标题（不再停留在「未命名会话 · …」）。
    expect(screen.queryByText('未命名会话 · 09-07 00:00')).not.toBeInTheDocument();
  });

  it('busy 时删除按钮禁用（与「+ 新会话」一致）', async () => {
    const user = userEvent.setup();
    const onSend = vi.fn(
      (_m: string, handlers: { onDelta: (t: string) => void }, _sid: string, signal?: AbortSignal) =>
        new Promise<ChatTurnResult>((_resolve, reject) => {
          handlers.onDelta('起点');
          signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        })
    );
    renderChat({}, onSend);
    await waitFor(() => expect(screen.getByText('会话 A')).toBeInTheDocument());

    await user.type(screen.getByTestId('chat-question'), '慢慢想');
    await user.click(screen.getByTestId('chat-send'));
    await screen.findByTestId('chat-stop');

    expect(screen.getByLabelText('删除会话「会话 A」')).toBeDisabled();
    await user.click(screen.getByTestId('chat-stop'));
    await waitFor(() => expect(screen.getByLabelText('删除会话「会话 A」')).not.toBeDisabled());
  });

  it('服务端 409 时显示忙碌文案且不移除会话', async () => {
    const user = userEvent.setup();
    const deleteSession = vi.fn(async () => {
      throw new ApiError('该会话正在回答，稍后再删', 'chat_session_busy', 409);
    });
    renderChat({ deleteSession });
    await waitFor(() => expect(screen.getByText('会话 A')).toBeInTheDocument());

    await user.click(screen.getByLabelText('删除会话「会话 A」'));
    await user.click(screen.getByTestId('confirm-ok'));

    await waitFor(() => expect(deleteSession).toHaveBeenCalledWith('chat-s1'));
    await waitFor(() =>
      expect(screen.getByTestId('chat-error')).toHaveTextContent('该会话正在回答，稍后再删')
    );
    expect(screen.getByText('会话 A')).toBeInTheDocument();
  });
});

describe('F2 visual alignment: bubble accent, per-turn chains, reverse-dependency chip', () => {
  const traceSteps: TraceStep[] = [
    { file: 'OwnerController.java', line: 19, symbol: 'list', status: 'VERIFIED' },
    { file: 'OwnerService.java', line: 12, symbol: 'findAll', status: 'VERIFIED' },
    { file: 'OwnerRepository.java', line: 6, symbol: 'selectOwners', status: 'VERIFIED' }
  ];

  it('renders an evidence chip for each assistant turn that carries a chain, not only the last turn', async () => {
    const user = userEvent.setup();
    let turn = 0;
    renderChat(
      { listSessions: vi.fn().mockResolvedValue([]) },
      async () => {
        turn += 1;
        return {
          answer: `带证据答案 ${turn}`,
          citations: [
            {
              n: 1,
              tool: 'codecompass_scan',
              args: { repoId: 'repo-1', symbolOrMethod: `step${turn}` },
              ms: 1
            }
          ],
          steps: 1,
          fallback: true
        };
      },
      { traceSteps }
    );

    await user.click(await screen.findByTestId('chat-new-session'));
    await user.type(screen.getByTestId('chat-question'), '第一问');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(screen.getByText('带证据答案 1')).toBeInTheDocument());

    await user.type(screen.getByTestId('chat-question'), '第二问');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(screen.getByText('带证据答案 2')).toBeInTheDocument());

    const chains = screen.getAllByTestId('chat-current-chain');
    expect(chains).toHaveLength(2);
    for (const chain of chains) {
      expect(chain).toHaveTextContent('list');
      expect(chain).toHaveTextContent('findAll');
      expect(chain).toHaveTextContent('selectOwners');
      expect(chain).toHaveTextContent('已验证');
    }
  });

  it('does not fabricate a chain or reverse-dependency chip for a turn without evidence', async () => {
    const user = userEvent.setup();
    let turn = 0;
    renderChat(
      { listSessions: vi.fn().mockResolvedValue([]) },
      async () => {
        turn += 1;
        return turn === 1
          ? { answer: '无证据答案', citations: [], steps: 1, fallback: true }
          : {
              answer: '有证据答案',
              citations: [
                { n: 1, tool: 'codecompass_scan', args: { repoId: 'repo-1' }, ms: 1 }
              ],
              steps: 1,
              fallback: true
            };
      },
      { traceSteps }
    );

    await user.click(await screen.findByTestId('chat-new-session'));
    await user.type(screen.getByTestId('chat-question'), '第一问');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(screen.getByText('无证据答案')).toBeInTheDocument());

    await user.type(screen.getByTestId('chat-question'), '第二问');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(screen.getByText('有证据答案')).toBeInTheDocument());

    expect(screen.getAllByTestId('chat-current-chain')).toHaveLength(1);
    expect(screen.queryByTestId('chat-evidence-reverse-deps')).not.toBeInTheDocument();
  });

  it('renders a reverse-dependency chip only when a citation carries real reverse-dep data', async () => {
    const user = userEvent.setup();
    renderChat(
      { listSessions: vi.fn().mockResolvedValue([]) },
      async () => ({
        answer: '带反向依赖答案',
        citations: [
          { n: 1, tool: 'codecompass_scan', args: { repoId: 'repo-1' }, ms: 1 },
          {
            n: 2,
            tool: 'codecompass_diagnose',
            args: { repoId: 'repo-1', reverseDependencyCount: 3 },
            ms: 2
          }
        ],
        steps: 1,
        fallback: false
      })
    );

    await user.click(await screen.findByTestId('chat-new-session'));
    await user.type(screen.getByTestId('chat-question'), '谁在调用它？');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(screen.getByText('带反向依赖答案')).toBeInTheDocument());

    const chips = screen.getAllByTestId('chat-evidence-reverse-deps');
    expect(chips).toHaveLength(1);
    expect(chips[0]).toHaveTextContent('反向依赖 3');
  });
});
