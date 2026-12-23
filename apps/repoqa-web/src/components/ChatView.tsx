import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { RepoQAClient, ChatCitation, ChatTurnResult, ChatPlanCard } from '../client/RepoQAClient';
import { describeError } from '../client/errorCodes';
import { statusLabel } from '../client/statusLabel';
import { PlanCardView } from './PlanCardView';
import { ConfirmDialog } from './ConfirmDialog';
import { Badge } from './ui/Badge';
import type { LlmRuntimeMode, TraceStep } from '../types';
import type { ChatHintEvent, ChatProgressEvent } from '../../../../packages/contracts/src/index';

/** 改造 3：快捷交互卡片——标题 + 副标题（意图），点击直发请求。 */
const STARTER_CARDS = [
  {
    title: '全库架构透视',
    subtitle: '梳理整体分层、核心模块与技术栈分布',
    prompt: '这个仓库的整体架构和技术栈是怎样的？分层和核心模块是什么？'
  },
  {
    title: '高危大文件与孤立代码',
    subtitle: '定位 Top 极值大文件与无入度符号',
    prompt: '分析此仓是否有死代码或高风险大文件？列出最值得关注的几个。'
  },
  {
    title: '核心业务调用链路',
    subtitle: '基于当前 Routes 绘制端到端调用链',
    prompt: '梳理核心业务的全链路调用关系，画出主要请求的时序图。'
  },
  {
    title: '变更风险评估',
    subtitle: '分析特定方法或未提交修改的影响范围',
    prompt: '分析这个仓库的变更风险：哪些方法改动影响面最大？'
  }
];

/** ADR-0024 — 进度事件 → 一行中文状态（服务端只给机器字段，文案在客户端）。 */
export function progressLabel(event: ChatProgressEvent): string {
  const tool = event.tool ?? '工具';
  if (event.phase === 'tool') {
    return typeof event.toolMs === 'number'
      ? `工具已返回：${tool}（${(event.toolMs / 1000).toFixed(1)}s）`
      : `正在调用 ${tool}（第 ${event.step} 步）`;
  }
  if (event.phase === 'synthesis') return `正在汇总结论（第 ${event.step} 步）`;
  if (event.phase === 'retry') return `正在重试生成（第 ${event.step} 步）`;
  return `模型思考中（第 ${event.step} 步）`;
}

/** ADR-0024 — 慢提示文案；仅多档位时才给「切换档位」建议。 */
export function hintLabel(event: ChatHintEvent): string {
  if (event.code === 'TOOL_LONG_RUNNING') return '工具执行较久，可继续等待或停止';
  const base = event.code === 'VERY_SLOW_FIRST_TOKEN' ? '模型响应很慢' : '模型响应较慢';
  return event.profilesAvailable > 1 ? `${base}，可继续等待、停止或切换档位` : `${base}，可继续等待或停止`;
}

interface ChatEntry {
  key: string;
  role: 'user' | 'assistant';
  content: string;
  citations?: ChatCitation[];
  planCards?: ChatPlanCard[];
  streaming?: boolean;
  regenerating?: boolean;
  /** 服务端判定本轮走了本地确定性回退（不依赖模型）。 */
  fallback?: boolean;
  /** design-c2 — 本轮发送失败；失败块挂在这个 assistant 条目上，不再只靠顶部红条。 */
  failed?: boolean;
  failureMessage?: string;
  /** 失败轮次的原始问题：用于一键回填与原地重试。 */
  question?: string;
  /**
   * Per-turn call-chain snapshot (F2). Captured when this turn completes with
   * citations; turns without evidence keep it undefined and render no chain.
   */
  traceSteps?: TraceStep[];
}

/**
 * F2: reverse-dependency evidence chip renderer. Citations may carry the
 * static caller list/count from the tool payload under a few shapes; only
 * surface the chip when one is actually present (never invent a count).
 */
export function reverseDependencyCountOf(citation: ChatCitation): number | null {
  const args = citation.args as Record<string, unknown>;
  const direct = citation as ChatCitation & {
    reverseDependencies?: unknown;
    reverseDependencyCount?: unknown;
  };
  const candidates: unknown[] = [
    direct.reverseDependencyCount,
    args.reverseDependencyCount,
    args.reverseDepsCount,
    args.dependentCount,
    args.callerCount,
    direct.reverseDependencies,
    args.reverseDependencies,
    args.reverseDeps,
    args.dependents,
    args.callers
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0) {
      return candidate;
    }
    if (Array.isArray(candidate)) return candidate.length;
  }
  return null;
}

interface ChatSessionInfo {
  id: string;
  repoId: string;
  title: string;
  createdAt: string;
}

function splitCites(content: string): Array<{ kind: 'text' | 'cite'; value: string }> {
  const segments: Array<{ kind: 'text' | 'cite'; value: string }> = [];
  const pattern = /\[cite:\s*(\d+)\]/g;
  const matches = Array.from(content.matchAll(pattern));
  let cursor = 0;
  for (const match of matches) {
    if (match.index > cursor) {
      segments.push({ kind: 'text', value: content.slice(cursor, match.index) });
    }
    segments.push({ kind: 'cite', value: match[1] });
    cursor = match.index + match[0].length;
  }
  if (cursor < content.length || segments.length === 0) {
    segments.push({ kind: 'text', value: content.slice(cursor) });
  }
  return segments;
}

/** chat-merge Q4: cite 角标 → Workbench 内部深链（Canvas 定位符号）。 */
function MessageBody(props: {
  content: string;
  citations?: ChatCitation[];
  onNavigate: (symbol: string) => void;
}) {
  const { content, citations, onNavigate } = props;
  const [activeCite, setActiveCite] = useState<number | null>(null);
  const segments = splitCites(content);
  const active = citations?.find((c) => c.n === activeCite);
  const markdownOf = (text: string) => (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        a: ({ href, children }) => (
          <a href={href} target="_blank" rel="noreferrer">
            {children}
          </a>
        )
      }}
    >
      {text}
    </ReactMarkdown>
  );
  // 深链目标：citation 参数里的 symbol（scan/diagnose 类工具返回都带）
  const symbolOf = (c: ChatCitation): string => {
    const args = c.args as { symbolOrMethod?: string; symbol?: string };
    return String(args.symbolOrMethod ?? args.symbol ?? '');
  };

  return (
    <div className="msg-body min-w-0 [&_:not(pre)>code]:rounded [&_:not(pre)>code]:bg-subtle [&_:not(pre)>code]:px-1 [&_:not(pre)>code]:py-0.5 [&_:not(pre)>code]:font-mono [&_:not(pre)>code]:text-xs [&_a]:text-accent [&_h1]:text-base [&_h1]:font-semibold [&_h2]:text-sm [&_h2]:font-semibold [&_h3]:text-sm [&_h3]:font-semibold [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-1 [&_pre]:my-1 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:border [&_pre]:border-line [&_pre]:bg-code [&_pre]:p-2 [&_strong]:text-ink [&_table]:my-1 [&_table]:text-xs [&_td]:border [&_td]:border-line [&_td]:px-1.5 [&_th]:border [&_th]:border-line [&_th]:px-1.5 [&_ul]:list-disc [&_ul]:pl-5">
      {segments.map((segment, i) => (
        <Fragment key={i}>
          {segment.kind === 'text' ? (
            markdownOf(segment.value)
          ) : (
            <button
              className={`chat-cite mx-0.5 inline-flex h-4 w-4 items-center justify-center rounded-full align-super text-micro font-semibold ${
                activeCite === Number(segment.value)
                  ? 'chat-cite-active bg-accent text-on-accent'
                  : 'bg-accent/15 text-accent hover:bg-accent/30'
              }`}
              onClick={() => setActiveCite(activeCite === Number(segment.value) ? null : Number(segment.value))}
              title="查看来源工具调用"
            >
              {segment.value}
            </button>
          )}
        </Fragment>
      ))}
      {active && (
        <div className="chat-cite-detail mt-2 rounded-md border border-line bg-subtle px-2 py-1.5 text-xs text-muted" data-testid="chat-cite-detail">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-mono">
              [{active.n}] <code>{active.tool}</code> — {active.ms}ms
            </span>
            <details className="min-w-0">
              <summary className="cursor-pointer text-accent hover:underline">查看处理参数</summary>
              <pre className="mt-1 max-w-full overflow-x-auto whitespace-pre-wrap break-all rounded border border-line bg-surface p-2 font-mono text-micro">
                {JSON.stringify(active.args, null, 2).slice(0, 140)}
              </pre>
            </details>
            {symbolOf(active) && (
              <button className="chat-cite-jump text-accent hover:underline" onClick={() => onNavigate(symbolOf(active))}>
                在拓扑中查看 →
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * 模型热切换（批次 D 的 UI 面已就绪，等 llm-profiles 配第二个 profile）。
 * v1.2.x — 数据由 App 从 ChatRuntimeContext 消费后下传（单一数据源：与 TopBar
 * 全局模型胶囊共用同一份 modelInfo，任一处切换另一处即时同步）。组件保持纯
 * props 依赖，便于无 Provider 的组件级测试。
 */
function ModelSelect({
  modelInfo,
  onSwitchModel
}: {
  modelInfo: { profiles: string[]; active: string; configured: boolean } | null;
  onSwitchModel: (name: string) => Promise<void>;
}) {
  const [error, setError] = useState<string | null>(null);
  /**
   * B7-E — 切换是异步的：必须 await，rejection 才会落到 catch。
   * 失败时保留可见文案（再次选择即重试）；select 的 value 始终来自
   * modelInfo.active，未生效的档位不会留在显示上。
   */
  const handleSwitch = async (name: string) => {
    setError(null);
    try {
      await onSwitchModel(name);
    } catch (err) {
      setError(describeError(err));
    }
  };
  return (
    <>
      <select
        data-testid="chat-model-select"
        className="w-full rounded-md border border-line bg-surface px-2 py-1 text-xs text-ink outline-none focus:border-accent disabled:opacity-50"
        value={modelInfo?.active ?? ''}
        onChange={(e) => {
          void handleSwitch(e.target.value);
        }}
        disabled={!modelInfo?.profiles.length}
      >
        {(modelInfo?.profiles ?? []).map((p) => (
          <option key={p} value={p}>
            {p}
          </option>
        ))}
      </select>
      <div className="chat-hint text-xs text-muted">{error ?? (modelInfo?.configured ? '热切换即时生效' : 'LLM 未配置')}</div>
    </>
  );
}

/**
 * v1.2 票 05（V27-15）— 超长回答折叠：长作答（流式结束后超阈值）默认只渲染
 * 前 LONG_ANSWER_CHARS 字 + 「展开全文」——~300+ DOM 节点淹没可访问性树的问题
 * （computer-use 走查 D5 实证，流式后元素 index 漂移）回到可控量级。
 * 折叠态不丢内容：展开即完整回放，内容不做任何重写；流式中不折叠（避免边流边折）。
 */
const LONG_ANSWER_CHARS = 2400;

/**
 * v1.2 收口（评审 P2）— 折叠切点安全回退：直接 slice 会切半 `[cite: N]`（渲染成
 * 字面残片）并可能在代理对中间断（UTF-16）。规则：≤limit 原样；否则回退到切点前
 * 120 字符窗口内最近的换行/空格，并丢弃尾部残缺的 `[cite:` 前缀。
 */
function foldAt(content: string, limit: number): string {
  if (content.length <= limit) return content;
  let cut = limit;
  const code = content.charCodeAt(cut);
  if (code >= 0xdc00 && code <= 0xdfff) cut -= 1;
  const windowStart = Math.max(0, cut - 120);
  const window = content.slice(windowStart, cut);
  const boundary = Math.max(window.lastIndexOf('\n'), window.lastIndexOf(' '));
  if (boundary > 0) cut = windowStart + boundary;
  return `${content.slice(0, cut).replace(/\[cite:\s*\d*$/, '')}…`;
}

function AnswerBody({
  content,
  citations,
  streaming,
  onNavigate
}: {
  content: string;
  citations?: ChatCitation[];
  streaming?: boolean;
  onNavigate: (symbol: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const isLong = !streaming && content.length > LONG_ANSWER_CHARS;
  const shown = isLong && !expanded ? foldAt(content, LONG_ANSWER_CHARS) : content;
  return (
    <>
      <MessageBody content={shown} citations={citations} onNavigate={onNavigate} />
      {isLong && (
        <button
          type="button"
          data-testid="chat-expand-answer"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="mt-1 self-start rounded-md border border-line bg-subtle px-2 py-0.5 text-xs text-muted hover:border-accent hover:text-accent"
        >
          {expanded ? '收起' : '展开全文'}
        </button>
      )}
    </>
  );
}

export function ChatView(props: {
  client: RepoQAClient;
  repoId: string;
  repoName: string | null;
  onNavigate: (symbol: string) => void;
  onBackToWorkbench: () => void;
  onSend: (
    message: string,
    handlers: {
      onDelta: (text: string) => void;
      onRegenerate?: () => void;
      onPlan?: (cards: ChatPlanCard[]) => void;
      /** ADR-0024 — 服务端进度 / 慢提示（聊天面直通，不参与 consent）。 */
      onProgress?: (event: ChatProgressEvent) => void;
      onHint?: (event: ChatHintEvent) => void;
    },
    /** 真实会话 id（chat-s*）——调用方需要它来 POST /sessions/:id/messages */
    sessionId: string,
    /** v1.2.x（R5-05）— 外部中断信号，供 composer 的「停止」使用。 */
    signal?: AbortSignal
  ) => Promise<ChatTurnResult | null>;
  /** v0.26-A ticket 02 (Q3)：方案摘要卡 CTA 跳规范演进——App 组合层注入。 */
  onOpenEvolution?: () => void;
  /** v0.27-UI ticket 02 (U3)：AskDock 预填草稿——挂载时进 composer 但不自动发送。 */
  initialDraft?: string;
  onDraftConsumed?: () => void;
  /** v1.2.x：模型热切换数据（App 从 ChatRuntimeContext 消费下传——与 TopBar
   * 全局模型胶囊同源）。未传 = 无模型信息（组件级测试态）。 */
  modelInfo?: { profiles: string[]; active: string; configured: boolean } | null;
  /** B7-E — 异步切换：调用方必须把 Promise 交回组件，失败才能被看到。 */
  onSwitchModel?: (name: string) => Promise<void>;
  /** v1.2.x（R4-19）— 隐私确认后的草稿就绪提示。 */
  draftReady?: boolean;
  onDismissDraftReady?: () => void;
  /** 最近一次链路解析的静态步骤（与拓扑/Inspector 同源），用于当前链路条。 */
  traceSteps?: TraceStep[] | null;
  /** 当前仓库索引物理 commit（Inspector 同源），用于证据 chip。 */
  repoCommit?: string | null;
  /** 运行时 LLM 模式：none 时显示离线模式说明。 */
  llmMode?: LlmRuntimeMode;
}) {
  const { client, repoId, repoName, onNavigate, onBackToWorkbench, onSend, onOpenEvolution, initialDraft, onDraftConsumed, modelInfo, onSwitchModel, draftReady, onDismissDraftReady, traceSteps, repoCommit, llmMode } = props;
  const chatClient = client.chat;
  const traceStepsRef = useRef<TraceStep[] | null | undefined>(traceSteps);
  useEffect(() => {
    traceStepsRef.current = traceSteps;
  }, [traceSteps]);
  const [sessions, setSessions] = useState<ChatSessionInfo[]>([]);
  const [activeSession, setActiveSession] = useState<ChatSessionInfo | null>(null);
  const [entries, setEntries] = useState<ChatEntry[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // B9-E — session deletion runs through the in-app ConfirmDialog (native
  // confirm is swallowed by some hosts; see ConfirmDialog.tsx).
  const [pendingDelete, setPendingDelete] = useState<ChatSessionInfo | null>(null);
  const [deleting, setDeleting] = useState(false);
  // v0.27-UI ticket 01: 375px 会话侧栏 off-canvas（模式对齐 App 全局 Sidebar 抽屉）。
  const [sideOpen, setSideOpen] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);

  /* v1.2.x（Round5 R5-05）— 「它到底在干嘛」与「我能不能叫停」。
   *
   * 修前：68s 的一轮回答里全页只有三个点，用户无法分辨「在跑」还是「坏了」，
   * 也无法中断（textarea 保持可用但 Enter 被 busy 吞掉）。实测数据把病因说清了：
   * NVIDIA nemotron-3-super 预热后首字 466–660ms（我先前报的 8s 是**冷启动**），
   * 68s 主要来自 agent 多步循环 + 冷启动，不是模型慢——所以这里要做的是
   * **如实显示耗时与首字延迟**并给出停止出口，而不是换模型。
   *
   * 首字延迟由前端自己测（发起到第一个 delta），不依赖服务端字段：这是用户
   * 真正感知到的那个数，服务端自己测的 firstTokenMs 不含网络与排队。
   */
  const abortRef = useRef<AbortController | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [firstTokenMs, setFirstTokenMs] = useState<number | null>(null);
  const [stopped, setStopped] = useState(false);
  // ADR-0024 — 服务端进度行与慢提示（只提示；动作仍由用户按停止/切档）。
  const [progressLine, setProgressLine] = useState<string | null>(null);
  const [slowHint, setSlowHint] = useState<ChatHintEvent | null>(null);
  const startedAtRef = useRef(0);
  const sawTokenRef = useRef(false);

  useEffect(() => {
    if (!busy) return;
    const timer = window.setInterval(
      () => setElapsedMs(Date.now() - startedAtRef.current),
      200
    );
    return () => window.clearInterval(timer);
  }, [busy]);

  const stop = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  // 自适应高度挂在 input 的 effect 上（review P1-1）：命令式 style 不会被
  // React 重渲染重置，放 onChange 会让「发送清空/consent 草稿恢复/程序化
  // 赋值」三条路径留下最高 128px 的空框——effect 统一覆盖全部 value 变化。
  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 128)}px`;
  }, [input]);

  // AskDock 预填（U3）：进 composer 即清 App 侧草稿，避免下次进 chat 重复注入；
  // 发送权留给用户——这里绝不自动 send()。`prev ||` 守卫（review P2-1）：
  // 用户已在打字时不被未来任何草稿入口静默覆盖。
  useEffect(() => {
    if (!initialDraft) return;
    setInput((prev) => prev || initialDraft);
    onDraftConsumed?.();
  }, [initialDraft, onDraftConsumed]);

  // B9-E — returns the refreshed list (repo-scoped) so callers can sync
  // `activeSession` from the server's post-turn title upgrade in one hop.
  const refreshSessions = useCallback(async (): Promise<ChatSessionInfo[]> => {
    try {
      const all = await chatClient.listSessions();
      const mine = all.filter((s) => s.repoId === repoId);
      setSessions(mine);
      return mine;
    } catch {
      return [];
    }
  }, [chatClient, repoId]);

  useEffect(() => {
    refreshSessions();
  }, [refreshSessions]);

  useEffect(() => {
    // jsdom has no scrollTo — guard for the component-test environment.
    listRef.current?.scrollTo?.({ top: listRef.current.scrollHeight });
  }, [entries]);

  const openSession = useCallback(
    (session: ChatSessionInfo) => {
      setActiveSession(session);
      chatClient
        .messages(session.id)
        .then((messages) =>
          setEntries(
            messages.map((m) => {
              // citations JSON 列同时承载 planCards（CM-04 持久化）
              let citations: ChatCitation[] | undefined;
              let planCards: ChatPlanCard[] | undefined;
              if (m.citations) {
                try {
                  const parsed = JSON.parse(m.citations) as {
                    citations?: ChatCitation[];
                    planCards?: ChatPlanCard[];
                  };
                  if (Array.isArray(parsed)) citations = parsed as ChatCitation[];
                  else {
                    citations = parsed.citations;
                    planCards = parsed.planCards;
                  }
                } catch {
                  citations = undefined;
                }
              }
              return {
                key: `m-${m.id}`,
                role: m.role,
                content: m.content,
                citations,
                planCards
              };
            })
          )
        )
        .catch((e) => setError(describeError(e)));
    },
    [chatClient]
  );

  // 建会话一次；repo 切换时重置视图（会话按 repoId 过滤，历史不丢）
  useEffect(() => {
    setActiveSession(null);
    setEntries([]);
    refreshSessions();
  }, [repoId, refreshSessions]);

  const startSession = useCallback(async () => {
    setError(null);
    try {
      const session = await chatClient.createSession(repoId);
      // B9-E — adopt the server's freshly listed row (createSession's title
      // may already have been upgraded server-side) instead of the POST echo.
      const list = await refreshSessions();
      setActiveSession(list.find((s) => s.id === session.id) ?? session);
      setEntries([]);
    } catch (e) {
      setError(describeError(e));
    }
  }, [chatClient, repoId, refreshSessions]);

  /** B9-E — confirm handler for the sidebar delete dialog. */
  const confirmDelete = useCallback(async () => {
    const target = pendingDelete;
    if (!target) return;
    setDeleting(true);
    setError(null);
    try {
      await chatClient.deleteSession(target.id);
      setPendingDelete(null);
      await refreshSessions();
      if (activeSession?.id === target.id) {
        setActiveSession(null);
        setEntries([]);
      }
    } catch (e) {
      // 409 chat_session_busy / 404: keep the row in the list, surface the
      // server's guidance (never treat a refusal as a successful delete).
      setPendingDelete(null);
      setError(describeError(e));
    } finally {
      setDeleting(false);
    }
  }, [pendingDelete, chatClient, refreshSessions, activeSession]);

  /**
   * design-c2 — 一轮发送的公共路径：首次发送与失败重试共用。
   * retryKey 存在时复用原 assistant 条目，不新增 user 气泡（AC3）。
   */
  const runTurn = useCallback(
    async (rawMessage: string, retryKey?: string) => {
      const message = rawMessage.trim();
      if (!message || busy) return;
      let session = activeSession;
      // 声明在 try 外：catch 里要用 controller.signal 判定「用户主动停止」
      // 与「真的失败」——这是 R5-05 的核心分支，不能被块作用域挡住。
      const controller = new AbortController();
      const userKey = `u-${Date.now()}`;
      const streamKey = retryKey ?? `a-${Date.now()}`;
      try {
        setError(null);
        setBusy(true);
        setStopped(false);
        setFirstTokenMs(null);
        setElapsedMs(0);
        setProgressLine(null);
        setSlowHint(null);
        startedAtRef.current = Date.now();
        sawTokenRef.current = false;
        abortRef.current = controller;

        if (retryKey) {
          // AC3：同一条目替换；保留 question/failed，流式中先隐藏失败块，
          // 再次失败或等待授权时还能落回原失败态。
          setInput((prev) => (prev.trim() === message ? '' : prev));
          setEntries((prev) =>
            prev.map((e) =>
              e.key === retryKey
                ? {
                    ...e,
                    content: '',
                    citations: undefined,
                    planCards: undefined,
                    traceSteps: undefined,
                    streaming: true,
                    regenerating: false
                  }
                : e
            )
          );
        } else {
          setInput('');
          setEntries((prev) => [
            ...prev,
            { key: userKey, role: 'user', content: message, question: message },
            { key: streamKey, role: 'assistant', content: '', streaming: true, question: message }
          ]);
        }

        if (!session) {
          const createdSession = await chatClient.createSession(repoId);
          session = createdSession;
          const created = await refreshSessions();
          setActiveSession(created.find((s) => s.id === createdSession.id) ?? createdSession);
        }

        const done = await onSend(message, {
          onDelta: (text) => {
            if (!sawTokenRef.current) {
              sawTokenRef.current = true;
              setSlowHint(null);
              // 答案开始流式输出后进度行即退场（它回答的是「还没出字时在干嘛」）。
              setProgressLine(null);
              setFirstTokenMs(Date.now() - startedAtRef.current);
            }
            setEntries((prev) => prev.map((e) => (e.key === streamKey ? { ...e, content: e.content + text } : e)));
          },
          onRegenerate: () =>
            setEntries((prev) => prev.map((e) => (e.key === streamKey ? { ...e, content: '', regenerating: true } : e))),
          onProgress: (event) => setProgressLine(progressLabel(event)),
          onHint: (event) => setSlowHint(event),
          onPlan: (cards: ChatPlanCard[]) =>
            setEntries((prev) => prev.map((e) => (e.key === streamKey ? { ...e, planCards: cards } : e)))
        }, session.id, controller.signal);

        if (!done) {
          // consent 待确认（chatGuardSend 未执行）——撤回本轮占位，恢复草稿。
          if (retryKey) {
            setEntries((prev) =>
              prev.map((e) => (e.key === retryKey ? { ...e, streaming: false, regenerating: false } : e))
            );
            setInput((prev) => prev || message);
          } else {
            setEntries((prev) => prev.filter((e) => e.key !== streamKey && e.key !== userKey));
            setInput(message);
          }
          return;
        }
        // 服务端净化后的最终答案回写屏幕（QA-01）；失败标记同时清除（AC3）。
        const chainSnapshot =
          done.citations && done.citations.length > 0 && traceStepsRef.current && traceStepsRef.current.length > 0
            ? traceStepsRef.current
            : undefined;
        setEntries((prev) =>
          prev.map((e) =>
            e.key === streamKey
              ? {
                  ...e,
                  content: done.answer,
                  citations: done.citations,
                  planCards: done.planCards,
                  traceSteps: chainSnapshot,
                  fallback: done.fallback,
                  streaming: false,
                  regenerating: false,
                  failed: false,
                  failureMessage: undefined
                }
              : e
          ),
        );
      } catch (e) {
        // 用户主动停止不是错误：保留已收到的部分内容、如实标注「已停止」，
        // 不弹错误条、不落失败标记（R5-05 / AC5）。判定用 controller.aborted
        // 而非错误名——不同运行时对 fetch 抛出的 AbortError 形态不一致。
        if (controller.signal.aborted) {
          setStopped(true);
          setEntries((prev) =>
            prev
              .map((entry) =>
                entry.key === streamKey
                  ? { ...entry, streaming: false, regenerating: false, failed: false, failureMessage: undefined, traceSteps: undefined }
                  : { ...entry, streaming: false, regenerating: false }
              )
              .filter((entry) => !(entry.role === 'assistant' && entry.content === '' && !entry.planCards?.length))
          );
        } else {
          const failureMessage = describeError(e);
          setError(failureMessage);
          // AC1：composer 为空时把原文放回；用户已重新输入则绝不覆盖。
          setInput((prev) => prev || message);
          // AC2：失败落到本轮 assistant 条目上，并保留原文供回填/重试。
          setEntries((prev) =>
            prev.map((entry) =>
              entry.key === streamKey
                ? {
                    ...entry,
                    streaming: false,
                    regenerating: false,
                    failed: true,
                    failureMessage,
                    traceSteps: undefined,
                    question: entry.question ?? message
                  }
                : entry
            )
          );
        }
      } finally {
        setEntries((prev) => prev.map((e) => ({ ...e, streaming: false, regenerating: false })));
        setBusy(false);
        setProgressLine(null);
        setSlowHint(null);
        abortRef.current = null;
        // B9-E — the server upgrades a 未命名会话 title when the first message
        // lands (CM-03); refresh once at the terminal state (success, failure
        // or user stop) and adopt the same session's upgraded row. This never
        // touches `entries`, so in-flight content is not clobbered.
        const turnSessionId = session?.id;
        if (turnSessionId) {
          const list = await refreshSessions();
          const fresh = list.find((s) => s.id === turnSessionId);
          if (fresh) {
            setActiveSession((current) => (current && current.id === turnSessionId ? fresh : current));
          }
        }
      }
    },
    [activeSession, busy, chatClient, onSend, refreshSessions, repoId]
  );

  const send = useCallback(
    async (raw?: string) => {
      await runTurn(raw ?? input);
    },
    [input, runTurn]
  );

  /** AC3：重试失败轮次——复用原 assistant 条目，不重复插入 user 气泡。 */
  const retryEntry = useCallback(
    (entry: ChatEntry) => {
      if (!entry.question) return;
      void runTurn(entry.question, entry.key);
    },
    [runTurn]
  );

  /** AC1：一键回填；composer 已有新输入时保持用户内容不被覆盖。 */
  const refill = useCallback((question: string) => {
    setInput((prev) => prev || question);
    taRef.current?.focus();
  }, []);

  // Issue 23 场景承接（chat-merge Q1）：排障对话由 chat 承接，composer 即入口。
  // v0.27-UI ticket 01：骨架样式补全——这些 chat-* 类名自 chat-merge 起只存在于
  // TSX、全仓 CSS 从未定义（裸 HTML 渲染的根因）。方案=Tailwind 语义 token 落地
  // （与主应用同一语言、clean/cyber 主题自动跟随），语义类名保留作测试与未来 CSS 钩子。

  return (
    <div className="chat-view flex min-h-0 flex-1 overflow-hidden" data-testid="chat-view">
      {sideOpen && (
        <div
          className="chat-side-backdrop fixed inset-0 z-30 bg-scrim/30"
          data-testid="chat-side-backdrop"
          onClick={() => setSideOpen(false)}
        />
      )}
      <aside
        className={`chat-side fixed inset-y-0 left-0 z-40 flex w-[280px] shrink-0 flex-col gap-2 border-r border-line bg-surface p-3 transition-transform ${
          sideOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="chat-side-head flex items-center justify-between gap-2">
          <span className="text-sm font-semibold text-ink">会话</span>
          <button
            type="button"
            className="rounded-md border border-line px-2 py-1 text-xs text-muted hover:border-accent hover:text-accent"
            onClick={() => setSideOpen(false)}
            aria-label="关闭会话列表"
          >
            ✕
          </button>
        </div>
        <div className="chat-sessions flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto" data-testid="chat-session-list">
          {sessions.map((s) => (
            <div key={s.id} className="chat-session-row flex items-center gap-1">
              <button
                className={`chat-session min-w-0 flex-1 truncate rounded-md px-2 py-1.5 text-left text-xs hover:bg-subtle hover:text-ink ${
                  activeSession?.id === s.id ? 'active bg-accent/10 text-accent' : 'text-muted'
                }`}
                onClick={() => openSession(s)}
                title={s.createdAt}
              >
                {s.title}
              </button>
              <button
                type="button"
                className="chat-session-delete shrink-0 rounded-md px-1.5 py-1.5 text-xs text-muted hover:bg-subtle hover:text-danger disabled:opacity-50"
                data-testid={`chat-session-delete-${s.id}`}
                aria-label={`删除会话「${s.title}」`}
                title="删除会话"
                onClick={() => setPendingDelete(s)}
                disabled={busy}
              >
                ×
              </button>
            </div>
          ))}
          {sessions.length === 0 && <div className="chat-hint text-xs text-muted">暂无本仓库会话</div>}
        </div>
        {/* CM-05 前置：模型配置是高级项——默认折叠，等第二 profile 配好后可展开 */}
        <details className="text-xs">
          <summary className="chat-hint cursor-pointer pb-1.5 text-muted">模型设置</summary>
          <ModelSelect modelInfo={modelInfo ?? null} onSwitchModel={onSwitchModel ?? (async () => {})} />
        </details>
      </aside>

      <div className="chat-main flex min-w-0 flex-1 flex-col">
        <div className="chat-head border-b border-line px-4 py-3">
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <button
                className="chat-side-toggle shrink-0 rounded-md border border-line bg-surface px-2 py-1 text-xs text-muted hover:border-accent hover:text-accent"
                data-testid="chat-side-toggle"
                onClick={() => setSideOpen((v) => !v)}
                aria-label="切换会话列表"
              >
                ☰
              </button>
              <h2 data-testid="chat-brand" className="text-lg font-semibold text-ink">
                架构问答
              </h2>
              <Badge tone="success">● 纯本地确定性</Badge>
              <span data-testid="chat-session-title" className="truncate text-xs text-muted">
                {activeSession ? activeSession.title : `新会话 · ${repoName}`}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <button
                className="chat-new h-8 shrink-0 rounded-md border border-line bg-surface px-3 text-xs text-ink hover:border-accent hover:text-accent disabled:opacity-50"
                data-testid="chat-new-session"
                onClick={() => void startSession()}
                disabled={busy}
              >
                新对话
              </button>
              <button
                className="chat-back h-8 shrink-0 rounded-md border border-line bg-surface px-3 text-xs text-muted hover:border-accent hover:text-accent"
                data-testid="chat-back"
                onClick={onBackToWorkbench}
              >
                ← 返回工作台
              </button>
            </div>
          </div>
          <p className="mt-0.5 text-xs text-muted">
            {repoName ?? '未选择仓库'} · 回答只引用静态图谱证据
          </p>
        </div>
        <div className="chat-suggestions flex flex-wrap gap-2 px-4 py-2.5">
          {STARTER_CARDS.map((card) => (
            <button
              key={card.title}
              type="button"
              data-testid="chat-starter-card"
              className="rounded-full border border-line bg-surface px-3 py-1 text-xs text-ink transition-colors hover:border-accent hover:text-accent disabled:cursor-default disabled:opacity-50"
              onClick={() => void send(card.prompt)}
              disabled={busy}
              title={card.subtitle}
            >
              {card.title}
            </button>
          ))}
        </div>
        <div
          className="chat-msgs flex min-h-0 flex-1 overflow-y-auto px-3 py-4"
          ref={listRef}
          data-testid="chat-messages"
          // v1.2 票 05（V27-15）— 消息区 aria landmark：role="log" 是追加式对话的
          // 语义容器（读屏可按「消息日志」跳转分区），aria-live="polite" 显式钉住
          // （role=log 隐含同值，显式声明让契约可断言、后续编辑不能静默丢失）；
          // aria-atomic=false = 只播报新增/变更部分，不整区重读。
          role="log"
          aria-label="对话消息"
          aria-live="polite"
          aria-atomic="false"
        >
          {/* spec 布局段：消息列与 composer/空态同一 max-w-3xl 居中语言（review P1-2） */}
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-3">
          {entries.length === 0 && (
            <div className="chat-empty flex w-full flex-col items-center gap-2 rounded-lg border border-line bg-surface/60 px-4 py-6 text-center text-sm text-muted">
              <p>直接提问即可，回答中的每个结论都来自代码事实，点上标证据角标可跳到拓扑查证。</p>
              <p className="text-xs">引擎只读，改动由你执行。</p>
            </div>
          )}
          {entries.map((entry) => {
            // F2: render the chain from this turn's own data — never from a
            // "last assistant" positional shortcut. Turns without a captured
            // chain/evidence render no strip rather than a fabricated one.
            const chainSteps =
              entry.role === 'assistant' && !entry.streaming ? entry.traceSteps ?? [] : [];
            const chainVerified =
              chainSteps.length > 0 && chainSteps.every((step) => step.status === 'VERIFIED');
            return (
            <Fragment key={entry.key}>
            <div
              className={`chat-msg ${entry.role} flex max-w-[85%] flex-col rounded-lg px-3 py-2 text-sm leading-relaxed ${
                entry.role === 'assistant'
                  ? 'self-start rounded-tl-none border border-line bg-surface text-ink'
                  : 'self-end rounded-tr-none bg-accent text-on-accent'
              }`}
            >
              {entry.role === 'assistant' ? (
                <>
                  <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                    <Badge tone="accent">静态证据</Badge>
                    {entry.citations && entry.citations.length > 0 && (
                      <Badge tone="success">✓ 已验证</Badge>
                    )}
                    {entry.fallback && <Badge tone="success">本地确定性</Badge>}
                  </div>
                  {entry.regenerating && entry.streaming && (
                    <div className="chat-regen mb-1 rounded-md bg-warning/15 px-2 py-1 text-xs text-warning" data-testid="chat-regen-banner">
                      回答格式无效，正在重新生成…
                    </div>
                  )}
                  {entry.planCards?.length ? (
                    <PlanCardView
                      cards={entry.planCards}
                      sessionId={activeSession?.id ?? 'draft'}
                      onOpenEvolution={onOpenEvolution}
                    />
                  ) : null}
                  <AnswerBody
                    content={entry.content}
                    citations={entry.citations}
                    streaming={entry.streaming}
                    onNavigate={onNavigate}
                  />
                  {!entry.streaming && !entry.failed && entry.citations && entry.citations.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {entry.citations.map((citation) => {
                        const args = citation.args as {
                          file?: unknown;
                          filePath?: unknown;
                          line?: unknown;
                          lineStart?: unknown;
                        };
                        const file =
                          typeof args.file === 'string'
                            ? args.file
                            : typeof args.filePath === 'string'
                              ? args.filePath
                              : null;
                        const line =
                          typeof args.line === 'number'
                            ? args.line
                            : typeof args.lineStart === 'number'
                              ? args.lineStart
                              : null;
                        const reverseCount = reverseDependencyCountOf(citation);
                        return (
                          <Fragment key={citation.n}>
                            <span
                              data-testid="chat-evidence-chip"
                              className="max-w-full truncate rounded-full bg-subtle px-2 py-0.5 font-mono text-micro text-muted"
                              title={citation.tool}
                            >
                              {file ? `${file}${line ? `:${line}` : ''}` : citation.tool}
                            </span>
                            {reverseCount !== null && (
                              <span
                                data-testid="chat-evidence-reverse-deps"
                                className="rounded-full bg-subtle px-2 py-0.5 font-mono text-micro text-muted"
                                title={citation.tool}
                              >
                                反向依赖 {reverseCount}
                              </span>
                            )}
                          </Fragment>
                        );
                      })}
                      {repoCommit && (
                        <span
                          data-testid="chat-evidence-commit"
                          className="rounded-full bg-subtle px-2 py-0.5 font-mono text-micro text-muted"
                        >
                          COMMIT {repoCommit.replace(/\+dirty$/, '').slice(0, 7)}
                        </span>
                      )}
                    </div>
                  )}
                  {entry.failed && !entry.streaming && (
                    <div
                      role="alert"
                      data-testid="chat-turn-error"
                      className="mt-2 flex flex-col gap-1.5 rounded-md border border-danger/40 bg-danger/10 px-2 py-1.5 text-xs text-danger"
                    >
                      <div className="font-semibold">本轮回答失败</div>
                      {entry.failureMessage && (
                        <div className="break-words">{entry.failureMessage}</div>
                      )}
                      {entry.question && (
                        <div className="flex flex-wrap items-center gap-2 text-muted">
                          <span className="min-w-0 break-words">原文：{entry.question}</span>
                          <button
                            type="button"
                            data-testid="chat-refill"
                            className="shrink-0 rounded border border-line px-2 py-0.5 text-xs text-accent hover:border-accent"
                            onClick={() => refill(entry.question!)}
                            title="把原问题放回输入框；不会覆盖已输入的新内容"
                          >
                            回填原文
                          </button>
                        </div>
                      )}
                      <button
                        type="button"
                        data-testid="chat-retry"
                        className="self-start rounded border border-danger/40 px-2 py-0.5 text-xs font-medium text-danger hover:bg-danger/10 disabled:opacity-50"
                        onClick={() => retryEntry(entry)}
                        disabled={busy}
                      >
                        重试本轮
                      </button>
                    </div>
                  )}
                </>
              ) : (
                <div className="chat-user-text whitespace-pre-wrap">{entry.content}</div>
              )}
            </div>
            {entry.role === 'assistant' && chainSteps.length > 0 && (
              <section
                data-testid="chat-current-chain"
                className="rounded-lg border border-line bg-surface px-3 py-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-micro text-muted">
                      当前链路 · 步骤 1/{chainSteps.length}
                    </p>
                    <p className="truncate text-xs font-semibold text-ink">
                      {chainSteps.map((step) => step.symbol).join(' → ')}
                    </p>
                  </div>
                  <Badge tone={chainVerified ? 'success' : 'warning'}>
                    {chainVerified
                      ? '✓ 已验证'
                      : statusLabel(chainSteps[chainSteps.length - 1].status)}
                  </Badge>
                </div>
              </section>
            )}
            </Fragment>
            );
          })}
          </div>
        </div>
        {error && <div className="chat-error mx-3 mb-2 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger" data-testid="chat-error">{error}</div>}
        {/* v1.2.x（R4-19）— 隐私确认后不自动发（不误发），但显式说清「为何没
            发出」：草稿已就绪，点发送。输入变化或发送后自动退场。 */}
        {draftReady && !busy && (
          <div
            data-testid="chat-draft-ready"
            className="mx-3 mb-2 flex items-center justify-between gap-2 rounded-md border border-accent-soft bg-accent-soft/30 px-3 py-1.5 text-xs text-accent"
          >
            <span className="min-w-0 truncate">已授权远程模型——问题已填好，点「发送」发出。</span>
            {onDismissDraftReady && (
              <button
                type="button"
                data-testid="chat-draft-ready-dismiss"
                aria-label="关闭草稿就绪提示"
                onClick={onDismissDraftReady}
                className="shrink-0 rounded px-1 text-accent hover:bg-accent/10"
              >
                ×
              </button>
            )}
          </div>
        )}
        {llmMode === 'none' && (
          <p
            data-testid="chat-offline-note"
            className="mx-3 mb-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-1.5 text-xs text-warning"
          >
            离线模式：调用链与符号索引由确定性代码分析生成，不依赖 LLM / API Key。
          </p>
        )}
        <div className="chat-composer sticky bottom-0 border-t border-line bg-canvas/95 px-3 py-2 backdrop-blur">
          <div className="mx-auto flex w-full max-w-3xl items-end gap-2">
            <textarea
              data-testid="chat-question"
              ref={taRef}
              value={input}
              rows={1}
              onChange={(e) => {
                setInput(e.target.value);
                if (e.target.value) onDismissDraftReady?.();
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void send();
                }
              }}
              placeholder={
                busy
                  ? '回答中…（可继续输入，结束后再发送）'
                  : `问点什么…（架构问答 · ${repoName ?? '未选择仓库'}）`
              }
              className="min-h-8 max-h-32 flex-1 resize-none rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink outline-none focus:border-accent"
            />
            {busy ? (
              /* R5-05：busy 时发送键换成停止键。此前整轮只有三个点、无出口——
                 68s 的回答既看不出在跑还是坏了，也叫不停。 */
              <button
                type="button"
                className="chat-stop shrink-0 rounded-lg border border-line bg-surface px-4 py-2 text-sm font-medium text-ink hover:border-danger/50 hover:text-danger"
                data-testid="chat-stop"
                onClick={stop}
                title="停止本轮回答"
              >
                停止
              </button>
            ) : (
              <button
                className="chat-send shrink-0 rounded-lg bg-accent px-4 py-2 text-sm font-medium text-on-accent hover:bg-accent/90 disabled:opacity-50"
                data-testid="chat-send"
                onClick={() => void send()}
                disabled={!input.trim()}
              >
                提问 →
              </button>
            )}
          </div>
          {/* 如实显示这轮花了多久、首字用了多久。首字之前是最难熬的窗口，
              没有这块用户只能盯着三个点猜（R5-05）。 */}
          {(busy || firstTokenMs !== null || stopped) && (
            <div
              data-testid="chat-timing"
              className="mx-auto mt-1 flex w-full max-w-3xl items-center gap-2 text-micro text-muted"
            >
              {busy && <span>已用 {(elapsedMs / 1000).toFixed(1)}s</span>}
              {busy && progressLine && (
                <span data-testid="chat-progress" role="status" aria-live="polite">
                  {progressLine}
                </span>
              )}
              {busy && slowHint && (
                <span data-testid="chat-hint" role="status" className="text-warning">
                  {hintLabel(slowHint)}
                </span>
              )}
              {firstTokenMs !== null && <span>首字 {(firstTokenMs / 1000).toFixed(1)}s</span>}
              {stopped && <span className="text-warning">已停止——以上是中断前收到的部分内容</span>}
            </div>
          )}
        </div>
      </div>
      {/* B9-E — per-session delete confirmation (in-app dialog, never window.confirm). */}
      <ConfirmDialog
        open={pendingDelete !== null}
        title={`删除会话「${pendingDelete?.title ?? ''}」？`}
        body="会话与其中的全部消息将被永久删除，无法恢复。"
        confirmLabel="删除会话"
        busy={deleting}
        onConfirm={() => void confirmDelete()}
        onCancel={() => setPendingDelete(null)}
      />
    </div>
  );
}
