import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RepoQAClient } from '../client/RepoQAClient';

/**
 * v1.2 收口（Round4 R4-3）— file-raw 404 的人话降级：索引引用的文件已不在盘上
 * （改名/删除，陈旧索引），裸状态码对新手是死胡同——给原因与恢复动作。
 */
function describeFileError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (/404/.test(raw)) {
    return '源码文件不在当前索引中（可能已被改名或删除）——重新索引后可恢复。';
  }
  return raw;
}

export interface NavEntry {
  file: string;
  line: number;
  lineEnd?: number;
  /** Symbol name when the navigation originates from a symbol row/card. */
  symbolName?: string;
}

export interface InspectorState {
  file: string | null;
  text: string | null;
  loading: boolean;
  error: string | null;
  glow: { line: number; lineEnd?: number } | null;
  /** Symbol context for the reverse-deps panel (v0.6 closeout). */
  symbolName: string | null;
}

export interface UseInspectorResult extends InspectorState {
  openFile: (file: string, line: number, lineEnd?: number, symbolName?: string) => void;
  goBack: () => void;
  goForward: () => void;
  canGoBack: boolean;
  canGoForward: boolean;
  /**
   * Ticket 11 (QA-02): bumped on every openFile navigation action, even when
   * the target file equals the current one. Consumers (mobile drawer reveal)
   * must key off navigation actions, not the file string, or re-clicking the
   * same file after closing the drawer never re-opens it.
   */
  navSeq: number;
}

/**
 * File contents keyed by `<repoId>\u0000<file>`. The repo id is part of the
 * key so two repos that share a relative path (e.g. `src/index.ts`) never
 * serve each other's source.
 */
const FILE_CACHE = new Map<string, string>();

function fileCacheKey(repoId: string, file: string): string {
  return `${repoId}\u0000${file}`;
}

/**
 * Drop every cached file for one repo. RepoContext calls this after a
 * successful `reindexRepo` so a rebuilt index never serves pre-rebuild text.
 * Other repos' entries are left alone.
 */
export function invalidateInspectorCache(repoId: string): void {
  const prefix = `${repoId}\u0000`;
  for (const key of [...FILE_CACHE.keys()]) {
    if (key.startsWith(prefix)) FILE_CACHE.delete(key);
  }
}

/**
 * Drives the Monaco Inspector: loads file contents via file/raw, maintains a
 * back/forward nav stack, and marks the target line with a one-shot glow.
 */
export function useInspector(client: RepoQAClient, repoId: string | null): UseInspectorResult {
  const [state, setState] = useState<InspectorState>({
    file: null,
    text: null,
    loading: false,
    error: null,
    glow: null,
    symbolName: null
  });
  const [stack, setStack] = useState<NavEntry[]>([]);
  const [index, setIndex] = useState(-1);
  const [navSeq, setNavSeq] = useState(0);
  const glowTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Latest committed repo id, readable from async responses that outlive
  // their render. A response that lands after the repo switched belongs to
  // the previous repo's file tree, so it must not overwrite the current
  // file/text. Layout effect: no window where a just-committed switch is
  // still seen as the old repo by a resolving microtask.
  const repoIdRef = useRef(repoId);
  useLayoutEffect(() => {
    repoIdRef.current = repoId;
  }, [repoId]);

  const show = useCallback((entry: NavEntry, text: string | null) => {
    setState((prev) => ({
      ...prev,
      file: entry.file,
      text,
      loading: false,
      error: null,
      glow: { line: entry.line, lineEnd: entry.lineEnd },
      symbolName: entry.symbolName ?? null
    }));
  }, []);

  const applyGlow = useCallback((entry: NavEntry) => {
    if (glowTimer.current) clearTimeout(glowTimer.current);
    setState((prev) => ({ ...prev, glow: { line: entry.line, lineEnd: entry.lineEnd } }));
    glowTimer.current = setTimeout(() => {
      setState((prev) => ({ ...prev, glow: null }));
    }, 1500);
  }, []);

  /**
   * Single load path for openFile/goBack/goForward: read the repo-scoped
   * cache, otherwise fetch and only apply the response when the repo has not
   * changed in the meantime. `showLoading` is true only for a fresh open —
   * history navigation keeps its existing (silent) loading behaviour.
   */
  const loadEntry = useCallback(
    (entry: NavEntry, showLoading: boolean) => {
      if (!repoId) return;
      const requestRepoId = repoId;
      const key = fileCacheKey(requestRepoId, entry.file);
      const cached = FILE_CACHE.get(key);
      if (cached !== undefined) {
        show(entry, cached);
        return;
      }
      if (showLoading) {
        setState((prev) => ({ ...prev, loading: true, error: null, file: entry.file }));
      }
      client
        .getFileRaw(requestRepoId, entry.file)
        .then((text) => {
          if (repoIdRef.current !== requestRepoId) return;
          FILE_CACHE.set(key, text);
          show(entry, text);
        })
        .catch((err) => {
          if (repoIdRef.current !== requestRepoId) return;
          if (showLoading) {
            setState((prev) => ({ ...prev, loading: false, error: describeFileError(err) }));
          }
        });
    },
    [client, repoId, show]
  );

  const openFile = useCallback(
    (file: string, line: number, lineEnd?: number, symbolName?: string) => {
      if (!repoId) return;
      // Ticket 11: a navigation action happened — signal it even when the
      // target file is the currently-open one (state below is unchanged).
      setNavSeq((n) => n + 1);
      const entry: NavEntry = { file, line, lineEnd, symbolName };
      loadEntry(entry, true);

      setStack((prev) => {
        const next = prev.slice(0, index + 1);
        next.push(entry);
        setIndex(next.length - 1);
        return next;
      });
      applyGlow(entry);
    },
    [applyGlow, index, loadEntry, repoId]
  );

  const goBack = useCallback(() => {
    setIndex((prev) => {
      const next = Math.max(0, prev - 1);
      const entry = stack[next];
      if (entry) {
        loadEntry(entry, false);
        applyGlow(entry);
      }
      return next;
    });
  }, [applyGlow, loadEntry, stack]);

  const goForward = useCallback(() => {
    setIndex((prev) => {
      const next = Math.min(stack.length - 1, prev + 1);
      const entry = stack[next];
      if (entry) {
        loadEntry(entry, false);
        applyGlow(entry);
      }
      return next;
    });
  }, [applyGlow, loadEntry, stack]);

  // Clear when the repo changes.
  useEffect(() => {
    setStack([]);
    setIndex(-1);
    setState({ file: null, text: null, loading: false, error: null, glow: null, symbolName: null });
  }, [repoId]);

  useEffect(
    () => () => {
      if (glowTimer.current) clearTimeout(glowTimer.current);
    },
    []
  );

  return {
    ...state,
    openFile,
    goBack,
    goForward,
    canGoBack: index > 0,
    canGoForward: index < stack.length - 1,
    navSeq
  };
}