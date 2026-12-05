import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useInspector, invalidateInspectorCache } from './useInspector';
import type { RepoQAClient } from '../client/RepoQAClient';

function makeClient(overrides: Partial<RepoQAClient> = {}): RepoQAClient {
  return {
    listRepos: vi.fn(),
    importRepo: vi.fn(),
    listSymbols: vi.fn(),
    getFileRaw: vi.fn(),
    queryRepo: vi.fn(),
    baseUrl: 'http://localhost:43110',
    ...overrides
  } as unknown as RepoQAClient;
}

describe('useInspector (ticket 05)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('starts empty with no navigation available', () => {
    const client = makeClient();
    const { result } = renderHook(() => useInspector(client, 'repo-1'));
    expect(result.current.file).toBeNull();
    expect(result.current.text).toBeNull();
    expect(result.current.canGoBack).toBe(false);
    expect(result.current.canGoForward).toBe(false);
  });

  it('loads a file via getFileRaw and sets the target line glow', async () => {
    const client = makeClient({
      getFileRaw: vi.fn().mockResolvedValue('class A {}')
    });
    const { result } = renderHook(() => useInspector(client, 'repo-1'));

    act(() => {
      result.current.openFile('src/a/A.java', 42, 47);
    });
    expect(result.current.loading).toBe(true);

    await waitFor(() => expect(result.current.text).toBe('class A {}'));
    expect(client.getFileRaw).toHaveBeenCalledWith('repo-1', 'src/a/A.java');
    expect(result.current.file).toBe('src/a/A.java');
    expect(result.current.glow).toEqual({ line: 42, lineEnd: 47 });
  });

  it('caches file contents so repeat navigation does not re-request', async () => {
    const client = makeClient({
      getFileRaw: vi.fn().mockResolvedValue('cached')
    });
    const { result } = renderHook(() => useInspector(client, 'repo-1'));

    act(() => {
      result.current.openFile('cache/A.java', 1);
    });
    await waitFor(() => expect(result.current.text).toBe('cached'));

    act(() => {
      result.current.openFile('cache/A.java', 9);
    });
    await waitFor(() => expect(result.current.file).toBe('cache/A.java'));
    expect(client.getFileRaw).toHaveBeenCalledTimes(1);
  });

  it('maintains a back/forward navigation stack', async () => {
    const client = makeClient({
      getFileRaw: vi
        .fn()
        .mockResolvedValueOnce('file A')
        .mockResolvedValueOnce('file B')
    });
    const { result } = renderHook(() => useInspector(client, 'repo-1'));

    act(() => {
      result.current.openFile('nav/A.java', 3);
    });
    await waitFor(() => expect(result.current.text).toBe('file A'));

    act(() => {
      result.current.openFile('nav/B.java', 8);
    });
    await waitFor(() => expect(result.current.text).toBe('file B'));
    expect(result.current.canGoBack).toBe(true);
    expect(result.current.canGoForward).toBe(false);

    act(() => {
      result.current.goBack();
    });
    await waitFor(() => expect(result.current.file).toBe('nav/A.java'));
    expect(result.current.text).toBe('file A');
    expect(result.current.glow?.line).toBe(3);
    expect(result.current.canGoForward).toBe(true);

    act(() => {
      result.current.goForward();
    });
    await waitFor(() => expect(result.current.file).toBe('nav/B.java'));
    expect(result.current.text).toBe('file B');
    expect(result.current.glow?.line).toBe(8);
  });

  it('surfaces a load failure as a friendly error without crashing', async () => {
    const client = makeClient({
      getFileRaw: vi.fn().mockRejectedValue(new Error('getFileRaw failed: 404'))
    });
    const { result } = renderHook(() => useInspector(client, 'repo-1'));

    act(() => {
      result.current.openFile('missing/Nope.java', 1);
    });
    // v1.2 收口（R4-3）：404 转人话 + 恢复引导，不再裸状态码。
    await waitFor(() => expect(result.current.error).toContain('源码文件不在当前索引中'));
    await waitFor(() => expect(result.current.error).toContain('重新索引'));
    expect(result.current.loading).toBe(false);
    expect(result.current.text).toBeNull();
  });

  it('ignores navigation when no repo is selected', () => {
    const client = makeClient({ getFileRaw: vi.fn() });
    const { result } = renderHook(() => useInspector(client, null));

    act(() => {
      result.current.openFile('A.java', 1);
    });
    expect(client.getFileRaw).not.toHaveBeenCalled();
    expect(result.current.file).toBeNull();
    // Ticket 11: a no-op (repo-less) navigation must not raise the signal.
    expect(result.current.navSeq).toBe(0);
  });

  it('raises navSeq on every openFile, even when the target file is unchanged (ticket 11)', async () => {
    const client = makeClient({ getFileRaw: vi.fn().mockResolvedValue('same') });
    const { result } = renderHook(() => useInspector(client, 'repo-1'));
    expect(result.current.navSeq).toBe(0);

    act(() => {
      result.current.openFile('drawer/Same.java', 10);
    });
    await waitFor(() => expect(result.current.file).toBe('drawer/Same.java'));
    expect(result.current.navSeq).toBe(1);

    // QA-02 repro: re-clicking the same file must still signal the action so
    // the mobile drawer can re-open after the mask closed it.
    act(() => {
      result.current.openFile('drawer/Same.java', 20, undefined, 'methodB');
    });
    await waitFor(() => expect(result.current.navSeq).toBe(2));
    expect(result.current.file).toBe('drawer/Same.java');
  });

  it('clears state and navigation when the repo changes', async () => {
    const client = makeClient({
      getFileRaw: vi.fn().mockResolvedValue('content')
    });
    const { result, rerender } = renderHook(
      ({ repoId }: { repoId: string | null }) => useInspector(client, repoId),
      { initialProps: { repoId: 'repo-1' } }
    );

    act(() => {
      result.current.openFile('switch/A.java', 3);
    });
    await waitFor(() => expect(result.current.file).toBe('switch/A.java'));

    rerender({ repoId: 'repo-2' });
    expect(result.current.file).toBeNull();
    expect(result.current.text).toBeNull();
    expect(result.current.canGoBack).toBe(false);
  });

  it('does not reuse repo A cache for the same relative path in repo B (P1)', async () => {
    const getFileRaw = vi.fn((repoId: string, _file: string) =>
      Promise.resolve(repoId === 'iso-repo-a' ? 'text from repo A' : 'text from repo B')
    );
    const client = makeClient({ getFileRaw });
    const { result, rerender } = renderHook(
      ({ repoId }: { repoId: string }) => useInspector(client, repoId),
      { initialProps: { repoId: 'iso-repo-a' } }
    );

    act(() => {
      result.current.openFile('isolation/Shared.java', 3);
    });
    await waitFor(() => expect(result.current.text).toBe('text from repo A'));
    expect(getFileRaw).toHaveBeenLastCalledWith('iso-repo-a', 'isolation/Shared.java');

    // Same relative path, different repo: the cache must not answer for B.
    rerender({ repoId: 'iso-repo-b' });
    act(() => {
      result.current.openFile('isolation/Shared.java', 7);
    });

    await waitFor(() => expect(result.current.text).toBe('text from repo B'));
    expect(getFileRaw).toHaveBeenCalledTimes(2);
    expect(getFileRaw).toHaveBeenLastCalledWith('iso-repo-b', 'isolation/Shared.java');
    expect(result.current.file).toBe('isolation/Shared.java');
  });

  it('drops an in-flight response when the repo changes before it lands (P1)', async () => {
    let resolveStale: (text: string) => void = () => {};
    const getFileRaw = vi.fn(
      () => new Promise<string>((resolve) => {
        resolveStale = resolve;
      })
    );
    const client = makeClient({ getFileRaw });
    const { result, rerender } = renderHook(
      ({ repoId }: { repoId: string }) => useInspector(client, repoId),
      { initialProps: { repoId: 'flight-repo-a' } }
    );

    act(() => {
      result.current.openFile('flight/Slow.java', 1);
    });
    expect(result.current.loading).toBe(true);

    rerender({ repoId: 'flight-repo-b' });
    expect(result.current.file).toBeNull();

    await act(async () => {
      resolveStale('stale content from repo A');
      await Promise.resolve();
    });

    // The old repo's response must not surface in the new repo's inspector.
    expect(result.current.file).toBeNull();
    expect(result.current.text).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it('invalidates one repo cache after reindex so the next open refetches (P1)', async () => {
    const getFileRaw = vi.fn().mockResolvedValue('content');
    const client = makeClient({ getFileRaw });
    const { result } = renderHook(() => useInspector(client, 'reindex-repo'));

    act(() => {
      result.current.openFile('reindex/A.java', 1);
    });
    await waitFor(() => expect(result.current.text).toBe('content'));
    expect(getFileRaw).toHaveBeenCalledTimes(1);

    // RepoContext calls this right after a successful reindexRepo().
    invalidateInspectorCache('reindex-repo');

    act(() => {
      result.current.openFile('reindex/A.java', 2);
    });
    await waitFor(() => expect(getFileRaw).toHaveBeenCalledTimes(2));
    expect(getFileRaw).toHaveBeenLastCalledWith('reindex-repo', 'reindex/A.java');
  });

  it('clears the glow decoration after 1.5 seconds', async () => {
    vi.useFakeTimers();
    const client = makeClient({
      getFileRaw: vi.fn().mockResolvedValue('content')
    });
    const { result } = renderHook(() => useInspector(client, 'repo-1'));

    await act(async () => {
      result.current.openFile('glow/A.java', 12);
      await Promise.resolve();
    });
    expect(result.current.glow?.line).toBe(12);

    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(result.current.glow).toBeNull();
  });

  afterEach(() => {
    vi.useRealTimers();
  });
});