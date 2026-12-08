import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  ReActAgent,
  stripTextToolCalls,
  toToolSpecs,
  type AgentDeps,
  type McpLike,
} from './agent';
import { LlmManager, loadDotEnv } from './llm';
import { ChatStore } from './store';
import { auditTurnRecords } from './log';
import { deriveAutoApprove } from './approve';

const noopLog = { write: vi.fn() } as unknown as import('./log').SessionLogger;

/** Ticket 08 — a SessionLogger-shaped capture so tests can assert JSONL rows. */
function captureLog() {
  const rows: Array<Record<string, unknown> & { type: string }> = [];
  return {
    rows,
    log: {
      write: (type: string, fields: Record<string, unknown> = {}) => {
        rows.push({ type, ...fields });
      },
    } as unknown as import('./log').SessionLogger,
  };
}

function makeLlm(env: Record<string, string>): LlmManager {
  const llm = new LlmManager('Z:/definitely-missing.json', env);
  llm.load();
  return llm;
}

function makeMcp(overrides: Partial<McpLike> = {}) {
  const callTool = vi.fn(async (name: string, _args?: Record<string, unknown>) => {
    if (name === 'codecompass_list_repos') {
      return { payload: { repos: [{ id: 'repo-1', localPath: 'D:/repo' }] }, raw: '{}', ms: 1 };
    }
    return { payload: { buckets: { hubs: { total: 3 } } }, raw: '{"buckets":{"hubs":{"total":3}}}', ms: 5 };
  });
  return {
    connected: true as boolean,
    currentRepo: 'repo-1',
    toolsDetail: [
      {
        name: 'codecompass_scan',
        description: 'scan',
        inputSchema: { type: 'object', properties: { repoId: { type: 'string' } } },
      },
    ],
    callTool,
    ...overrides,
  } as McpLike & { callTool: typeof callTool };
}

function sseResponse(payloads: Array<Record<string, unknown>>): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const payload of payloads) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
        }
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    }),
    { status: 200 },
  );
}

const llmEnv = {
  COPILOT_LLM_BASE: 'https://api.x.com/v1',
  COPILOT_LLM_MODEL: 'm1',
  COPILOT_LLM_API_KEY: 'k',
};

// ---------- config / approve ----------

describe('deriveAutoApprove', () => {
  it('follows the live tools/list result, sorted', () => {
    expect(
      deriveAutoApprove([
        { name: 'codecompass_scan' },
        { name: 'codecompass_list_repos' },
        { name: 'codecompass_diagnose' },
      ]),
    ).toEqual(['codecompass_diagnose', 'codecompass_list_repos', 'codecompass_scan']);

    // v1.1 ticket 09 — no in-repo production caller by design (the consumer is
    // the separate agent-line repo), so the retention marker is asserted here:
    // a future dead-code sweep must not delete this function as unreferenced.
    const source = readFileSync(join(process.cwd(), 'src', 'chat', 'approve.ts'), 'utf8');
    expect(source).toContain('test-only by design: reserved for the agent-line MCP client');
  });
});

// ---------- llm ----------

describe('LlmManager (chat keys)', () => {
  it('resolves COPILOT_LLM_* env fallback and url-over-base rule', () => {
    const llm = new LlmManager('Z:/definitely-missing.json', {
      COPILOT_LLM_URL: 'https://gw.example.com/chat',
      COPILOT_LLM_BASE: 'https://api.x.com/v1',
      COPILOT_LLM_MODEL: 'm1',
      COPILOT_LLM_API_KEY: 'k',
    });
    llm.load();
    expect(llm.resolveActive()?.endpoint).toBe('https://gw.example.com/chat');
    expect(llm.configured()).toBe(true);
  });

  it('is unconfigured without an API key and rejects unknown profiles', () => {
    const llm = new LlmManager('Z:/definitely-missing.json', { COPILOT_LLM_BASE: 'https://x', COPILOT_LLM_MODEL: 'm' });
    llm.load();
    expect(llm.configured()).toBe(false);
    expect(() => llm.switchTo('nope')).toThrow(/unknown profile/);
  });

  // V27-21: maskSecrets (3-pattern trio ruler) deleted — the 14-pattern
  // maskSensitiveText is the single outbound authority; its coverage lives in
  // engine/repoqa-masking.test.ts, and the outbound call-site wiring is pinned
  // by chat.agent / repoqa-llm native-loop tests added in ticket v029/01.

  it('loadDotEnv returns 0 for a missing file', () => {
    const env: Record<string, string | undefined> = { EXISTING: 'keep' };
    expect(loadDotEnv('Z:/definitely-missing.env', env)).toBe(0);
    expect(env.EXISTING).toBe('keep');
  });
});

describe('chat SSE streaming', () => {
  it('aggregates content deltas and tool-call fragments', async () => {
    const llm = new LlmManager('Z:/definitely-missing.json', {
      COPILOT_LLM_BASE: 'https://api.x.com/v1',
      COPILOT_LLM_MODEL: 'm1',
      COPILOT_LLM_API_KEY: 'k',
    });
    llm.load();
    const deltas: string[] = [];
    const fetchImpl = (async () =>
      sseResponse([
        { choices: [{ delta: { content: 'Hello ' } }] },
        { choices: [{ delta: { content: 'world' } }] },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: 'call_1', function: { name: 'codecompass_scan', arguments: '{"repo' } },
                ],
              },
            },
          ],
        },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'Id":"r1"}' } }] } }] },
      ])) as unknown as typeof fetch;
    const result = await llm.chat([{ role: 'user', content: 'hi' }], { onDelta: (t) => deltas.push(t) }, fetchImpl);
    expect(result.content).toBe('Hello world');
    expect(result.toolCalls).toEqual([
      { id: 'call_1', type: 'function', function: { name: 'codecompass_scan', arguments: '{"repoId":"r1"}' } },
    ]);
    expect(deltas.join('')).toBe('Hello world');
  });

  it('surfaces provider errors as an actionable, scrubbed diagnosis', async () => {
    const llm = new LlmManager('Z:/definitely-missing.json', {
      COPILOT_LLM_BASE: 'https://api.x.com/v1',
      COPILOT_LLM_MODEL: 'm1',
      COPILOT_LLM_API_KEY: 'k',
    });
    llm.load();
    const fetchImpl = (async () => new Response('{"error":"quota"}', { status: 402 })) as unknown as typeof fetch;
    // v1.2.x：不再是裸状态码——带处置提示、当前模型与供应商原话。
    const failure = await llm
      .chat([{ role: 'user', content: 'hi' }], {}, fetchImpl)
      .then(() => null)
      .catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
    expect(failure).toContain('HTTP 402');
    expect(failure).toContain('余额不足');
    expect(failure).toContain('模型 m1');
    expect(failure).toContain('quota');
  });
});

// ---------- store ----------

describe('ChatStore (engine db tables)', () => {
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  const store = new ChatStore(db);
  store.init();

  it('creates sessions, persists messages with citations, isolates sessions', () => {
    store.createSession('s1', 'repo-1', '会话 A');
    store.createSession('s2', 'repo-2', '会话 B');
    expect(store.listSessions()).toHaveLength(2);

    store.addMessage('s1', 'user', '第一问');
    store.addMessage('s1', 'assistant', '第一答', [{ n: 1, tool: 'codecompass_scan', args: {}, ms: 5 }]);
    store.addMessage('s2', 'user', '另一会话');
    expect(store.getMessages('s1')).toHaveLength(2);
    expect(store.historyFor('s1')).toEqual([
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: '第一答' },
    ]);
    expect(store.historyFor('s2')).toEqual([{ role: 'user', content: '另一会话' }]);
    expect(JSON.parse(store.getMessages('s1')[1].citations!)).toEqual([
      { n: 1, tool: 'codecompass_scan', args: {}, ms: 5 },
    ]);
  });

  it('is idempotent on re-init (PRAGMA-style migration safety)', () => {
    expect(() => store.init()).not.toThrow();
    expect(store.listSessions()).toHaveLength(2);
  });

  it('deleteSession removes the conversation and every message it owns', () => {
    store.createSession('s3', 'repo-3', '会话 C');
    store.addMessage('s3', 'user', '待删问题');
    expect(store.deleteSession('s3')).toBe(true);
    expect(store.getSession('s3')).toBeUndefined();
    expect(store.getMessages('s3')).toEqual([]);
    // second delete is a no-op, not an error
    expect(store.deleteSession('s3')).toBe(false);
  });

  it('addMessage after an explicit session delete cannot resurrect orphan rows', () => {
    store.createSession('s4', 'repo-4', '会话 D');
    store.deleteSession('s4');
    store.addMessage('s4', 'assistant', '迟到的完整回答');
    expect(store.getMessages('s4')).toEqual([]);
    expect(store.listSessions().some((s) => s.id === 's4')).toBe(false);
  });
});

// ---------- agent ----------

describe('ReActAgent fallback (no LLM configured)', () => {
  it('routes scan-like intents to codecompass_scan with the session repoId', async () => {
    const mcp = makeMcp();
    const agent = new ReActAgent({ mcp, llm: makeLlm({}), log: noopLog, onDelta: () => {} });
    const turn = await agent.run('这个仓库哪里最值得改？');
    expect(turn.fallback).toBe(true);
    expect(turn.citations).toEqual([
      { n: 1, tool: 'codecompass_scan', args: { repoId: 'repo-1' }, ms: expect.any(Number), turnId: expect.any(String) },
    ]);
    expect(turn.citations[0].tool).toBe('codecompass_scan');
  });
});

describe('ReActAgent tool loop (LLM configured)', () => {
  function twoStepDeps(finalContent = 'hubs 榜首最值得看 [cite: 1]') {
    const bodies: Array<Record<string, unknown>> = [];
    let calls = 0;
    const fetchImpl = (async (_url: unknown, init?: { body?: string }) => {
      if (init?.body) bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      calls += 1;
      return calls === 1
        ? sseResponse([
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, id: 'call_1', function: { name: 'codecompass_scan', arguments: '{"repoId":"repo-1"}' } },
                    ],
                  },
                },
              ],
            },
          ])
        : sseResponse([{ choices: [{ delta: { content: finalContent } }] }]);
    }) as unknown as typeof fetch;
    return { deps: { mcp: makeMcp(), llm: makeLlm(llmEnv), log: noopLog, onDelta: () => {}, fetchImpl } as AgentDeps, bodies };
  }

  it('injects the system prompt with session repo identity (QA-03 根治)', async () => {
    const { deps, bodies } = twoStepDeps();
    const agent = new ReActAgent(deps);
    agent.setSessionRepo('repo-1');
    await agent.run('哪里值得改？');
    const firstBody = bodies[0];
    const sys = (firstBody.messages as Array<{ role: string; content: string }>)[0];
    expect(sys.role).toBe('system');
    expect(sys.content).toContain('[cite: N]');
    expect(sys.content).toContain('repo-1');
  });

  it('delivers ALL bucket summaries to the model instead of amputating at 4K (QA-02)', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const mcp = makeMcp();
    const items = (n: number, prefix: string, withDetail = false) =>
      Array.from({ length: n }, (_, i) => ({
        symbol: `${prefix}${i}`,
        kind: 'method',
        filePath: `a/${prefix}${i}.java`,
        line: i + 1,
        ...(withDetail ? { detail: `PageRank 0.0${i}; in ${n - i} / out 0` } : {}),
      }));
    (mcp as unknown as { callTool: unknown }).callTool = vi.fn(async (_name: string, _args?: Record<string, unknown>) => ({
      payload: {},
      raw: JSON.stringify({
        repoName: 'petclinic',
        buckets: [
          { id: 'orphanedPublic', title: 'orphaned', total: 154, items: items(150, 'Orphan') },
          { id: 'hubs', title: 'hubs', total: 185, items: items(170, 'Hub', true), nextAction: 'run refactor_plan' },
        ],
      }),
      ms: 1,
    }));
    let calls = 0;
    const fetchImpl = (async (_url: unknown, init?: { body?: string }) => {
      if (init?.body) bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      calls += 1;
      return calls === 1
        ? sseResponse([
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, id: 'call_1', function: { name: 'codecompass_scan', arguments: '{"repoId":"repo-1"}' } },
                    ],
                  },
                },
              ],
            },
          ])
        : sseResponse([{ choices: [{ delta: { content: '五桶齐了 [cite: 1]' } }] }]);
    }) as unknown as typeof fetch;

    const agent = new ReActAgent({ mcp, llm: makeLlm(llmEnv), log: noopLog, onDelta: () => {}, fetchImpl });
    const turn = await agent.run('scan');

    const lastBody = bodies[bodies.length - 1];
    const toolMsgs = ((lastBody.messages as Array<{ role: string; content?: string }>) ?? []).filter(
      (m) => m.role === 'tool',
    );
    const content = toolMsgs[0]!.content!;
    expect(content).toContain('## orphanedPublic');
    expect(content).toContain('## hubs'); // 旧实现 4K 截断后此桶不可见（QA-02 主诉）
    expect(content).toMatch(/Hub0.*— PageRank 0\.00; in 170/); // P3-7: detail 随行
    expect(content.length).toBeLessThanOrEqual(4_000);
    expect(turn.answer).toContain('五桶齐了');
  });

  it('V27-21 (v029/01): oversized scan summary carries no plaintext secrets (raw bypass closed)', async () => {
    // Pre-fix: the scan branch parsed the RAW payload and echoed fields into
    // the summary — any credential inside detail strings bypassed every ruler.
    // Now the branch parses the masked payload; plaintext must not appear in
    // what reaches the model. Split-constructed fake tokens (copy-guard style).
    const fakeGhp = 'ghp_' + 'Kd9Fn2Xp7Lm4Qw8Zr1Ty';
    const fakeAkid = 'AKIA' + 'IOSFODNN7EXAMPLE';
    const bodies: Array<Record<string, unknown>> = [];
    const mcp = makeMcp();
    const items = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        symbol: `Hub${i}`,
        kind: 'method',
        filePath: `a/Hub${i}.java`,
        line: i + 1,
        detail:
          i === 0
            ? `PageRank 0.9; leaked ${fakeGhp} and key ${fakeAkid} in config`
            : `PageRank 0.0${i % 9}`
      }));
    (mcp as unknown as { callTool: unknown }).callTool = vi.fn(async () => ({
      payload: {},
      raw: JSON.stringify({
        repoName: 'petclinic',
        buckets: [{ id: 'hubs', title: 'hubs', total: 170, items: items(170) }]
      }),
      ms: 1
    }));
    let calls = 0;
    const fetchImpl = (async (_url: unknown, init?: { body?: string }) => {
      if (init?.body) bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      calls += 1;
      return calls === 1
        ? sseResponse([
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, id: 'call_1', function: { name: 'codecompass_scan', arguments: '{"repoId":"repo-1"}' } }
                    ]
                  }
                }
              ]
            },
          ])
        : sseResponse([{ choices: [{ delta: { content: '桶收齐 [cite: 1]' } }] }]);
    }) as unknown as typeof fetch;

    const agent = new ReActAgent({ mcp, llm: makeLlm(llmEnv), log: noopLog, onDelta: () => {}, fetchImpl });
    await agent.run('scan');

    const lastBody = bodies[bodies.length - 1];
    const toolMsgs = ((lastBody.messages as Array<{ role: string; content?: string }>) ?? []).filter(
      (m) => m.role === 'tool'
    );
    const content = toolMsgs[0]!.content!;
    expect(content).toContain('## hubs'); // 结构压缩仍在位
    expect(content).toContain('[REDACTED');
    expect(content).not.toContain(fakeGhp);
    expect(content).not.toContain(fakeAkid);
  });

  it('forces a synthesis round when the step cap exhausts on tool rounds (M3-01)', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const toolCallChunk = {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: 'call_n', function: { name: 'codecompass_scan', arguments: '{"repoId":"repo-1"}' } },
            ],
          },
        },
      ],
    };
    let calls = 0;
    const fetchImpl = (async (_url: unknown, init?: { body?: string }) => {
      if (init?.body) bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      calls += 1;
      return calls <= 3
        ? sseResponse([toolCallChunk])
        : sseResponse([{ choices: [{ delta: { content: '综合结论 [cite: 3]' } }] }]);
    }) as unknown as typeof fetch;
    const agent = new ReActAgent({ mcp: makeMcp(), llm: makeLlm(llmEnv), log: noopLog, onDelta: () => {}, fetchImpl });

    const turn = await agent.run('哪里值得改？');
    expect(turn.steps).toBe(4);
    expect(turn.citations).toHaveLength(3);
    // v1.2.x（Round5 红线 ③）— 角标归一为**唯一形态** `[cite:N]`：模型写的
    // `[cite: 3]`（带空格）与 `【3】`/`[3]`/`[^3]` 一律收敛。客户端
    // `/\[cite:\s*(\d+)\]/` 两种都吃，收敛是为了正文里只剩一种可溯源标记。
    expect(turn.answer).toBe('综合结论 [cite:3]');
    const lastBody = bodies[bodies.length - 1];
    expect(lastBody.tools).toBeUndefined();
  });

  it('serializes overlapping turns so history does not interleave (QA-04)', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let calls = 0;
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const fetchImpl = (async (_url: unknown, init?: { body?: string }) => {
      if (init?.body) bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      calls += 1;
      if (calls === 1) await gateA;
      return sseResponse([{ choices: [{ delta: { content: `answer-${calls}` } }] }]);
    }) as unknown as typeof fetch;
    const agent = new ReActAgent({ mcp: makeMcp(), llm: makeLlm(llmEnv), log: noopLog, onDelta: () => {}, fetchImpl });

    const pA = agent.runSerialized('问题A');
    const pB = agent.runSerialized('问题B');
    await new Promise((r) => setTimeout(r, 30));
    expect(bodies.some((b) => JSON.stringify(b).includes('问题B'))).toBe(false);
    releaseA();
    const [a, b] = await Promise.all([pA, pB]);
    expect(a.answer).toBe('answer-1');
    expect(b.answer).toBe('answer-2');
    expect(JSON.stringify(bodies[bodies.length - 1].messages)).toContain('问题A');
  });
});

// ---------- stream filter ----------

// ---------- CM-04 卡片化 v2：结构化下线方案直供 ----------

describe('extractPlanCard / planCards 传播', () => {
  const planEvolutionRaw = JSON.stringify({
    intentType: 'DEPRECATE',
    target: 'OwnerService',
    riskLevel: 'MEDIUM',
    checklists: [
      {
        category: 'CONTROLLER',
        action: 'DELETE',
        filePath: 'src/main/java/OwnerController.java',
        description: 'Remove the orphaned controller.'
      },
      {
        category: 'PERSISTENCE',
        action: 'MODIFY',
        filePath: 'src/main/java/OwnerRepository.java',
        description: 'Drop the unused query method.'
      }
    ]
  });

  function planLoopDeps() {
    const bodies: Array<Record<string, unknown>> = [];
    let calls = 0;
    const mcp = makeMcp();
    mcp.callTool = vi.fn(async () => ({
      payload: {},
      raw: planEvolutionRaw,
      ms: 1
    })) as unknown as typeof mcp.callTool;
    const fetchImpl = (async (_url: unknown, init?: { body?: string }) => {
      if (init?.body) bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      calls += 1;
      return calls === 1
        ? sseResponse([
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_1',
                        function: { name: 'codecompass_plan_evolution', arguments: '{"repoId":"repo-1","intentType":"DEPRECATE","target":"OwnerService"}' }
                      }
                    ]
                  }
                }
              ],
            },
          ])
        : sseResponse([{ choices: [{ delta: { content: '下线方案已生成，详见卡片。' } }] }]);
    }) as unknown as typeof fetch;
    return {
      deps: { mcp, llm: makeLlm(llmEnv), log: noopLog, onDelta: () => {}, fetchImpl } as AgentDeps,
      mcp,
      bodies
    };
  }

  it('extracts EvolutionChecklistItem[] into a structured plan card', async () => {
    const { deps, mcp, bodies } = planLoopDeps();
    const agent = new ReActAgent(deps);
    const turn = await agent.run('给 OwnerService 做 DEPRECATE 计划');

    expect(turn.planCards).toHaveLength(1);
    expect(turn.planCards![0].intentType).toBe('DEPRECATE');
    expect(turn.planCards![0].items).toHaveLength(2);
    expect(turn.planCards![0].items[0].category).toBe('CONTROLLER');
    // 模型上下文里拿到的是同一份结构化清单（模型散文解读，卡片用真数据）
    const lastBody = bodies[bodies.length - 1];
    const toolMsgs = ((lastBody.messages as Array<{ role: string; content?: string }>) ?? []).filter(
      (m) => m.role === 'tool'
    );
    expect(toolMsgs[0]!.content).toContain('"intentType":"DEPRECATE"');
    expect(mcp.callTool).toHaveBeenCalledWith('codecompass_plan_evolution', expect.objectContaining({ repoId: 'repo-1' }));
  });
});

describe('toToolSpecs', () => {
  it('maps MCP tools/list output to OpenAI function specs with dynamic schemas', () => {
    const specs = toToolSpecs([
      { name: 'codecompass_scan', description: 'scan a repo', inputSchema: { type: 'object', properties: {} } },
    ]);
    expect(specs).toEqual([
      {
        type: 'function',
        function: { name: 'codecompass_scan', description: 'scan a repo', parameters: { type: 'object', properties: {} } },
      },
    ]);
  });
});

// ---------- ticket 08: turn correlation ----------

describe('ReActAgent turn correlation (ticket 08)', () => {
  function twoToolDeps(sessionId?: string) {
    const secret = 'AKIA' + 'B'.repeat(16); // runtime concat (HANDOFF §2.3-2)
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) {
        return sseResponse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_1', function: { name: 'codecompass_scan', arguments: '{"repoId":"repo-1"}' } },
                  ],
                },
              },
            ],
          },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 1, id: 'call_2', function: { name: 'codecompass_scan', arguments: JSON.stringify({ repoId: 'repo-1', note: `token ${secret}` }) } },
                  ],
                },
              },
            ],
          },
        ]);
      }
      return sseResponse([{ choices: [{ delta: { content: '结论 [cite: 2]' } }] }]);
    }) as unknown as typeof fetch;
    const { log, rows } = captureLog();
    const deps: AgentDeps = {
      mcp: makeMcp(),
      llm: makeLlm(llmEnv),
      log,
      onDelta: () => {},
      fetchImpl,
      ...(sessionId ? { sessionId } : {}),
    };
    return { deps, rows, secret };
  }

  it('one question, two tools: citations + JSONL rows + turn share one turnId (验收①)', async () => {
    const { deps, rows } = twoToolDeps('sess-9');
    const agent = new ReActAgent(deps);
    const turn = await agent.run('两个工具的问题');

    expect(turn.citations).toHaveLength(2);
    expect(turn.citations.every((c) => c.turnId === 'sess-9:1')).toBe(true);
    expect(turn.turnId).toBe('sess-9:1');

    const toolRows = rows.filter((r) => r.type === 'tool_result');
    expect(toolRows).toHaveLength(2);
    expect(toolRows.every((r) => r.turnId === 'sess-9:1')).toBe(true);
    expect(toolRows[0]).toMatchObject({ tool: 'codecompass_scan', cite: 1, args: { repoId: 'repo-1' } });
    expect(typeof toolRows[0].summary).toBe('string');

    const turnRow = rows.find((r) => r.type === 'agent_turn');
    expect(turnRow).toMatchObject({ turnId: 'sess-9:1', notAudited: 0 });
    expect((turnRow!.citations as unknown[]).length).toBe(2);

    // done.payload 的工具计数与记录数一致：auditTurnRecords 判 consistent
    const audit = auditTurnRecords(rows as never, turn.turnId, turn.citations.length);
    expect(audit.consistent).toBe(true);

    // 同一 agent 的下一问推进 seq
    const second = await agent.run('再来一问');
    expect(second.turnId).toBe('sess-9:2');
  });

  it('masks citation and audit args at the source (验收②)', async () => {
    const { deps, rows, secret } = twoToolDeps();
    const agent = new ReActAgent(deps);
    const turn = await agent.run('带机密参数的问题');

    expect(JSON.stringify(turn.citations)).not.toContain(secret);
    expect(turn.citations[1].args).toMatchObject({ note: expect.stringContaining('[REDACTED AWS KEY]') });

    const toolRows = rows.filter((r) => r.type === 'tool_result');
    expect(JSON.stringify(toolRows)).not.toContain(secret);
    expect(JSON.stringify(toolRows)).toContain('[REDACTED AWS KEY]');
  });

  it('auditTurnRecords flags a broken link when a row loses its turnId (验收③)', () => {
    const broken = auditTurnRecords(
      [
        { type: 'tool_result', turnId: 's:1', cite: 1 },
        { type: 'tool_result', cite: 2 },
      ] as never,
      's:1',
      2,
    );
    expect(broken.records).toBe(1);
    expect(broken.missingTurnId).toBe(1);
    expect(broken.consistent).toBe(false);

    const healthy = auditTurnRecords(
      [
        { type: 'tool_result', turnId: 's:1', cite: 1 },
        { type: 'tool_result', turnId: 's:1', cite: 2 },
      ] as never,
      's:1',
      2,
    );
    expect(healthy.consistent).toBe(true);
  });
});

// ---------- v1.8 chat progress (ADR-0024) ----------

describe('v1.8 chat progress events (ADR-0024)', () => {
  const toolCallChunk = {
    choices: [
      {
        delta: {
          tool_calls: [
            { index: 0, id: 'call_p', function: { name: 'codecompass_scan', arguments: '{"repoId":"repo-1"}' } }
          ]
        }
      }
    ]
  };

  it('emits model -> tool(start/end) -> model progress with turnId + elapsed, and passes a timeout signal', async () => {
    const signals: Array<AbortSignal | undefined> = [];
    let calls = 0;
    const fetchImpl = (async (_url: unknown, init?: { signal?: AbortSignal }) => {
      signals.push(init?.signal);
      calls += 1;
      return calls === 1
        ? sseResponse([toolCallChunk])
        : sseResponse([{ choices: [{ delta: { content: '结论' } }] }]);
    }) as unknown as typeof fetch;
    const agent = new ReActAgent({
      mcp: makeMcp(),
      llm: makeLlm(llmEnv),
      log: noopLog,
      onDelta: () => {},
      fetchImpl,
      sessionId: 's1'
    });
    const events: Array<{ phase: string; step: number; tool?: string; toolMs?: number; turnId: string; elapsedMs: number }> = [];
    await agent.run('scan', { onProgress: (e) => events.push(e as never) });

    // 第 3 次 chat 是既有 M3-01 强制合成轮（最后一条消息是 tool 结果时补一轮），
    // 因此进度序列是 model → tool → tool → model → synthesis。
    expect(events.map((e) => e.phase).join(',')).toBe('model,tool,tool,model,synthesis');
    expect(events[0]!.step).toBe(1);
    expect(events[1]!.tool).toBe('codecompass_scan');
    expect(events[1]!.toolMs).toBeUndefined();
    expect(typeof events[2]!.toolMs).toBe('number');
    expect(events[3]!.step).toBe(2);
    for (const e of events) {
      expect(e.turnId).toBe('s1:1');
      expect(typeof e.elapsedMs).toBe('number');
    }
    expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);
  });

  it('turns a hanging provider into a TimeoutError (routes map it to chat_llm_timeout)', async () => {
    vi.stubEnv('REPOQA_CHAT_LLM_TIMEOUT_MS', '20');
    try {
      const fetchImpl = ((_url: unknown, init?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          const signal = init?.signal;
          const fail = () =>
            reject(
              Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
            );
          if (!signal) return;
          if (signal.aborted) return fail();
          signal.addEventListener('abort', fail, { once: true });
        })) as unknown as typeof fetch;
      const agent = new ReActAgent({ mcp: makeMcp(), llm: makeLlm(llmEnv), log: noopLog, onDelta: () => {}, fetchImpl });
      await expect(agent.run('慢')).rejects.toMatchObject({ name: 'TimeoutError' });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// ---------- v1.8 CLI REPL progress formatting (ADR-0024) ----------

describe('v1.8 REPL progress line (ADR-0024)', () => {
  it('formats every phase as a single Chinese line', async () => {
    const { formatProgressLine } = await import('./repl.js');
    expect(formatProgressLine({ phase: 'model', step: 2, turnId: 's:1', elapsedMs: 5 })).toBe(
      '· 模型思考中（第 2 步）'
    );
    expect(
      formatProgressLine({ phase: 'tool', step: 2, tool: 'codecompass_scan', turnId: 's:1', elapsedMs: 9 })
    ).toBe('· 正在调用 codecompass_scan');
    expect(
      formatProgressLine({
        phase: 'tool',
        step: 2,
        tool: 'codecompass_scan',
        toolMs: 42,
        turnId: 's:1',
        elapsedMs: 51
      })
    ).toBe('· 已返回 codecompass_scan（42ms）');
    expect(formatProgressLine({ phase: 'synthesis', step: 3, turnId: 's:1', elapsedMs: 60 })).toBe(
      '· 正在汇总结论'
    );
    expect(formatProgressLine({ phase: 'retry', step: 4, turnId: 's:1', elapsedMs: 70 })).toBe(
      '· 正在重试生成'
    );
  });
});

// ---------- C6: cancellation via AbortSignal ----------

async function waitForCondition(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitForCondition timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('C6 ReActAgent cancellation', () => {
  it('aborting mid-turn rejects at the next step boundary and never mutates history (AC1/AC2)', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const fetchImpl = (async (_url: unknown, init?: { body?: string }) => {
      if (init?.body) bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      calls += 1;
      if (calls === 1) await gate;
      return sseResponse([{ choices: [{ delta: { content: calls === 1 ? '迟到的半截回答' : '第二问答案' } }] }]);
    }) as unknown as typeof fetch;
    const agent = new ReActAgent({ mcp: makeMcp(), llm: makeLlm(llmEnv), log: noopLog, onDelta: () => {}, fetchImpl });

    const controller = new AbortController();
    const first = agent.runSerialized('第一问', { signal: controller.signal });
    await waitForCondition(() => calls === 1);
    controller.abort();
    // Release the in-flight (uninterruptible) provider call; the run must stop
    // at its next cancellation check instead of proceeding.
    release();

    await expect(first).rejects.toMatchObject({ name: 'ChatTurnAbortedError' });
    expect(calls).toBe(1); // no further step was started

    // History untouched: the cancelled answer must not leak into the next turn.
    const second = await agent.runSerialized('第二问');
    expect(second.answer).toBe('第二问答案');
    const lastBody = bodies[bodies.length - 1];
    expect(JSON.stringify(lastBody.messages)).not.toContain('迟到的半截回答');
    expect(JSON.stringify(lastBody.messages)).toContain('第二问');
  });

  it('abort releases the per-session queue so the next turn starts immediately (AC3)', async () => {
    let calls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) await firstGate;
      return sseResponse([{ choices: [{ delta: { content: calls === 1 ? 'first' : 'second' } }] }]);
    }) as unknown as typeof fetch;
    const agent = new ReActAgent({ mcp: makeMcp(), llm: makeLlm(llmEnv), log: noopLog, onDelta: () => {}, fetchImpl });

    const controller = new AbortController();
    const first = agent.runSerialized('one', { signal: controller.signal });
    await waitForCondition(() => calls === 1);
    const second = agent.runSerialized('two'); // queued behind the first turn
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toBe(1); // still queued while the first turn is in flight

    try {
      controller.abort();
      // The queued turn must not wait for the first provider call to return.
      const raced = await Promise.race([
        second.then((turn) => turn.answer),
        new Promise<string>((r) => setTimeout(() => r('TIMEOUT'), 500)),
      ]);
      expect(raced).toBe('second');
      expect(calls).toBe(2);
    } finally {
      releaseFirst();
      await first.catch(() => undefined);
    }
  });
});
