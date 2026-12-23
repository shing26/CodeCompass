import { useEffect, useMemo, useRef, useState } from 'react';
import type { RepoSymbol, RepoTour, SymbolKind } from '../types';
import { buildSymbolTree, filterByKind } from '../hooks/useSymbols';
import { QuickTours } from './QuickTours';
import { Badge } from './ui/Badge';

/**
 * v0.7 Module Scope — names that occur more than once in the catalog get
 * displayed as `module::Name` (when available) so cross-module collisions
 * (two `ConfigService`) stay distinguishable in the tree.
 */
function useDuplicateNames(symbols: RepoSymbol[]): Set<string> {
  return useMemo(() => {
    const counts = new Map<string, number>();
    for (const symbol of symbols) {
      counts.set(symbol.name, (counts.get(symbol.name) ?? 0) + 1);
    }
    return new Set(
      [...counts.entries()].filter(([, count]) => count > 1).map(([name]) => name)
    );
  }, [symbols]);
}

function displayLabel(symbol: RepoSymbol, duplicates: Set<string>): string {
  return duplicates.has(symbol.name) ? (symbol.qualifiedName ?? symbol.name) : symbol.name;
}

/** v0.6 closeout: symbol-type filter options (client-side, AND with search). */
const KIND_FILTER_OPTIONS: Array<{ value: SymbolKind | 'all'; label: string }> = [
  { value: 'all', label: '全部类型' },
  { value: 'route', label: 'HTTP 接口' },
  { value: 'class', label: '类' },
  { value: 'interface', label: '接口定义' },
  { value: 'method', label: '方法' },
  { value: 'service', label: '服务' },
  { value: 'repository', label: '仓储' },
  { value: 'mapper', label: 'Mapper' },
  { value: 'advice', label: '切面' },
  { value: 'field', label: '字段' },
  { value: 'sql', label: 'SQL' },
  { value: 'config', label: '配置' },
  { value: 'dependency', label: '依赖' }
];

function matchesSymbol(symbol: RepoSymbol, query: string): boolean {
  return [
    symbol.name,
    symbol.displayPath,
    symbol.filePath,
    symbol.parentType,
    symbol.signature
  ].some((value) => typeof value === 'string' && value.toLowerCase().includes(query));
}

function languageBadgeFor(file: string): string {
  const ext = file.split('.').pop()?.toLowerCase();
  switch (ext) {
    case 'java':
      return 'Java';
    case 'ts':
    case 'tsx':
      return 'TS';
    case 'js':
    case 'jsx':
      return 'JS';
    case 'py':
      return 'Python';
    case 'go':
      return 'Go';
    case 'xml':
      return 'XML';
    default:
      return 'CODE';
  }
}

function httpMethodFor(symbol: RepoSymbol): string {
  const haystack = [symbol.name, ...(symbol.annotations ?? [])].join(' ');
  const mapping = haystack.match(/@(Get|Post|Put|Delete|Patch)(?:Mapping)?\b/i);
  if (mapping) return mapping[1].toUpperCase();
  const call = haystack.match(/\.(get|post|put|delete|patch)\s*\(/i);
  if (call) return call[1].toUpperCase();
  const inline = haystack.match(/\b(GET|POST|PUT|DELETE|PATCH)\s+\//);
  if (inline) return inline[1];
  return 'API';
}

function lineRangeFor(symbol: RepoSymbol): string {
  if (!symbol.lineStart) return '';
  if (symbol.lineEnd && symbol.lineEnd > symbol.lineStart) {
    return `L${symbol.lineStart}-${symbol.lineEnd}`;
  }
  return `L${symbol.lineStart}`;
}

function filterSymbolTree(
  tree: ReturnType<typeof buildSymbolTree>,
  query: string,
  kind: SymbolKind | 'all'
): ReturnType<typeof buildSymbolTree> {
  const kindMatches = (symbol: RepoSymbol) => kind === 'all' || symbol.kind === kind;
  if (!query && kind === 'all') return tree;
  return tree.flatMap((fileNode) => {
    const fileMatches = query !== '' && fileNode.file.toLowerCase().includes(query);
    const types = fileNode.types.flatMap((typeNode) => {
      const typeMatches =
        matchesSymbol(typeNode.symbol, query) && kindMatches(typeNode.symbol);
      const members = typeMatches
        ? typeNode.members
        : typeNode.members.filter(
            (member) => matchesSymbol(member, query) && kindMatches(member)
          );
      if (!typeMatches && members.length === 0) return [];
      return [{ symbol: typeNode.symbol, members }];
    });
    if (!fileMatches && types.length === 0) return [];
    return [{ file: fileNode.file, types }];
  });
}

/**
 * B8-E: every truncation point shows its total plus a clickable `+N` button.
 * Clicking reveals one batch at a time (never the whole catalog at once), and
 * an expanded list can be collapsed back to its initial limit.
 */
const ROUTE_LIMIT = 20;
const ROUTE_SEARCH_LIMIT = 50;
const ROUTE_BATCH = 20;
const FILE_LIMIT = 30;
const FILE_SEARCH_LIMIT = 100;
const FILE_BATCH = 20;
const TYPE_LIMIT = 8;
const TYPE_BATCH = 8;
const MEMBER_LIMIT = 12;
const MEMBER_BATCH = 12;

interface SidebarProps {
  repoName: string | null;
  symbols: RepoSymbol[];
  loading: boolean;
  tours: RepoTour[];
  toursLoading: boolean;
  toursError: string | null;
  onRetryTours: () => void;
  onPlayTour: (tour: RepoTour) => void;
  /** Bug-04: narrow viewports render the sidebar as an off-canvas drawer. */
  open: boolean;
  /** Issue 18: jump a symbol / route into the Monaco Inspector. */
  onNavigate?: (file: string, line: number, lineEnd?: number, symbolName?: string) => void;
  /** Ticket 04: open the Evolution workbench view. */
  onOpenEvolution: () => void;
}

/**
 * Left sidebar: Quick Tours (Recommended + More), route list and symbol tree.
 * Route/symbol browsing is read-only navigation of deterministic AST symbols;
 * every symbol and route row opens its source location in the Inspector.
 */
export function Sidebar({
  repoName,
  symbols,
  loading,
  tours,
  toursLoading,
  toursError,
  onRetryTours,
  onPlayTour,
  open,
  onNavigate,
  onOpenEvolution
}: SidebarProps) {
  const [symbolsExpanded, setSymbolsExpanded] = useState(false);
  const [query, setQuery] = useState('');
  /** v0.6 closeout: symbol-type filter ('all' = no kind constraint). */
  const [kindFilter, setKindFilter] = useState<SymbolKind | 'all'>('all');
  /** B8-E: how many extra rows each truncation point has revealed. */
  const [routeExtra, setRouteExtra] = useState(0);
  const [fileExtra, setFileExtra] = useState(0);
  const [typeExtras, setTypeExtras] = useState<Record<string, number>>({});
  const [memberExtras, setMemberExtras] = useState<Record<string, number>>({});
  const searchRef = useRef<HTMLInputElement>(null);
  const normalizedQuery = query.trim().toLowerCase();

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== '/' || !searchRef.current) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      searchRef.current.focus();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  /**
   * B8-E: expansions are scoped to the current filter/repo. Clearing or
   * changing the search resets every revealed batch; switching repos does the
   * same so stale expansion never leaks into another catalog.
   */
  useEffect(() => {
    setRouteExtra(0);
    setFileExtra(0);
    setTypeExtras({});
    setMemberExtras({});
  }, [repoName, normalizedQuery]);

  const routes = filterByKind(symbols, 'route');
  const tree = buildSymbolTree(symbols);
  const duplicateNames = useDuplicateNames(symbols);
  const visibleRoutes = normalizedQuery
    ? routes.filter((route) => matchesSymbol(route, normalizedQuery))
    : routes;
  const visibleTree = filterSymbolTree(tree, normalizedQuery, kindFilter);
  const symbolsVisible =
    normalizedQuery !== '' || symbolsExpanded || kindFilter !== 'all';

  const routeBaseLimit = normalizedQuery ? ROUTE_SEARCH_LIMIT : ROUTE_LIMIT;
  const routeTotal = visibleRoutes.length;
  const routeItems = visibleRoutes.slice(0, routeBaseLimit + routeExtra);
  const routeRemaining = routeTotal - routeItems.length;

  const fileBaseLimit = normalizedQuery ? FILE_SEARCH_LIMIT : FILE_LIMIT;
  const symbolItems = visibleTree.slice(0, fileBaseLimit + fileExtra);
  const fileTotal = visibleTree.length;
  const fileRemaining = fileTotal - symbolItems.length;

  const revealRoutes = () => setRouteExtra((extra) => extra + ROUTE_BATCH);
  const collapseRoutes = () => setRouteExtra(0);
  const revealFiles = () => setFileExtra((extra) => extra + FILE_BATCH);
  const collapseFiles = () => setFileExtra(0);
  const revealTypes = (file: string) =>
    setTypeExtras((prev) => ({ ...prev, [file]: (prev[file] ?? 0) + TYPE_BATCH }));
  const collapseTypes = (file: string) =>
    setTypeExtras((prev) => ({ ...prev, [file]: 0 }));
  const revealMembers = (typeId: number) =>
    setMemberExtras((prev) => ({
      ...prev,
      [String(typeId)]: (prev[String(typeId)] ?? 0) + MEMBER_BATCH
    }));
  const collapseMembers = (typeId: number) =>
    setMemberExtras((prev) => ({ ...prev, [String(typeId)]: 0 }));

  const openAt = (file: string, line: number | null | undefined, symbolName?: string) => {
    onNavigate?.(file, line ?? 1, undefined, symbolName);
  };

  return (
    <aside
      data-testid="sidebar"
      className={`custom-scroll fixed inset-y-0 left-0 z-40 flex w-[280px] flex-col overflow-y-auto border-r border-line bg-surface transition-transform md:static md:z-auto md:w-[232px] md:shrink-0 md:translate-x-0 ${
        open ? 'translate-x-0' : '-translate-x-full'
      }`}
    >
      <section className="border-b border-line px-3 py-2">
        <input
          ref={searchRef}
          data-testid="sidebar-search"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="过滤路由与符号"
          aria-label="过滤路由与符号"
          className="h-8 w-full rounded-md border border-line bg-surface px-2 text-xs text-ink outline-none focus:border-accent"
        />
      </section>

      <section className="border-b border-line px-3 py-2">
        <h2 className="mb-1.5 text-xs font-semibold tracking-wide text-muted">
          快速导览
        </h2>
        {repoName && (
          <QuickTours
            tours={tours}
            loading={toursLoading}
            error={toursError}
            onRetry={onRetryTours}
            onPlay={onPlayTour}
          />
        )}
        {!repoName && (
          <p data-testid="sidebar-placeholder" className="text-xs text-muted">
            选择仓库后可见推荐导览
          </p>
        )}
      </section>

      <section className="border-b border-line px-3 py-2">
        <h2 data-testid="sidebar-evolution-head" className="mb-1 text-xs font-semibold tracking-wide text-muted">
          规范演进
        </h2>
        <button
          type="button"
          data-testid="sidebar-evolution"
          onClick={onOpenEvolution}
          className="flex w-full items-center gap-2 rounded px-1 py-0.5 text-left text-xs text-muted hover:bg-accent/10 hover:text-accent"
        >
          <span className="shrink-0">🧬</span>
          <span className="min-w-0 flex-1">规范演进</span>
        </button>
      </section>

      <section className="border-b border-line px-3 py-2">
        <h2
          data-testid="routes-head"
          className="mb-1.5 text-xs font-semibold tracking-wide text-muted"
        >
          {/* V27-14 空态降噪：零数量不印「（0）」噪音，标题只留名。 */}
          接口{routeTotal > 0 && `（${routeTotal}）`}
        </h2>
        {loading && <p className="text-xs text-muted">加载中…</p>}
        {!loading && routeItems.length === 0 && (
          <p className="text-xs text-muted">—</p>
        )}
        <ul className="space-y-1">
          {routeItems.map((r) => (
            <li key={r.id}>
              <button
                type="button"
                data-testid="route-item"
                onClick={() => openAt(r.filePath, r.lineStart, r.name)}
                title={`${r.displayPath ?? r.name} · ${r.filePath}:${r.lineStart ?? 1}`}
                className="flex w-full items-center gap-2 rounded px-1 text-left font-mono text-xs text-muted hover:bg-accent/10 hover:text-accent"
              >
                <Badge tone="accent">{httpMethodFor(r)}</Badge>
                <span className="min-w-0 flex-1 truncate">{r.displayPath ?? r.name}</span>
                <span className="shrink-0 font-mono text-micro text-muted">
                  {lineRangeFor(r)}
                </span>
              </button>
            </li>
          ))}
          {routeRemaining > 0 && (
            <li>
              <button
                type="button"
                data-testid="route-more"
                onClick={revealRoutes}
                className="px-1 text-xs text-accent hover:underline"
                aria-label={`展开更多接口，剩余 ${routeRemaining} 条`}
              >
                +{routeRemaining} 更多
              </button>
            </li>
          )}
          {routeExtra > 0 && (
            <li>
              <button
                type="button"
                data-testid="route-collapse"
                onClick={collapseRoutes}
                className="px-1 text-xs text-muted hover:underline"
              >
                收起
              </button>
            </li>
          )}
        </ul>
      </section>

      <section className="px-3 py-2">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h2 className="text-xs font-semibold tracking-wide text-muted">符号</h2>
          <div className="flex shrink-0 items-center gap-2">
            <select
              data-testid="symbol-kind-filter"
              aria-label="按符号类型过滤"
              value={kindFilter}
              onChange={(e) => setKindFilter(e.target.value as SymbolKind | 'all')}
              className="h-6 rounded-md border border-line bg-surface px-1 text-xs text-muted outline-none focus:border-accent"
            >
              {KIND_FILTER_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              data-testid="symbols-toggle"
              onClick={() => setSymbolsExpanded((v) => !v)}
              className="text-xs text-accent hover:underline"
            >
              {symbolsVisible ? '收起' : '展开'}
            </button>
          </div>
        </div>
        {loading && <p className="text-xs text-muted">加载中…</p>}
        {!loading && !symbolsVisible && (
          <p className="text-xs text-muted">{tree.length} 个文件，点「展开」浏览</p>
        )}
        {!loading && symbolsVisible && symbolItems.length === 0 && (
          <p className="text-xs text-muted">无匹配符号</p>
        )}
        {!loading && symbolsVisible && fileTotal > fileBaseLimit && (
          <p data-testid="symbol-file-total" className="mb-1 text-xs text-muted">
            共 {fileTotal} 个文件
          </p>
        )}
        {!loading && symbolsVisible && (
          <ul className="space-y-1.5">
            {symbolItems.map((fileNode) => {
              const typeExtra = typeExtras[fileNode.file] ?? 0;
              const visibleTypes = fileNode.types.slice(0, TYPE_LIMIT + typeExtra);
              const typeRemaining = fileNode.types.length - visibleTypes.length;
              return (
                <li key={fileNode.file}>
                  <button
                    type="button"
                    data-testid="symbol-file"
                    onClick={() => openAt(fileNode.file, 1)}
                    className="flex w-full items-center gap-2 rounded px-1 text-left text-xs font-medium text-ink hover:bg-accent/10 hover:text-accent"
                    title={fileNode.file}
                  >
                    <Badge>{languageBadgeFor(fileNode.file)}</Badge>
                    <span className="min-w-0 flex-1 truncate">{fileNode.file}</span>
                    <span className="shrink-0 font-mono text-micro text-muted">L1</span>
                  </button>
                  <ul className="ml-2 space-y-0.5 border-l border-line pl-2">
                    {visibleTypes.map((typeNode) => {
                      const memberKey = String(typeNode.symbol.id);
                      const memberExtra = memberExtras[memberKey] ?? 0;
                      const visibleMembers = typeNode.members.slice(
                        0,
                        MEMBER_LIMIT + memberExtra
                      );
                      const memberRemaining =
                        typeNode.members.length - visibleMembers.length;
                      return (
                        <li key={typeNode.symbol.id}>
                          <button
                            type="button"
                            data-testid="symbol-type"
                            onClick={(e) => {
                              e.stopPropagation();
                              openAt(typeNode.symbol.filePath, typeNode.symbol.lineStart, typeNode.symbol.name);
                            }}
                            className="flex w-full items-center gap-2 rounded px-1 text-left text-xs text-muted hover:bg-accent/10 hover:text-accent"
                            title={`${typeNode.symbol.filePath}:${typeNode.symbol.lineStart ?? 1}`}
                          >
                            {typeNode.symbol.displayPath && (
                              <Badge tone="callee">{httpMethodFor(typeNode.symbol)}</Badge>
                            )}
                            <span className="min-w-0 flex-1 truncate">
                              <span className="text-muted">{KIND_FILTER_OPTIONS.find((o) => o.value === typeNode.symbol.kind)?.label ?? typeNode.symbol.kind}</span>{' '}
                              {displayLabel(typeNode.symbol, duplicateNames)}
                            </span>
                            <span className="shrink-0 font-mono text-micro text-muted">
                              {lineRangeFor(typeNode.symbol)}
                            </span>
                          </button>
                          {typeNode.members.length > 0 && (
                            <ul className="ml-3 space-y-0.5 border-l border-line pl-2">
                              {visibleMembers.map((m) => (
                                <li key={m.id}>
                                  <button
                                    type="button"
                                    data-testid="symbol-member"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      openAt(m.filePath, m.lineStart, m.name);
                                    }}
                                    className="flex w-full items-center gap-2 rounded px-1 text-left text-xs text-muted hover:bg-accent/10 hover:text-accent"
                                    title={`${m.filePath}:${m.lineStart ?? 1}`}
                                  >
                                    {m.displayPath && (
                                      <Badge tone="callee">{httpMethodFor(m)}</Badge>
                                    )}
                                    <span className="min-w-0 flex-1 truncate">
                                      {displayLabel(m, duplicateNames)}
                                    </span>
                                    <span className="shrink-0 font-mono text-micro text-muted">
                                      {lineRangeFor(m)}
                                    </span>
                                  </button>
                                </li>
                              ))}
                              {memberRemaining > 0 && (
                                <li>
                                  <span className="text-micro text-muted">
                                    共 {typeNode.members.length} 个成员 ·{' '}
                                  </span>
                                  <button
                                    type="button"
                                    data-testid="symbol-member-more"
                                    onClick={() => revealMembers(typeNode.symbol.id)}
                                    className="text-xs text-accent hover:underline"
                                    aria-label={`展开更多成员，剩余 ${memberRemaining} 个`}
                                  >
                                    +{memberRemaining} 更多
                                  </button>
                                </li>
                              )}
                              {memberExtra > 0 && (
                                <li>
                                  <button
                                    type="button"
                                    data-testid="symbol-member-collapse"
                                    onClick={() => collapseMembers(typeNode.symbol.id)}
                                    className="text-xs text-muted hover:underline"
                                  >
                                    收起
                                  </button>
                                </li>
                              )}
                            </ul>
                          )}
                        </li>
                      );
                    })}
                    {typeRemaining > 0 && (
                      <li>
                        <span className="text-micro text-muted">
                          共 {fileNode.types.length} 个类型 ·{' '}
                        </span>
                        <button
                          type="button"
                          data-testid="symbol-type-more"
                          onClick={() => revealTypes(fileNode.file)}
                          className="text-xs text-accent hover:underline"
                          aria-label={`展开更多类型，剩余 ${typeRemaining} 个`}
                        >
                          +{typeRemaining} 更多
                        </button>
                      </li>
                    )}
                    {typeExtra > 0 && (
                      <li>
                        <button
                          type="button"
                          data-testid="symbol-type-collapse"
                          onClick={() => collapseTypes(fileNode.file)}
                          className="text-xs text-muted hover:underline"
                        >
                          收起
                        </button>
                      </li>
                    )}
                  </ul>
                </li>
              );
            })}
            {fileRemaining > 0 && (
              <li>
                <span className="text-micro text-muted">共 {fileTotal} 个文件 · </span>
                <button
                  type="button"
                  data-testid="symbol-file-more"
                  onClick={revealFiles}
                  className="text-xs text-accent hover:underline"
                  aria-label={`展开更多文件，剩余 ${fileRemaining} 个`}
                >
                  +{fileRemaining} 更多
                </button>
              </li>
            )}
            {fileExtra > 0 && (
              <li>
                <button
                  type="button"
                  data-testid="symbol-file-collapse"
                  onClick={collapseFiles}
                  className="text-xs text-muted hover:underline"
                >
                  收起
                </button>
              </li>
            )}
          </ul>
        )}
      </section>
      <div className="mt-auto space-y-1.5 px-3 pb-3 pt-2">
        <div className="rounded-lg border border-line bg-surface px-2.5 py-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
            <span className="h-2 w-2 rounded-full bg-success" />
            本地脱敏已开
          </div>
          <p className="mt-0.5 text-micro text-muted">出库前 maskSensitiveText 过滤</p>
        </div>
        <button
          type="button"
          data-testid="sidebar-command-palette"
          onClick={() =>
            window.dispatchEvent(
              new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true })
            )
          }
          className="flex h-9 w-full items-center justify-between rounded-lg border border-line bg-surface px-2.5 text-xs text-ink hover:border-accent/50"
        >
          <span>Ctrl K 命令面板</span>
          <span className="text-micro text-muted">搜索符号…</span>
        </button>
      </div>
    </aside>
  );
}
