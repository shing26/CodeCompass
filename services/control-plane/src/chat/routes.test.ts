import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../db';
import { registerChatRoutes, type ChatRuntime } from './routes';
import { ChatStore } from './store';
import type { ReActAgent } from './agent.js';

let store: ChatStore;
let baseUrl = '';
const agents = new Map<string, ReActAgent>();

/**
 * v0.27-B R3 — 路由级错误契约（不拉起整服务器）：五面中的 chat 面。
 * 钉：404/400 带稳定 code；runSerialized 炸掉时 SSE error 帧带
 * chat_run_failed，且 reason 已过掩码（R1 review P2-5 的收口证据）。
 */

const DSN_SECRET = 'super-secret-pw';

describe('chat routes error contract (R3)', () => {
  let server: http.Server;

  beforeAll(async () => {
    const db = openDb(':memory:');
    store = new ChatStore(db);
    store.init();
    store.createSession('s1', 'repo-x', '测试会话');
    // 预置一个必炸的 agent：message 携带 DSN 形状机密，验证出站掩码。
    agents.set('s1', {
      setSessionRepo: () => {},
      seedHistory: () => {},
      runSerialized: async () => {
        throw new Error(`provider 502: postgres://user:${DSN_SECRET}@db.internal/prod`);
      }
    } as unknown as ReActAgent);

    const runtime: ChatRuntime = {
      store,
      llm: {
        configured: () => true,
        activeProfileName: 'default',
        profileNames: ['default'],
        switchTo: () => {}
      } as unknown as ChatRuntime['llm'],
      mcp: { connected: false, toolCount: 0 } as unknown as ChatRuntime['mcp'],
      log: { write: () => {} } as unknown as ChatRuntime['log'],
      agents,
      timings: { heartbeatMs: 25, slowFirstTokenMs: 40, verySlowFirstTokenMs: 60, toolLongMs: 20 }
    };
    const app = express();
    app.use(express.json());
    registerChatRoutes(app, runtime);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('GET messages of an unknown session → 404 with chat_session_not_found', async () => {
    const res = await fetch(`${baseUrl}/api/chat/sessions/nope/messages`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'unknown session', code: 'chat_session_not_found' });
  });

  it('POST empty message → 400 with chat_message_required', async () => {
    const res = await fetch(`${baseUrl}/api/chat/sessions/s1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '  ' })
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'message required', code: 'chat_message_required' });
  });

  it('POST with wrong content-type → 415 with unsupported_media_type', async () => {
    const res = await fetch(`${baseUrl}/api/chat/sessions/s1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'hi'
    });
    expect(res.status).toBe(415);
    expect(await res.json()).toEqual({
      error: 'content-type must be application/json',
      code: 'unsupported_media_type'
    });
  });

  it('agent failure: SSE error frame carries chat_run_failed AND masks the DSN (P2-5)', async () => {
    const res = await fetch(`${baseUrl}/api/chat/sessions/s1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '会炸的问题' })
    });
    expect(res.status).toBe(200); // SSE 已开始
    const raw = await res.text();
    // R3 review P2-4：帧级解析 data 的 {error, code} 形状（子串断言弱于形状）。
    const frame = raw
      .split('\n\n')
      .find((f) => f.startsWith('event: error'));
    expect(frame, `no error frame in: ${raw.slice(0, 200)}`).toBeTruthy();
    const dataLine = frame!.split('\n').find((l) => l.startsWith('data:'));
    const parsed = JSON.parse(dataLine!.slice(5).trim()) as { error: string; code: string };
    expect(parsed.code).toBe('chat_run_failed');
    // url-userinfo 掩码规则：口令必消失，主机/用户保留（可诊断性）。
    expect(parsed.error).not.toContain(DSN_SECRET);
    expect(parsed.error).toContain('provider 502');
    // 入库的兜底文案同样掩码（它会被回放给用户）
    const msgs = store.getMessages('s1');
    const note = msgs.find((m) => m.role === 'assistant');
    expect(note?.content).toContain('回答未完成');
    expect(note?.content).not.toContain(DSN_SECRET);
  });

  it('SSE done frame carries the turn turnId so a replay can join the JSONL rows (ticket 08)', async () => {
    store.createSession('s2', 'repo-x', '回放会话');
    agents.set('s2', {
      setSessionRepo: () => {},
      seedHistory: () => {},
      runSerialized: async () => ({
        answer: '结论',
        citations: [{ n: 1, tool: 'codecompass_scan', args: {}, ms: 1, turnId: 's2:1' }],
        steps: 1,
        fallback: false,
        turnId: 's2:1',
      }),
    } as unknown as ReActAgent);

    const res = await fetch(`${baseUrl}/api/chat/sessions/s2/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '整段取出这一问' })
    });
    expect(res.status).toBe(200);
    const raw = await res.text();
    const frame = raw.split('\n\n').find((f) => f.startsWith('event: done'));
    expect(frame, `no done frame in: ${raw.slice(0, 200)}`).toBeTruthy();
    const dataLine = frame!.split('\n').find((l) => l.startsWith('data:'));
    const parsed = JSON.parse(dataLine!.slice(5).trim()) as { turnId?: string; steps: number };
    expect(parsed.turnId).toBe('s2:1');
    expect(parsed.steps).toBe(1);
  });

  // R3 review P2-4：三出口的第三个——writeHead 之前炸（seedHistory）→ 500 JSON 分支。
  it('agent failure BEFORE streaming → 500 JSON with chat_run_failed, masked', async () => {
    store.createSession('s3', 'repo-x', '早炸会话');
    agents.set('s3', {
      setSessionRepo: () => {},
      seedHistory: () => {
        throw new Error(`history explode: ghp_${'A'.repeat(24)}token`);
      }
    } as unknown as ReActAgent);
    const res = await fetch(`${baseUrl}/api/chat/sessions/s3/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '早炸' })
    });
    expect(res.status).toBe(500);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as { error: string; code: string };
    expect(body.code).toBe('chat_run_failed');
    expect(body.error).not.toContain('ghp_');
    expect(body.error).toContain('history explode');
  });
});

// ---------- C6: client disconnect cancels the turn ----------

/** Poll until `predicate()` is true (or fail after `timeoutMs`). */
async function waitUntil(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe('C6 chat turn cancellation', () => {
  let srv: http.Server;
  let url = '';
  let c6store: ChatStore;
  const c6agents = new Map<string, ReActAgent>();

  beforeAll(async () => {
    const db = openDb(':memory:');
    c6store = new ChatStore(db);
    c6store.init();
    const runtime: ChatRuntime = {
      store: c6store,
      llm: {
        configured: () => true,
        activeProfileName: 'default',
        profileNames: ['default'],
        switchTo: () => {}
      } as unknown as ChatRuntime['llm'],
      mcp: { connected: false, toolCount: 0 } as unknown as ChatRuntime['mcp'],
      log: { write: () => {} } as unknown as ChatRuntime['log'],
      agents: c6agents,
      timings: { heartbeatMs: 50, slowFirstTokenMs: 80, verySlowFirstTokenMs: 100, toolLongMs: 40 }
    };
    const app = express();
    app.use(express.json());
    registerChatRoutes(app, runtime);
    srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  });

  it('client abort cancels the turn: signal reaches the agent and nothing is persisted (AC1/AC2)', async () => {
    c6store.createSession('abort1', 'repo-x', '中止会话');
    let runStarted = false;
    let turnSignal: AbortSignal | undefined;
    c6agents.set('abort1', {
      setSessionRepo: () => {},
      seedHistory: () => {},
      runSerialized: (_msg: string, opts?: { signal?: AbortSignal }) => {
        runStarted = true;
        turnSignal = opts?.signal;
        return new Promise((resolve, reject) => {
          // Base implementation never receives `signal`: this late answer is
          // exactly the "keeps running and persists" behaviour C6 removes.
          const timer = setTimeout(
            () =>
              resolve({
                answer: '迟到的答案',
                citations: [],
                steps: 1,
                fallback: false,
                turnId: 'abort1:1'
              }),
            80
          );
          opts?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            },
            { once: true }
          );
        });
      }
    } as unknown as ReActAgent);

    const controller = new AbortController();
    const request = fetch(`${url}/api/chat/sessions/abort1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '跑一半就停' }),
      signal: controller.signal
    });
    await waitUntil(() => runStarted);
    controller.abort();
    // SSE headers already resolved the fetch promise; aborting kills the body
    // stream. Drain it (ignoring the error) so the server sees the close.
    const response = await request.catch(() => null);
    if (response) await response.text().catch(() => '');
    // Give the base implementation time to finish its (uncancelled) late answer.
    await sleep(150);

    // AC1: the SSE close must hand an AbortSignal to the agent, aborted.
    expect(turnSignal).toBeInstanceOf(AbortSignal);
    expect(turnSignal!.aborted).toBe(true);
    // AC2: the cancelled turn never lands an assistant row; only the user's
    // message was persisted before the run started.
    const messages = c6store.getMessages('abort1');
    expect(messages.filter((m) => m.role === 'assistant')).toHaveLength(0);
    expect(messages.filter((m) => m.role === 'user')).toHaveLength(1);
  });

  it('a normally completed turn still persists the assistant message (AC4.3)', async () => {
    c6store.createSession('ok-normal', 'repo-x', '正常会话');
    c6agents.set('ok-normal', {
      setSessionRepo: () => {},
      seedHistory: () => {},
      runSerialized: async () => ({
        answer: '正常答案',
        citations: [],
        steps: 1,
        fallback: false,
        turnId: 'ok-normal:1'
      })
    } as unknown as ReActAgent);

    const res = await fetch(`${url}/api/chat/sessions/ok-normal/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '正常问题' })
    });
    expect(res.status).toBe(200);
    await res.text();

    const messages = c6store.getMessages('ok-normal');
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(messages[1].content).toBe('正常答案');
  });
});


// ---------- v1.8 chat progress / heartbeat / hints (ADR-0024) ----------

describe('v1.8 chat progress stream (ADR-0024)', () => {
  let srv: http.Server;
  let url = '';

  beforeAll(async () => {
    const runtime: ChatRuntime = {
      store,
      llm: {
        configured: () => true,
        activeProfileName: 'default',
        profileNames: ['default'],
        switchTo: () => {}
      } as unknown as ChatRuntime['llm'],
      mcp: { connected: false, toolCount: 0 } as unknown as ChatRuntime['mcp'],
      log: { write: () => {} } as unknown as ChatRuntime['log'],
      agents,
      timings: { heartbeatMs: 25, slowFirstTokenMs: 40, verySlowFirstTokenMs: 60, toolLongMs: 20 }
    };
    const app = express();
    app.use(express.json());
    registerChatRoutes(app, runtime);
    srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  });
  it('streams progress, heartbeat and slow hints with injected timings', async () => {
    store.createSession('s4', 'repo-x', '进度会话');
    agents.set('s4', {
      setSessionRepo: () => {},
      seedHistory: () => {},
      runSerialized: async (_msg: string, opts: { onProgress?: (e: unknown) => void }) => {
        const turnId = 's4:1';
        opts.onProgress?.({ phase: 'model', step: 1, turnId, elapsedMs: 0 });
        await new Promise((r) => setTimeout(r, 95));
        opts.onProgress?.({ phase: 'tool', step: 1, tool: 'codecompass_scan', turnId, elapsedMs: 95 });
        await new Promise((r) => setTimeout(r, 80));
        opts.onProgress?.({ phase: 'tool', step: 1, tool: 'codecompass_scan', toolMs: 80, turnId, elapsedMs: 175 });
        return { answer: 'ok', citations: [], steps: 1, fallback: false, turnId };
      }
    } as unknown as ReActAgent);

    const res = await fetch(`${url}/api/chat/sessions/s4/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '进度' })
    });
    expect(res.status).toBe(200);
    const raw = await res.text();
    const frames = raw
      .split('\n\n')
      .filter(Boolean)
      .map((frame) => {
        const event = frame
          .split('\n')
          .find((line) => line.startsWith('event:'))!
          .slice(6)
          .trim();
        const data = frame
          .split('\n')
          .find((line) => line.startsWith('data:'))!
          .slice(5)
          .trim();
        return { event, payload: JSON.parse(data) as Record<string, unknown> };
      });
    const names = frames.map((f) => f.event);
    expect(names.filter((n) => n === 'progress').length).toBeGreaterThanOrEqual(3);
    expect(names.filter((n) => n === 'heartbeat').length).toBeGreaterThanOrEqual(2);
    const hints = frames.filter((f) => f.event === 'hint').map((f) => f.payload.code);
    expect(hints).toContain('SLOW_FIRST_TOKEN');
    expect(hints).toContain('VERY_SLOW_FIRST_TOKEN');
    expect(hints).toContain('TOOL_LONG_RUNNING');
    const firstHint = frames.find((f) => f.event === 'hint')!;
    expect(firstHint.payload.profilesAvailable).toBe(1);
    expect(firstHint.payload.profile).toBe('default');
  });
});

// ---------- B9-E: DELETE /api/chat/sessions/:id ----------

describe('B9-E DELETE /api/chat/sessions/:id', () => {
  let srv: http.Server;
  let url = '';
  let dstore: ChatStore;
  const dagents = new Map<string, ReActAgent>();
  // Injected in-flight set: the deleted route must honour it (test seam).
  const dactiveTurns = new Set<string>();

  beforeAll(async () => {
    const db = openDb(':memory:');
    dstore = new ChatStore(db);
    dstore.init();
    const runtime: ChatRuntime = {
      store: dstore,
      llm: {
        configured: () => true,
        activeProfileName: 'default',
        profileNames: ['default'],
        switchTo: () => {}
      } as unknown as ChatRuntime['llm'],
      mcp: { connected: false, toolCount: 0 } as unknown as ChatRuntime['mcp'],
      log: { write: () => {} } as unknown as ChatRuntime['log'],
      agents: dagents,
      activeTurns: dactiveTurns
    };
    const app = express();
    app.use(express.json());
    registerChatRoutes(app, runtime);
    srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  });

  it('unknown id → 404 with chat_session_not_found', async () => {
    const res = await fetch(`${url}/api/chat/sessions/nope`, { method: 'DELETE' });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'unknown session', code: 'chat_session_not_found' });
  });

  it('deletes an idle session → 200 {ok:true}; list drops it and messages 404', async () => {
    dstore.createSession('del1', 'repo-x', '可删会话');
    dstore.addMessage('del1', 'user', '问题');
    dstore.addMessage('del1', 'assistant', '答案');
    const before = (await (await fetch(`${url}/api/chat/sessions`)).json()) as {
      sessions: Array<{ id: string }>;
    };

    const res = await fetch(`${url}/api/chat/sessions/del1`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    const list = (await (await fetch(`${url}/api/chat/sessions`)).json()) as {
      sessions: Array<{ id: string }>;
    };
    expect(list.sessions).toHaveLength(before.sessions.length - 1);
    expect(list.sessions.map((s) => s.id)).not.toContain('del1');
    expect(dstore.getMessages('del1')).toEqual([]);

    const messages = await fetch(`${url}/api/chat/sessions/del1/messages`);
    expect(messages.status).toBe(404);
    expect(await messages.json()).toEqual({ error: 'unknown session', code: 'chat_session_not_found' });
  });

  it('a session in the injected active-turn set → 409 chat_session_busy and nothing is deleted', async () => {
    dstore.createSession('busy1', 'repo-x', '在跑会话');
    dstore.addMessage('busy1', 'user', '在跑的问题');
    dactiveTurns.add('busy1');

    const res = await fetch(`${url}/api/chat/sessions/busy1`, { method: 'DELETE' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: '该会话正在回答，稍后再删',
      code: 'chat_session_busy'
    });
    // Still there, messages intact.
    expect(dstore.getSession('busy1')).toBeDefined();
    expect(dstore.getMessages('busy1').map((m) => m.content)).toEqual(['在跑的问题']);

    dactiveTurns.delete('busy1');
  });

  it('an idle session whose agent is still pooled → 200 and deleted (pool is not busy)', async () => {
    // Regression guard: the reused agent pool keeps an agent for the session
    // after its turn ends; that alone must NOT block deletion.
    dstore.createSession('pool1', 'repo-x', '池中会话');
    dstore.addMessage('pool1', 'user', '池中的问题');
    dagents.set('pool1', {} as unknown as ReActAgent);
    expect(dactiveTurns.has('pool1')).toBe(false);
    const before = (await (await fetch(`${url}/api/chat/sessions`)).json()) as {
      sessions: Array<{ id: string }>;
    };

    const res = await fetch(`${url}/api/chat/sessions/pool1`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    const list = (await (await fetch(`${url}/api/chat/sessions`)).json()) as {
      sessions: Array<{ id: string }>;
    };
    expect(list.sessions).toHaveLength(before.sessions.length - 1);
    expect(list.sessions.map((s) => s.id)).not.toContain('pool1');
    expect(dstore.getSession('pool1')).toBeUndefined();
    expect(dstore.getMessages('pool1')).toEqual([]);

    dagents.delete('pool1');
  });

  it('marks a session busy only while its turn is actually running', async () => {
    dstore.createSession('live1', 'repo-x', '真实在途');
    let release!: () => void;
    dagents.set('live1', {
      setSessionRepo: () => {},
      seedHistory: () => {},
      runSerialized: () =>
        new Promise((resolve) => {
          release = () =>
            resolve({ answer: '完成', citations: [], steps: 1, fallback: false, turnId: 'live1:1' });
        })
    } as unknown as ReActAgent);
    const controller = new AbortController();
    const post = fetch(`${url}/api/chat/sessions/live1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '跑一轮' }),
      signal: controller.signal
    });

    // The POST marks the session in-flight before the turn starts.
    await waitUntil(() => dactiveTurns.has('live1'));
    const busy = await fetch(`${url}/api/chat/sessions/live1`, { method: 'DELETE' });
    expect(busy.status).toBe(409);
    expect(dstore.getSession('live1')).toBeDefined();

    // Turn completion funnels through cleanupTurn and releases the flag.
    release();
    const streamed = await post;
    await streamed.text();
    await waitUntil(() => !dactiveTurns.has('live1'));
    const ok = await fetch(`${url}/api/chat/sessions/live1`, { method: 'DELETE' });
    expect(ok.status).toBe(200);
    expect(dstore.getSession('live1')).toBeUndefined();
    dagents.delete('live1');
  });
});
