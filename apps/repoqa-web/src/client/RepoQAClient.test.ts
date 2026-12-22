import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatMergeClient, QueryStream, RepoQAClient } from './RepoQAClient';
import type { QueryEvent } from '../types';

/**
 * Minimal EventSource double so QueryStream can be driven deterministically.
 * jsdom does not implement EventSource, so the QueryStream is unit-tested
 * against this fake instead of through the whole App.
 */
class FakeEventSource {
  static instances: FakeEventSource[] = [];
  static reset() {
    FakeEventSource.instances = [];
  }
  url: string;
  readyState = 0; // EventSource.CONNECTING
  onerror: (() => void) | null = null;
  private handlers = new Map<string, Set<(e: MessageEvent) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, fn: (e: MessageEvent) => void) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(fn);
  }

  removeEventListener(type: string, fn: (e: MessageEvent) => void) {
    this.handlers.get(type)?.delete(fn);
  }

  close() {
    this.readyState = 2; // EventSource.CLOSED
  }

  /** Test helper: dispatch an SSE message to listeners of `type`. */
  dispatch(type: string, data: string) {
    this.handlers.get(type)?.forEach((fn) => fn({ data, type } as MessageEvent));
  }

  /** Test helper: simulate a dropped connection / server failure. */
  fail() {
    this.readyState = 0; // EventSource.CONNECTING — connection lost
    this.onerror?.();
  }
}

function lastHandled(stream: QueryStream): { events: QueryEvent[]; done: () => boolean } {
  const events: QueryEvent[] = [];
  let doneCount = 0;
  stream.onEvent((e) => events.push(e));
  stream.onDone(() => {
    doneCount++;
  });
  return { events, done: () => doneCount > 0 };
}

describe('QueryStream done payload (ticket 06)', () => {
  beforeEach(() => {
    FakeEventSource.reset();
    vi.stubGlobal('EventSource', FakeEventSource);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('parses the done payload into a done event before finishing', () => {
    const stream = new QueryStream('http://api', 'repo-1', 'trace /owners');
    const { events, done } = lastHandled(stream);
    stream.connect();

    FakeEventSource.instances[0].dispatch(
      'repoqa.query.done',
      JSON.stringify({ answer: 'a', suggestedAction: 'Trace POST /owners', anchors: [] })
    );

    expect(events.at(-1)).toEqual({
      type: 'done',
      payload: { answer: 'a', suggestedAction: 'Trace POST /owners', anchors: [] }
    });
    expect(done()).toBe(true);
  });

  it('tolerates a malformed done payload and still finishes', () => {
    const stream = new QueryStream('http://api', 'repo-1', 'q');
    const { events, done } = lastHandled(stream);
    stream.connect();

    FakeEventSource.instances[0].dispatch('repoqa.query.done', 'not-json');

    expect(events.at(-1)).toEqual({ type: 'done' });
    expect(done()).toBe(true);
  });

  it('forwards token/mermaid/anchors events as they arrive (reveal order)', () => {
    const stream = new QueryStream('http://api', 'repo-1', 'architecture');
    const { events } = lastHandled(stream);
    stream.connect();

    const src = FakeEventSource.instances[0];
    // Real backend frames are JSON.stringify(payload), e.g. {"token":"..."}.
    src.dispatch('repoqa.query.token', JSON.stringify({ token: 'overview ' }));
    src.dispatch('repoqa.query.mermaid', JSON.stringify({ mermaid: 'flowchart LR\n  A --> B' }));
    src.dispatch('repoqa.query.anchors', JSON.stringify({ anchors: [{ file: 'A.java', line: 1, symbol: 'A' }] }));

    expect(events[0]).toEqual({ type: 'token', text: 'overview ' });
    expect(events[1]).toEqual({ type: 'mermaid', code: 'flowchart LR\n  A --> B' });
    expect(events[2]).toEqual({ type: 'anchors', anchors: [{ file: 'A.java', line: 1, symbol: 'A' }] });
    expect(events).toHaveLength(3);
  });

  it('falls back to raw data for non-JSON token/mermaid frames', () => {
    const stream = new QueryStream('http://api', 'repo-1', 'q');
    const { events } = lastHandled(stream);
    stream.connect();

    const src = FakeEventSource.instances[0];
    src.dispatch('repoqa.query.token', 'plain text');
    src.dispatch('repoqa.query.mermaid', 'flowchart LR\n  A --> B');

    expect(events[0]).toEqual({ type: 'token', text: 'plain text' });
    expect(events[1]).toEqual({ type: 'mermaid', code: 'flowchart LR\n  A --> B' });
  });

  it('builds the query URL with question and mode', () => {
    const stream = new QueryStream('http://api', 'my repo', 'how?', 'call-chain');
    stream.connect();
    const src = FakeEventSource.instances[0];
    expect(src.url).toBe(
      'http://api/api/repos/my%20repo/query?question=how%3F&mode=call-chain'
    );
    stream.close();
  });
  it('appends startName/startFile when an explicit trace start is given', () => {
    const stream = new QueryStream('http://api', 'my repo', 'how?', 'call-chain', {
      name: 'initCreationForm',
      file: 'src/main/java/org/springframework/samples/petclinic/owner/PetController.java'
    });
    stream.connect();
    const src = FakeEventSource.instances[0];
    expect(src.url).toContain('question=how%3F');
    expect(src.url).toContain('mode=call-chain');
    expect(src.url).toContain(
      'startName=initCreationForm&startFile=src%2Fmain%2Fjava%2Forg%2Fspringframework%2Fsamples%2Fpetclinic%2Fowner%2FPetController.java'
    );
    stream.close();
  });
  it('sends the pasted stack for incident mode (Issue 23)', () => {
    const stack = 'at Demo.run(Demo.java:9)';
    const stream = new QueryStream('http://api', 'repo-1', 'NPE at Demo.run', 'incident', undefined, stack);
    stream.connect();
    const src = FakeEventSource.instances[0];
    expect(src.url).toContain('mode=incident');
    const url = new URL(src.url);
    expect(url.searchParams.get('stack')).toBe(stack);
    stream.close();
  });
  it('omits the stack param when no stack is supplied (Issue 23)', () => {
    const stream = new QueryStream('http://api', 'repo-1', 'symptom only', 'incident');
    stream.connect();
    const src = FakeEventSource.instances[0];
    expect(src.url).toContain('mode=incident');
    expect(src.url).not.toContain('stack=');
    stream.close();
  });
});

describe('QueryStream reconnect (ticket 07)', () => {
  beforeEach(() => {
    FakeEventSource.reset();
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('reopens with exponential backoff after a dropped connection and keeps streaming', () => {
    const stream = new QueryStream('http://api', 'repo-1', 'q', undefined, undefined, undefined, 100, 3);
    const events: QueryEvent[] = [];
    const errors: unknown[] = [];
    let done = false;
    stream.onEvent((e) => events.push(e));
    stream.onError((e) => errors.push(e));
    stream.onDone(() => {
      done = true;
    });
    stream.connect();

    const first = FakeEventSource.instances[0];
    first.dispatch('repoqa.query.token', JSON.stringify({ token: 'hello ' }));
    expect(events).toEqual([{ type: 'token', text: 'hello ' }]);
    expect(FakeEventSource.instances).toHaveLength(1);

    first.fail();

    expect(errors).toEqual([{ kind: 'transient', attempt: 1, maxAttempts: 3 }]);
    expect(first.readyState).toBe(2); // old source closed, browser retry suppressed
    expect(FakeEventSource.instances).toHaveLength(1); // reopen is scheduled

    vi.advanceTimersByTime(100);
    expect(FakeEventSource.instances).toHaveLength(2);
    const second = FakeEventSource.instances[1];

    second.dispatch('repoqa.query.token', JSON.stringify({ token: 'world' }));
    second.dispatch('repoqa.query.done', JSON.stringify({}));
    expect(events.slice(0, 2)).toEqual([
      { type: 'token', text: 'hello ' },
      { type: 'token', text: 'world' }
    ]);
    expect(events[2]).toEqual({ type: 'done', payload: {} });
    expect(done).toBe(true);
  });

  it('emits a permanent error after the reconnect budget is exhausted', () => {
    const stream = new QueryStream('http://api', 'repo-1', 'q', undefined, undefined, undefined, 100, 3);
    const errors: unknown[] = [];
    stream.onError((e) => errors.push(e));
    stream.connect();

    let src = FakeEventSource.instances[0];
    src.fail();
    vi.advanceTimersByTime(100);
    src = FakeEventSource.instances[1];
    src.fail();
    vi.advanceTimersByTime(200);
    src = FakeEventSource.instances[2];
    src.fail();
    vi.advanceTimersByTime(400);
    src = FakeEventSource.instances[3];
    src.fail();

    expect(errors).toEqual([
      { kind: 'transient', attempt: 1, maxAttempts: 3 },
      { kind: 'transient', attempt: 2, maxAttempts: 3 },
      { kind: 'transient', attempt: 3, maxAttempts: 3 },
      expect.objectContaining({ kind: 'permanent' })
    ]);
    // No further reopen after the permanent error.
    expect(FakeEventSource.instances).toHaveLength(4);
  });

  it('does not reopen after close() during the backoff window', () => {
    const stream = new QueryStream('http://api', 'repo-1', 'q', undefined, undefined, undefined, 100, 3);
    stream.connect();
    FakeEventSource.instances[0].fail();
    stream.close();
    vi.advanceTimersByTime(1000);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('closes the source on done so a late EOF error does not reconnect', () => {
    const stream = new QueryStream('http://api', 'repo-1', 'q', undefined, undefined, undefined, 100, 3);
    const errors: unknown[] = [];
    let done = false;
    stream.onError((e) => errors.push(e));
    stream.onDone(() => {
      done = true;
    });
    stream.connect();

    const src = FakeEventSource.instances[0];
    src.dispatch('repoqa.query.done', JSON.stringify({}));
    expect(done).toBe(true);
    expect(src.readyState).toBe(2); // stream closed it

    src.fail(); // any late error after finish is ignored
    expect(errors).toEqual([]);
    expect(FakeEventSource.instances).toHaveLength(1);
  });
});
describe('RepoQAClient dashboard/tours (issue 13)', () => {
  it('unwraps the runtime LLM classification payload', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ llm: { mode: 'remote', host: 'api.***.com' } })
    });
    const client = new RepoQAClient('http://api', fetcher as unknown as typeof fetch);
    await expect(client.getRuntime()).resolves.toEqual({
      llm: { mode: 'remote', host: 'api.***.com' }
    });
    expect(fetcher).toHaveBeenCalledWith('http://api/api/runtime', expect.objectContaining({ signal: expect.anything() }));
  });

  it('unwraps the { dashboard } payload and URL-encodes the repo id', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ dashboard: { repoId: 'r 1' } })
    });
    const client = new RepoQAClient('http://api', fetcher as unknown as typeof fetch);
    await expect(client.getDashboard('r 1')).resolves.toEqual({ repoId: 'r 1' });
    expect(fetcher).toHaveBeenCalledWith('http://api/api/repos/r%201/dashboard', expect.objectContaining({ signal: expect.anything() }));
  });

  it('unwraps the { tours } payload and passes an optional type filter', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ tours: [{ id: 'main-flow' }] })
    });
    const client = new RepoQAClient('http://api', fetcher as unknown as typeof fetch);
    await expect(client.getTours('repo-1', 'main-flow')).resolves.toEqual([{ id: 'main-flow' }]);
    expect(fetcher).toHaveBeenCalledWith('http://api/api/repos/repo-1/tours?type=main-flow', expect.objectContaining({ signal: expect.anything() }));
  });

  it('unwraps Issue 28 subgraph context and encodes query + maxTokens', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        context: {
          start: { name: 'loadOrders', file: 'web/orders.ts', line: 1 },
          nodes: [],
          tokenCount: 12,
          truncated: false,
          prunedCount: 0,
          text: '# Agent Context: loadOrders'
        }
      })
    });
    const client = new RepoQAClient('http://api', fetcher as unknown as typeof fetch);
    const context = await client.getSubgraphContext('repo-1', 'loadOrders', { maxTokens: 1200 });
    expect(context.start.name).toBe('loadOrders');
    expect(fetcher).toHaveBeenCalledWith(
      'http://api/api/repos/repo-1/subgraph-context?query=loadOrders&maxTokens=1200',
      expect.objectContaining({ signal: expect.anything() })
    );
  });

  it('returns null for a missing dashboard (404) and throws on other failures', async () => {
    const notFound = vi.fn().mockResolvedValue({ ok: false, status: 404 });
    const client404 = new RepoQAClient('http://api', notFound as unknown as typeof fetch);
    await expect(client404.getDashboard('missing')).resolves.toBeNull();

    const failed = vi.fn().mockResolvedValue({ ok: false, status: 500 });
    const client500 = new RepoQAClient('http://api', failed as unknown as typeof fetch);
    await expect(client500.getTours('repo-1')).rejects.toThrow('getTours failed: 500');
  });
});

describe('RepoQAClient pre-import preview (Round 2 B4)', () => {
  it('posts the local path and unwraps the preview payload', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        preview: {
          path: 'C:/petclinic',
          fileCount: 47,
          javaFileCount: 9,
          xmlFileCount: 2,
          skippedDirCount: 2,
          skippedDirs: ['.git', 'node_modules']
        }
      })
    });
    const client = new RepoQAClient('http://api', fetcher as unknown as typeof fetch);
    await expect(client.previewRepo('C:/petclinic')).resolves.toMatchObject({
      fileCount: 47,
      skippedDirCount: 2
    });
    expect(fetcher).toHaveBeenCalledWith(
      'http://api/api/repos/preview',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ localPath: 'C:/petclinic' })
      })
    );
  });

  it('surfaces backend errors on non-ok responses', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ error: 'local path is not a directory' })
    });
    const client = new RepoQAClient('http://api', fetcher as unknown as typeof fetch);
    await expect(client.previewRepo('C:/nope')).rejects.toThrow(
      'previewRepo failed: 400: local path is not a directory'
    );
  });
});

describe('RepoQAClient personal lifecycle', () => {
  it('deletes a repo index and reindexes an existing repo', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 204 })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ repo: { id: 'repo-1' } })
      });
    const client = new RepoQAClient('http://api', fetcher as unknown as typeof fetch);

    await expect(client.deleteRepo('r 1')).resolves.toBeUndefined();
    await expect(client.reindexRepo('r 1')).resolves.toEqual({ id: 'repo-1' });

    expect(fetcher).toHaveBeenNthCalledWith(
      1,
      'http://api/api/repos/r%201',
      expect.objectContaining({ method: 'DELETE', signal: expect.anything() })
    );
    expect(fetcher).toHaveBeenNthCalledWith(
      2,
      'http://api/api/repos/r%201/reindex',
      expect.objectContaining({ method: 'POST', signal: expect.anything() })
    );
  });

  it('surfaces backend errors for delete and reindex', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        json: async () => ({ error: 'repo is still indexing' })
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
        json: async () => ({ error: 'Repo not found' })
      });
    const client = new RepoQAClient('http://api', fetcher as unknown as typeof fetch);

    await expect(client.deleteRepo('repo-1')).rejects.toThrow(
      'deleteRepo failed: 409: repo is still indexing'
    );
    await expect(client.reindexRepo('missing')).rejects.toThrow(
      'reindexRepo failed: 404: Repo not found'
    );
  });
});

describe('RepoQAClient onboarding export (issue 14)', () => {
  it('returns the ONBOARDING.md text and URL-encodes the repo id', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      text: async () => '# demo — ONBOARDING 架构交接手册\n'
    });
    const client = new RepoQAClient('http://api', fetcher as unknown as typeof fetch);
    await expect(client.exportOnboarding('r 1')).resolves.toContain('ONBOARDING');
    expect(fetcher).toHaveBeenCalledWith('http://api/api/repos/r%201/export/onboarding', expect.objectContaining({ signal: expect.anything() }));
  });

  it('throws on non-ok responses so the UI can surface the failure', async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: false, status: 500 });
    const client = new RepoQAClient('http://api', fetcher as unknown as typeof fetch);
    await expect(client.exportOnboarding('repo-1')).rejects.toThrow(
      'exportOnboarding failed: 500'
    );
  });
});

describe('RepoQAClient pickFolder root-domain contract (ticket 08)', () => {
  it('hits GET /api/dialog/folder from the root client and returns the contract shape', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ supported: true, canceled: false, path: 'C:/projects/petclinic' })
    });
    const client = new RepoQAClient('http://api', fetcher as unknown as typeof fetch);
    await expect(client.pickFolder()).resolves.toEqual({
      supported: true,
      canceled: false,
      path: 'C:/projects/petclinic'
    });
    expect(fetcher).toHaveBeenCalledWith('http://api/api/dialog/folder', expect.objectContaining({ signal: expect.anything() }));
  });

  it('serves the non-Windows degradation shape unchanged', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ supported: false })
    });
    const client = new RepoQAClient('http://api', fetcher as unknown as typeof fetch);
    await expect(client.pickFolder()).resolves.toEqual({ supported: false });
  });

  it('exposes pickFolder on the root client only (no chat namespace residue)', () => {
    const client = new RepoQAClient('http://api', vi.fn() as unknown as typeof fetch);
    expect(typeof client.pickFolder).toBe('function');
    expect((client.chat as unknown as { pickFolder?: unknown }).pickFolder).toBeUndefined();
  });
});

describe('RepoQAClient gate runs (v0.26-B ticket 02)', () => {
  const run = {
    id: '42', commit: 'a1b2c3d', base: 'main', head: 'HEAD',
    options: { maxAffectedRoutes: 10, failOnBreak: true },
    status: 'PASS', violationsCount: 0, routesCount: 3,
    error: null, detail: null, durationMs: 12, source: 'workbench', createdAt: '2026-09-11 07:00:00'
  };

  it('runGate POSTs the policy knobs and resolves the stored echo row', async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: true, status: 201, json: async () => ({ run }) });
    const client = new RepoQAClient('http://api', fetcher as unknown as typeof fetch);

    await expect(
      client.runGate('r 1', 'main', 'HEAD', { maxAffectedRoutes: 10, failOnBreak: true, failOnAuthImpact: false })
    ).resolves.toEqual(run);

    expect(fetcher).toHaveBeenCalledWith(
      'http://api/api/repos/r%201/gate/run',
      expect.objectContaining({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ base: 'main', head: 'HEAD', maxAffectedRoutes: 10, failOnBreak: true, failOnAuthImpact: false }), signal: expect.anything() })
    );
  });

  it('runGate surfaces the ticket-14 400 contract as Error message + detail', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: false, status: 400,
      json: async () => ({ error: '无法解析 git 引用 "origin/nope"。', detail: 'fatal: ambiguous argument origin/nope' })
    });
    const client = new RepoQAClient('http://api', fetcher as unknown as typeof fetch);

    let err: (Error & { detail?: string }) | undefined;
    try {
      await client.runGate('repo-1', 'origin/nope', 'HEAD');
      throw new Error('runGate should have rejected');
    } catch (e) {
      err = e as Error & { detail?: string };
    }
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).toBe('无法解析 git 引用 "origin/nope"。');
    expect(err?.detail).toBe('fatal: ambiguous argument origin/nope');
  });

  it('listGateRuns builds newest-first paging query and reads {runs,total}', async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ runs: [run], total: 1 }) });
    const client = new RepoQAClient('http://api', fetcher as unknown as typeof fetch);

    await expect(client.listGateRuns('r 1', { limit: 20, offset: 20, commit: 'a1b2c3d' })).resolves.toEqual({ runs: [run], total: 1 });
    expect(fetcher).toHaveBeenCalledWith('http://api/api/repos/r%201/gate-runs?limit=20&offset=20&commit=a1b2c3d', expect.objectContaining({ signal: expect.anything() }));
  });

  it('listGateRuns omits absent params', async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ runs: [], total: 0 }) });
    const client = new RepoQAClient('http://api', fetcher as unknown as typeof fetch);

    await expect(client.listGateRuns('repo-1')).resolves.toEqual({ runs: [], total: 0 });
    expect(fetcher).toHaveBeenCalledWith('http://api/api/repos/repo-1/gate-runs', expect.objectContaining({ signal: expect.anything() }));
  });

  it('listGateRuns throws on a non-ok response', async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: false, status: 500 });
    const client = new RepoQAClient('http://api', fetcher as unknown as typeof fetch);
    await expect(client.listGateRuns('repo-1')).rejects.toThrow('listGateRuns failed: 500');
  });
});

describe('v0.27-B R2: endpoint→budget map (review P2-7b lock)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const hang = (() =>
    new Promise<Response>(() => {})) as unknown as typeof fetch;

  it('importRepo survives the 15s default and only fails at its 600s budget', async () => {
    vi.useFakeTimers();
    const client = new RepoQAClient('http://api', hang);
    let settled: 'pending' | 'rejected' = 'pending';
    client.importRepo({ localPath: 'C:/x', name: 'x' }).catch(() => (settled = 'rejected'));
    await vi.advanceTimersByTimeAsync(15_001); // default budget must NOT trip
    expect(settled).toBe('pending');
    await vi.advanceTimersByTimeAsync(585_000); // reaches 600s total
    expect(settled).toBe('rejected');
  });

  it('runGate uses the sync-analyze budget (300s), not the default', async () => {
    vi.useFakeTimers();
    const client = new RepoQAClient('http://api', hang);
    let settled: 'pending' | 'rejected' = 'pending';
    client.runGate('repo-1', 'main', 'HEAD').catch(() => (settled = 'rejected'));
    await vi.advanceTimersByTimeAsync(15_001);
    expect(settled).toBe('pending');
    await vi.advanceTimersByTimeAsync(285_000); // total 300s
    expect(settled).toBe('rejected');
  });

  // V27-20 (v029/06): the evolve SSE used to call the global fetch directly —
  // a wedged socket meant "connecting forever" with no budget at all. Now it
  // rides the client's injected TimedFetch, so the 15s first-byte default
  // applies and an unreachable backend surfaces as an error event.
  it('evolveStream connects through the timed fetch and surfaces the 15s budget as an error', async () => {
    vi.useFakeTimers();
    const client = new RepoQAClient('http://api', hang);
    const stream = client.evolveStream('repo-1', '给订单加导出');
    let errorSeen: unknown = null;
    stream.onError((err) => {
      errorSeen = err;
    });
    void stream.connect();
    await vi.advanceTimersByTimeAsync(15_001);
    expect(errorSeen).toBeInstanceOf(Error);
    expect((errorSeen as Error).message).toMatch(/timed out/);
  });

  it('evolveStream POSTs the intent through the injected fetcher', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      body: new ReadableStream({ start(c) { c.close(); } })
    });
    const client = new RepoQAClient('http://api', fetcher as unknown as typeof fetch);
    client.evolveStream('r 1', '下线订单模块').connect();
    await new Promise((resolve) => setTimeout(resolve, 0)); // flush connect's await chain
    expect(fetcher).toHaveBeenCalledWith(
      'http://api/api/repos/r%201/evolve',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('pickFolder uses the human-paced dialog budget (120s)', async () => {
    vi.useFakeTimers();
    const client = new RepoQAClient('http://api', hang);
    let settled: 'pending' | 'rejected' = 'pending';
    client.pickFolder().catch(() => (settled = 'rejected'));
    await vi.advanceTimersByTimeAsync(15_001);
    expect(settled).toBe('pending');
    await vi.advanceTimersByTimeAsync(105_000); // total 120s
    expect(settled).toBe('rejected');
  });

  it('ordinary GETs keep the 15s default budget', async () => {
    vi.useFakeTimers();
    const client = new RepoQAClient('http://api', hang);
    let settled: 'pending' | 'rejected' = 'pending';
    client.listRepos().catch(() => (settled = 'rejected'));
    await vi.advanceTimersByTimeAsync(15_001);
    expect(settled).toBe('rejected');
  });
});
// ---------- v1.8 ChatMergeClient 进度/提示解析（ADR-0024） ----------

describe('ChatMergeClient progress frames (ADR-0024)', () => {
  it('parses progress/hint and ignores unknown heartbeat frames', async () => {
    const encoder = new TextEncoder();
    const frames = [
      'event: open\ndata: {"sessionId":"s"}\n\n',
      'event: progress\ndata: {"phase":"model","step":1,"turnId":"s:1","elapsedMs":5}\n\n',
      'event: heartbeat\ndata: {"elapsedMs":5000}\n\n',
      'event: hint\ndata: {"code":"SLOW_FIRST_TOKEN","elapsedMs":15000,"profile":"default","profilesAvailable":2}\n\n',
      'event: delta\ndata: {"text":"答案"}\n\n',
      'event: done\ndata: {"answer":"答案","citations":[],"steps":1,"fallback":false}\n\n'
    ].join('');
    const fetcher = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(frames));
            controller.close();
          }
        }),
        { status: 200 }
      )) as unknown as typeof fetch;
    const client = new ChatMergeClient('http://x', fetcher);
    const progress: unknown[] = [];
    const hints: unknown[] = [];
    const deltas: string[] = [];
    const turn = await client.chatSend('s', 'hi', {
      onDelta: (t) => deltas.push(t),
      onProgress: (e) => progress.push(e),
      onHint: (e) => hints.push(e)
    });
    expect(progress).toEqual([{ phase: 'model', step: 1, turnId: 's:1', elapsedMs: 5 }]);
    expect(hints).toEqual([
      { code: 'SLOW_FIRST_TOKEN', elapsedMs: 15000, profile: 'default', profilesAvailable: 2 }
    ]);
    expect(deltas.join('')).toBe('答案');
    expect(turn.answer).toBe('答案');
  });
});
describe('ChatMergeClient terminal-event authority (ADR-0024)', () => {
  function streamOf(frames: string[]) {
    const encoder = new TextEncoder();
    const fetcher = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(frames.join('')));
            controller.close();
          }
        }),
        { status: 200 }
      )) as unknown as typeof fetch;
    return new ChatMergeClient('http://x', fetcher);
  }

  it('done stays authoritative when progress/heartbeat arrive after it', async () => {
    const client = streamOf([
      'event: open\ndata: {"sessionId":"s"}\n\n',
      'event: done\ndata: {"answer":"终态答案","citations":[],"steps":1,"fallback":false}\n\n',
      'event: heartbeat\ndata: {"elapsedMs":9000}\n\n',
      'event: progress\ndata: {"phase":"model","step":2,"turnId":"s:1","elapsedMs":9001}\n\n'
    ]);
    const progress: unknown[] = [];
    const turn = await client.chatSend('s', 'hi', {
      onDelta: () => {},
      onProgress: (e) => progress.push(e)
    });
    expect(turn.answer).toBe('终态答案');
    // 迟到的进度帧被解析，但绝不改写终态。
    expect(progress).toHaveLength(1);
  });

  it('ignores genuinely unknown event names without erroring', async () => {
    const client = streamOf([
      'event: open\ndata: {"sessionId":"s"}\n\n',
      'event: brand_new_event\ndata: {"x":1}\n\n',
      'event: done\ndata: {"answer":"ok","citations":[],"steps":1,"fallback":false}\n\n'
    ]);
    const turn = await client.chatSend('s', 'hi', { onDelta: () => {} });
    expect(turn.answer).toBe('ok');
  });

  it('retains citations and plan cards delivered before done', async () => {
    const client = streamOf([
      'event: citations\ndata: {"citations":[{"n":1,"tool":"codecompass_scan","args":{},"ms":4}]}\n\n',
      'event: plan\ndata: {"planCards":[{"intentType":"change","target":"OwnerService","items":[]}]}\n\n',
      'event: done\ndata: {"answer":"完成","steps":1,"fallback":false}\n\n'
    ]);
    const plans: unknown[] = [];
    const turn = await client.chatSend('s', 'hi', {
      onDelta: () => {},
      onPlan: (cards) => plans.push(cards)
    });
    expect(turn.citations).toEqual([
      { n: 1, tool: 'codecompass_scan', args: {}, ms: 4 }
    ]);
    expect(turn.planCards).toEqual([
      { intentType: 'change', target: 'OwnerService', items: [] }
    ]);
    expect(plans).toHaveLength(1);
  });
});

// ---------- B9-E: chat session deletion ----------

describe('B9-E ChatMergeClient.deleteSession', () => {
  it('resolves without throwing on a 2xx response', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const client = new ChatMergeClient('http://x', fetcher as unknown as typeof fetch);
    await expect(client.deleteSession('s1')).resolves.toBeUndefined();
    expect(fetcher).toHaveBeenCalledWith('http://x/api/chat/sessions/s1', { method: 'DELETE' });
  });

  it('throws ApiError carrying the server code on non-2xx', async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ error: '该会话正在回答，稍后再删', code: 'chat_session_busy' }),
          { status: 409 }
        )
    );
    const client = new ChatMergeClient('http://x', fetcher as unknown as typeof fetch);
    await expect(client.deleteSession('s1')).rejects.toMatchObject({
      name: 'ApiError',
      code: 'chat_session_busy',
      status: 409,
      message: '该会话正在回答，稍后再删'
    });
  });
});
