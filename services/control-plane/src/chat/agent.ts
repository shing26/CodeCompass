import type { ToolSummary, ToolCallOutcome } from './types.js';
import type { ChatMessage, LlmManager, ToolSpec } from './llm.js';
import { maskSensitiveText } from '../engine/repoqa-masking';
import { CHAT_LLM_TIMEOUT_MS, type ChatProgressEvent } from '../../../../packages/contracts/src/index';
import type { SessionLogger } from './log.js';

/** Proven parameters from CodeCompass repoqa-llm.ts (chat-merge: 抄答案不抄代码). */
const MAX_STEPS = 3;
const TOOL_RESULT_CHAR_CAP = 4_000;
const HISTORY_KEEP = 8;

/** ADR-0024 — 单次模型调用的硬上界（env 可覆盖；测试用极小值制造超时）。 */
function resolveLlmTimeoutMs(): number {
  const raw = Number(process.env.REPOQA_CHAT_LLM_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : CHAT_LLM_TIMEOUT_MS;
}

interface RunOptions {
  onDelta?: (text: string) => void;
  onRegenerate?: () => void;
  /** ADR-0024 — 阶段进度（routes 转 SSE progress 帧；REPL 打单行）。 */
  onProgress?: (event: ChatProgressEvent) => void;
  /** C6 — 客户端断开时的取消信号。在 LLM/工具步骤之间检查：已发出的工具调用
   * 允许跑完，但结果丢弃，不再进入后续步骤。 */
  signal?: AbortSignal;
}

/** C6 — 轮次被调用方取消（客户端断开）。与供应商失败语义不同：routes 既不
 * 落库回答，也不发 error 帧。 */
export class ChatTurnAbortedError extends Error {
  constructor() {
    super('chat turn aborted');
    this.name = 'ChatTurnAbortedError';
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ChatTurnAbortedError();
}

/** C6 — race a promise against an AbortSignal so a cancelled turn releases the
 * per-session queue immediately instead of waiting for the in-flight LLM call
 * (which cannot be interrupted without touching the provider layer). The
 * detached run still stops at its next step boundary via throwIfAborted. */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new ChatTurnAbortedError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new ChatTurnAbortedError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

const SYSTEM_PROMPT = `你是 compass-copilot：以 CodeCompass MCP（17 个确定性工具）为唯一事实源的对话式副驾。

纪律（继承自 CodeCompass ADR，见本仓库 docs/adr/0001）：
1. 事实主张必须来自工具返回，回答中用 [cite: N] 标注——N 是本轮工具调用的序号（第 1 次调用 = [cite: 1]）。
   只写这一种形式：禁止 【N】、[N]、[^N]、脚注或"（来源 1）"等变体（Round5 红线③：变体会让角标退化成正文并截断句子）。
2. 探查未知仓库时优先 codecompass_scan / codecompass_get_dashboard 自荐（scan 只报事实，判断由你给出）。
3. 静态不可见的运行时分支（如"Redis 失败降级 MySQL"）只能标 SUSPECT 并给证据，不得断言。
4. plan_evolution 返回 conventionConflict 或 alternatives 时，原样透出并引导用户带显式 target 重试。
5. 引擎输出（工具 JSON）原样尊重，不虚构字段；结果为空就说空。
6. 演进类工具（codecompass_plan_evolution / module_evolution）只在用户明确要求演进或安全下线方案时调用（"拆除/删除/清理/下线"等同义表达同样触发）。
   被问"能否删除 / 值不值得改"时：用 scan/diagnose/reverse_deps 的证据做分析判断即可，不要执行演进管线。
   孤儿桶候选（零静态调用者）可能是框架入口（main/@Bean/FeignClient/反射可达）——给 SUSPECT 判断并说明静态分析的盲区，不要断言可删。
7. 你不能真正删除或修改任何代码——引擎是只读的，你也没有写文件的通道。用户要求删除/重构时：
   给基于证据的下线方案（哪些符号、为什么、如何验证），并说明执行要由人来完成。
   调用演进工具时 targetSymbolOrModule 必须是真实存在的符号或模块名——禁止把桶名（如 orphanedPublic）
   或类别名当 target。批量"删除所有孤儿代码"这类意图：先呈现孤儿桶的 SUSPECT 分析并逐类与用户确认，
   不要对整个桶一次性执行下线。
8. 全程使用与用户相同的语言回答（中文提问就是中文回答，不要中途切换英文）。
   不要建议用 codecompass_remove_repo 解决"删除代码"问题——它只移除索引条目，与源码无关。
   演进工具的 target 禁止 "*" 或桶名这类通配值。回答里每个包含事实主张的段落都要带 [cite: N]。`;

/**
 * v1.2.x（Round5 红线 ③）— 把模型写出的各种引用标记**归一到唯一形态 `[cite:N]`**。
 *
 * 换 LLM 供应商暴露的协议脆弱性：客户端与服务端原本只认 `[cite:N]` 一种写法，
 * 而模型并不总是照做——NVIDIA 的 nemotron 写出 `【2】` / `[^2]` / 裸 `[2]`，
 * 于是角标全部退化成普通文本，把句子拦腰截断（Round5 走查 R5-06 实测：
 * 「…（例如 GET /api/chat/status）\n\n2\n\n。鉴权逻辑因而…」）。
 *
 * 为什么归一在服务端而不是放宽客户端：出口校验（剔除没有对应工具调用的悬空角标，
 * R2-03）也在这条路径上。归一后再校验，两条不变量同时成立——正文里只剩一种标记，
 * 且每一种都能溯源到真实 tool_result。客户端因此保持严格。
 *
 * 归一放在校验**之前**：先统一写法，再判悬空；否则变体写法会绕过校验直接进正文。
 */
export function normalizeCitationMarkers(text: string): string {
  return text
    // 【N】/[N]/[^N]/（cite: N）/[cite N]/[引用: N] → [cite:N]
    .replace(/【\s*(?:cite)?\s*[:：]?\s*(\d+)\s*】/gi, '[cite:$1]')
    .replace(/\[\s*\^\s*(\d+)\s*\]/g, '[cite:$1]')
    .replace(/\[\s*(?:cite|引用|ref|source)\s*[:：]?\s*(\d+)\s*\]/gi, '[cite:$1]')
    .replace(/[（(]\s*(?:cite|引用)\s*[:：]\s*(\d+)\s*[）)]/gi, '[cite:$1]')
    // 裸 [N]：只在**不像下标**时才算引用——前一个字符是标识符/右括号时它是数组或
    // 字典下标（`a[0]`、`b[12]`、`m[i]`），改写它会把代码讲成语义不通的正文。
    // markdown 链接是 [text](url)，含文字与 URL，本就不匹配。
    .replace(/(^|[^A-Za-z0-9_$)\]])\[\s*(\d{1,3})\s*\]/g, '$1[cite:$2]');
}

export interface Citation {
  n: number;
  tool: string;
  args: Record<string, unknown>;
  ms: number;
  /** Ticket 08 (v1.1) — per-turn correlation key (`sessionId:seq`) shared by
   * every citation, the JSONL tool_result/agent_turn rows and the done payload,
   * so one question's whole tool sequence is retrievable as a unit. */
  turnId: string;
}

/** CM-04 卡片化 v2：DEPRECATE 下线清单的结构化卡片（数据来自
 * plan_evolution/module_evolution 的 EvolutionChecklistItem[]，非模型散文）。 */
export interface PlanChecklistItem {
  category: string;
  action: string;
  filePath: string;
  description: string;
}

export interface PlanCard {
  intentType: 'DEPRECATE' | 'EXTEND' | string;
  target: string;
  riskLevel?: string;
  items: PlanChecklistItem[];
}

export interface AgentTurn {
  answer: string;
  citations: Citation[];
  steps: number;
  fallback: boolean;
  planCards?: PlanCard[];
  /** Ticket 08 (v1.1) — mirrors the turnId on every citation and both JSONL
   * rows; the done payload carries it so a replay can join all three. */
  turnId: string;
}

/** Structural surfaces so tests can stub without spawning processes. The
 * engine-side direct implementation satisfies this in-process (chat-merge Q3:
 * 进程内直调——McpLike 边界留在接口上，不留在线上）. */
export interface McpLike {
  connected: boolean;
  /** Engine port: the repoId bound to the chat session (was a local path in
   * the standalone copilot). */
  currentRepo: string;
  toolsDetail: readonly ToolSummary[];
  callTool(name: string, args?: Record<string, unknown>): Promise<ToolCallOutcome>;
}

export interface AgentDeps {
  mcp: McpLike;
  llm: LlmManager;
  log: SessionLogger;
  onDelta: (text: string) => void;
  /** Test seam — injects a scripted fetch; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Ticket 08 (v1.1) — the chat session id used as the turnId prefix. The
   * REPL omits it and turns fall back to the literal `session` prefix. */
  sessionId?: string;
}

export class ReActAgent {
  private history: ChatMessage[] = [];
  private sessionRepoId = '';
  private inFlight: Promise<unknown> = Promise.resolve();
  /** Ticket 08 (v1.1) — per-agent monotonic turn counter for the turnId. */
  private turnSeq = 0;

  constructor(private readonly deps: AgentDeps) {}

  reset(): void {
    this.history = [];
  }

  /** QA-03: session repo identity — lets 「这个仓库」resolve without guessing. */
  setSessionRepo(repoId: string): void {
    this.sessionRepoId = repoId;
  }

  /** M4 增量 2（多轮上下文）：hydrate persisted history before a turn. */
  seedHistory(messages: readonly ChatMessage[]): void {
    this.history = [...messages.slice(-HISTORY_KEEP)];
  }

  /** QA-04: serialize turns per agent — a second message queued to the same
   * session waits for the in-flight one instead of interleaving history.
   * C6: an aborted turn releases the queue right away (the detached run winds
   * down at its next cancellation check and never mutates history). */
  runSerialized(
    intent: string,
    opts: RunOptions = {},
  ): Promise<AgentTurn> {
    const runPromise = this.inFlight.then(() => {
      throwIfAborted(opts.signal);
      return this.run(intent, opts);
    });
    const settled = abortable(runPromise, opts.signal);
    // Queue advances when this turn settles OR the caller aborts it.
    this.inFlight = settled.catch(() => undefined);
    // The detached run may reject later; never let that surface as unhandled.
    runPromise.catch(() => undefined);
    return settled;
  }

  async run(
    intent: string,
    opts: RunOptions = {},
  ): Promise<AgentTurn> {
    throwIfAborted(opts.signal);
    // Ticket 08 (v1.1) — one correlation key per question: it rides every
    // citation, both JSONL rows and the done payload, so the whole tool
    // sequence of a turn is retrievable as a unit by `turnId`.
    const turnId = `${this.deps.sessionId ?? 'session'}:${++this.turnSeq}`;
    const turnStart = Date.now();
    const emitProgress = (
      phase: ChatProgressEvent['phase'],
      step: number,
      extra: { tool?: string; toolMs?: number } = {}
    ) => {
      opts.onProgress?.({ phase, step, ...extra, turnId, elapsedMs: Date.now() - turnStart });
    };
    const llmTimeoutMs = resolveLlmTimeoutMs();
    if (!this.deps.llm.configured()) return this.fallback(intent, turnId, opts.signal);
    const tools = this.deps.mcp.connected ? toToolSpecs(this.deps.mcp.toolsDetail) : [];
    const onDelta = opts.onDelta ?? this.deps.onDelta;
    // QA-03: the session's repo is part of the standing context so 「这个仓库」
    // and follow-ups resolve against the right codebase without re-guessing.
    const systemLine = this.sessionRepoId
      ? `${SYSTEM_PROMPT}\n当前会话连接的仓库 ID：${this.sessionRepoId}（用户说「这个仓库/当前仓库」即指它）。`
      : SYSTEM_PROMPT;
    const messages: ChatMessage[] = [
      { role: 'system', content: systemLine },
      ...this.historyWindow(),
      { role: 'user', content: intent },
    ];
    const citations: Citation[] = [];
    const planCards: PlanCard[] = [];
    let audited = 0;
    let n = 0;
    let steps = 0;
    let answer = '';

    while (steps < MAX_STEPS) {
      throwIfAborted(opts.signal);
      steps++;
      emitProgress('model', steps);
      const res = await this.deps.llm.chat(
        messages,
        {
          tools: this.deps.mcp.connected ? tools : undefined,
          onDelta,
          timeoutMs: llmTimeoutMs,
        },
        this.deps.fetchImpl,
      );
      answer = res.content;
      if (!res.toolCalls.length) break;

      messages.push({
        role: 'assistant',
        content: res.content,
        tool_calls: res.toolCalls,
      });
      for (const tc of res.toolCalls) {
        // C6: abort between steps — an already-issued call finishes, this one
        // never starts (and its result would be discarded anyway).
        throwIfAborted(opts.signal);
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
        } catch {
          args = { _raw: tc.function.arguments.slice(0, 200) };
        }
        emitProgress('tool', steps, { tool: tc.function.name });
        const t0 = Date.now();
        let content: string;
        try {
          const outcome = await this.deps.mcp.callTool(tc.function.name, args);
          content = this.summarizeIfLarge(tc.function.name, outcome.raw);
          if (!content) content = '(empty result)';
          // CM-04: 结构化下线方案直供——模型散文做解读，卡片用真数据
          const card = extractPlanCard(tc.function.name, outcome);
          if (card) planCards.push(card);
        } catch (err) {
          // v0.27-B R3 review P1-2: a tool error echoes raw engine/provider
          // text (DSNs, provider URLs with params) into the model context. The
          // forced synthesis turn (M3-01) can then echo it into `answer`,
          // bypassing routes.ts's three masked egress points — mask at the
          // source so no un-masked reason can ride the answer path to shore.
          content = maskSensitiveText(
            `tool error: ${err instanceof Error ? err.message : String(err)}`
          );
        }
        emitProgress('tool', steps, { tool: tc.function.name, toolMs: Date.now() - t0 });
        n += 1;
        // R1 egress invariant (ticket 08 验收②): citation args are masked at
        // the source — stringify→mask→parse, the established parse-safe
        // masking pattern — so the SSE, DB and JSONL copies all inherit it.
        const citation: Citation = {
          n,
          tool: tc.function.name,
          args: maskArgs(args),
          ms: Date.now() - t0,
          turnId,
        };
        citations.push(citation);
        this.deps.log.write('tool_result', {
          tool: tc.function.name,
          via: 'react',
          cite: n,
          ms: citation.ms,
          turnId,
          args: citation.args,
          // Same masked model-visible content as the tool message, trimmed for
          // a greppable audit row (full text rides the messages transcript).
          summary: content.slice(0, 800),
        });
        audited += 1;
        messages.push({ role: 'tool', tool_call_id: tc.id, content });
      }
    }

    // M3-01 fix (dogfooding finding): when the step cap exhausted on tool
    // rounds, the model never got a synthesis turn — the user saw an empty
    // answer despite successful tool results. Force one final no-tools chat.
    if (messages[messages.length - 1]?.role === 'tool') {
      throwIfAborted(opts.signal);
      emitProgress('synthesis', steps + 1);
      const synthesis = await this.deps.llm.chat(messages, { onDelta, timeoutMs: llmTimeoutMs }, this.deps.fetchImpl);
      answer = synthesis.content;
      steps += 1;
    }

    // M3-03/M3-04 fix (user dogfooding, adversarial intent): some models emit
    // tool-call attempts as TEXT (`<tool_call><function=…>`, DSML tokens)
    // instead of native calls — that block must never reach the user as an
    // answer, and an empty or stripped-out answer means the model never
    // actually concluded. Retry once with an explicit no-tools instruction.
    for (let retries = 0; retries < 1; retries++) {
      throwIfAborted(opts.signal);
      const cleaned = stripTextToolCalls(answer);
      if (cleaned === answer && answer.trim()) break;
      answer = cleaned;
      this.deps.log.write('answer_retry', { reason: cleaned ? 'text_tool_call_leak' : 'empty_answer' });
      // P3-6/QA-F-04: 重试标记走专用事件——前端收到即清空流式缓冲并显示
      // 独立提示条；废弃片段不再拼接进最终答案（REPL 端仍用文本标记）。
      onDelta('\n\n');
      if (opts.onRegenerate) opts.onRegenerate();
      messages.push({
        role: 'user',
        content: '请基于以上工具结果直接输出文字结论；不要再尝试调用任何工具，不要输出工具调用语法，也不要重复之前的内容。',
      });
      emitProgress('retry', steps + 1);
      const retry = await this.deps.llm.chat(messages, { onDelta, timeoutMs: llmTimeoutMs }, this.deps.fetchImpl);
      answer = stripTextToolCalls(retry.content);
      steps += 1;
    }

    // R2-03: 出口校验——剔除正文中没有对应 citation 的悬空角标（web/REPL 共用）。
    // citations 为空时全部剔除（正文引用必须能溯源到真实工具调用）。
    // v1.2.x（Round5 红线 ③）：先归一模型的各种引用写法，再判悬空——顺序反了
    // 变体写法就会绕过校验，带着不可溯源的角标进正文。
    const finalAnswer = normalizeCitationMarkers(answer).replace(
      /\[cite:\s*(\d+)\]/g,
      (m, n: string) => (citations.some((c) => c.n === Number(n)) ? m : '')
    );
    // C6: a cancelled turn must not enter history — the aborted run winds down
    // silently (no history mutation, no audit row) after its last step.
    throwIfAborted(opts.signal);
    this.history.push({ role: 'user', content: intent }, { role: 'assistant', content: finalAnswer });
    this.deps.log.write('agent_turn', {
      steps,
      citations,
      fallback: false,
      planCards: planCards.length,
      turnId,
      // ADR-0019 boundary made explicit (ticket 08): a citation without a
      // tool_result row would be a silent audit hole. The loop writes 1:1, so
      // this stays 0 — if that ever stops being true, the number says so.
      notAudited: citations.length - audited,
    });
    return {
      answer: finalAnswer,
      citations,
      steps,
      fallback: false,
      planCards: planCards.length ? planCards : undefined,
      turnId,
    };
  }

  /** Deterministic degradation when no LLM is configured (reference semantics:
   * fallback:true, never fabricate). Keyword-routes the obvious intents. */
  private async fallback(intent: string, turnId: string, signal?: AbortSignal): Promise<AgentTurn> {
    throwIfAborted(signal);
    const lower = intent.toLowerCase();
    if (!this.deps.mcp.connected) {
      return {
        answer: '尚未连接仓库：先在侧栏连接仓库。配置 LLM（REPOQA_LLM_*）后自由文本将由 ReAct 编排。',
        citations: [],
        steps: 0,
        fallback: true,
        turnId,
      };
    }
    if (/scan|扫|哪里|改动|债务|debt|touch/.test(lower)) {
      // engine port: currentRepo is the repoId bound to the chat session
      const repoId = this.deps.mcp.currentRepo;
      throwIfAborted(signal);
      const outcome = await this.deps.mcp.callTool('codecompass_scan', { repoId });
      return {
        answer: renderScan(outcome.payload),
        citations: [{ n: 1, tool: 'codecompass_scan', args: { repoId }, ms: outcome.ms, turnId }],
        steps: 1,
        fallback: true,
        turnId,
      };
    }
    return {
      answer:
        'LLM 未配置（引擎 .env 的 REPOQA_LLM_*，或 COPILOT_HOME/llm-profiles.json）。当前可用 /tools、/status；或配置 LLM 后重试自由文本。',
      citations: [],
      steps: 0,
      fallback: true,
      turnId,
    };
  }

  private historyWindow(): ChatMessage[] {
    return this.history.slice(-HISTORY_KEEP);
  }

  /**
   * QA-02: a blanket char cap silently amputated scan payloads — the model
   * saw only bucket #1 and honestly reported "no hubs list". Structure-aware
   * compression instead: five buckets become compact per-bucket summaries
   * (top symbols + totals + nextAction), easily within budget. Non-scan tools
   * keep the proven mask+cap path.
   *
   * V27-21: the 14-pattern strong ruler is the ONLY outbound authority here —
   * the old 3-pattern maskSecrets trio let JWT/ghp_/DSN ride success-path tool
   * results into model context. The scan branch now parses the MASKED payload
   * (masking replaces text inside JSON string values only, so structure stays
   * parseable) — previously it parsed raw and every field it echoed into the
   * summary bypassed any ruler at all.
   */
  private summarizeIfLarge(toolName: string, raw: string): string {
    const masked = maskSensitiveText(raw);
    if (toolName !== 'codecompass_scan' || masked.length <= TOOL_RESULT_CHAR_CAP) {
      return masked.slice(0, TOOL_RESULT_CHAR_CAP);
    }
    try {
      const parsed = JSON.parse(masked) as {
        repoName?: string;
        buckets?: Array<{
          id?: string;
          title?: string;
          total?: number;
          nextAction?: string;
          items?: Array<{ symbol?: string; kind?: string; filePath?: string; line?: number; detail?: string }>;
        }>;
      };
      const lines: string[] = [];
      if (parsed.repoName) lines.push(`repo: ${parsed.repoName}`);
      for (const bucket of parsed.buckets ?? []) {
        const items = bucket.items ?? [];
        lines.push(`## ${bucket.id ?? '?'} (${bucket.title ?? ''}) total=${bucket.total ?? items.length}`);
        for (const item of items.slice(0, 8)) {
          const loc = item.filePath ? ` @${item.filePath}:${item.line ?? '?'}` : '';
          // P3-7: hubs 等桶的量化指标（PageRank/出入度等）在 detail 字符串里，
          // 必须随行带入——QA-02 回归轮确认模型对缺失数值会如实说明而非编造。
          lines.push(`- ${item.symbol ?? '?'} (${item.kind ?? '?'})${loc}${item.detail ? ` — ${item.detail}` : ''}`);
        }
        if (items.length > 8) lines.push(`- …and ${items.length - 8} more`);
        if (bucket.nextAction) lines.push(`  next: ${bucket.nextAction}`);
      }
      const summary = lines.join('\n');
      return summary.length <= TOOL_RESULT_CHAR_CAP ? summary : summary.slice(0, TOOL_RESULT_CHAR_CAP);
    } catch {
      return masked.slice(0, TOOL_RESULT_CHAR_CAP);
    }
  }
}

/**
 * Ticket 08 (v1.1) — mask tool-call args at the source. `maskSensitiveText`
 * replaces text inside JSON string values only, so the stringify→mask→parse
 * round-trip stays structure-preserving (same pattern as summarizeIfLarge's
 * masked-scan branch). Non-serializable args degrade to {} rather than leak.
 */
export function maskArgs(args: Record<string, unknown>): Record<string, unknown> {
  try {
    return JSON.parse(maskSensitiveText(JSON.stringify(args))) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export function toToolSpecs(tools: readonly ToolSummary[]): ToolSpec[] {
  return tools.map((t) => ({
    type: 'function' as const,
    function: {
      name: t.name,
      description: t.description ?? '',
      parameters: (t.inputSchema as unknown) ?? { type: 'object', properties: {} },
    },
  }));
}

/** CM-04 卡片化 v2：从 plan_evolution/module_evolution 载荷提取结构化下线方案。
 * EvolutionChecklistItem（contracts/repoqa.ts）= {category, action, filePath, description}。 */
export function extractPlanCard(toolName: string, outcome: ToolCallOutcome): PlanCard | null {
  if (toolName !== 'codecompass_plan_evolution' && toolName !== 'codecompass_module_evolution') return null;
  let data: {
    intentType?: string;
    target?: string;
    riskLevel?: string;
    checklists?: Array<{ category?: string; action?: string; filePath?: string; description?: string }>;
  };
  try {
    // outcome.payload 在 JSON 可解析时已含对象；否则退回 raw 再解析一次
    data =
      typeof outcome.payload === 'object' && outcome.payload !== null && 'checklists' in (outcome.payload as object)
        ? (outcome.payload as typeof data)
        : (JSON.parse(outcome.raw) as typeof data);
  } catch {
    return null;
  }
  if (!data.checklists?.length) return null;
  const items = (data.checklists ?? [])
    .filter((i) => i.filePath && i.description)
    .map((i) => ({
      category: i.category ?? 'CONFIG',
      action: i.action ?? 'MODIFY',
      filePath: i.filePath as string,
      description: i.description as string,
    }));
  if (!items.length) return null;
  return {
    intentType: data.intentType ?? 'DEPRECATE',
    target: data.target ?? '',
    riskLevel: data.riskLevel,
    items,
  };
}

function renderScan(payload: unknown): string {
  const raw = (payload as { buckets?: unknown }).buckets;
  const buckets: Array<{ id?: string; title?: string; items?: unknown[]; total?: number; nextAction?: string }> =
    Array.isArray(raw)
      ? (raw as Array<{ id?: string; title?: string; items?: unknown[]; total?: number; nextAction?: string }>)
      : Object.entries((raw ?? {}) as Record<string, { total?: number; nextAction?: string }>).map(
          ([id, bucket]) => ({ id, ...bucket }),
        );
  if (!buckets.length) return 'scan returned no buckets (see /call codecompass_scan for raw)';
  const lines = ['scan（五桶候选，事实层）：'];
  for (const bucket of buckets) {
    const total = bucket.total ?? bucket.items?.length ?? 0;
    lines.push(`  ${bucket.id ?? '?'}: total=${total}${bucket.nextAction ? ` — ${bucket.nextAction}` : ''}`);
  }
  lines.push('判断属编排层：以上为引擎事实，未做好坏评价。');
  return lines.join('\n');
}

/** Some models emit tool-call attempts as text instead of native function
 * calls (dogfooding M3-03). That syntax is never a valid answer. */
export function stripTextToolCalls(text: string): string {
  return text
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '')
    .replace(/<function=[^>]*>[\s\S]*?<\/function>/gi, '')
    // QA-F-01: DeepSeek-style DSML tool-call tokens leak as plain text on
    // multi-step turns (steps>=3) — strip the whole invocation block too.
    .replace(/<｜｜DSML｜｜tool_calls>[\s\S]*?<｜｜DSML｜｜\/tool_calls>/g, '')
    .replace(/<｜｜DSML｜｜invoke[\s\S]*?<｜｜DSML｜｜\/invoke>/g, '')
    .replace(/<｜｜DSML｜｜[^>]*>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
