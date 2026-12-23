import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { RepoQAClient } from '../client/RepoQAClient';
import { MermaidDiagram } from './MermaidDiagram';
import { ScenarioGuide } from './ScenarioGuide';
import { Badge, riskTone } from './ui/Badge';
import { statusLabel } from '../client/statusLabel';
import type {
  ArchitectureDeltaReport,
  ArchitectureDeltaSymbol,
  Repo,
  ScanResult
} from '../types';

interface ArchitectureDeltaViewProps {
  repo: Repo | null;
  client: Pick<RepoQAClient, 'getArchitectureDelta'>;
  /** Optional: the workbench passes the full client so the health bar can show real scan counts. */
  scanClient?: Pick<RepoQAClient, 'getScan'>;
  /** v0.6 closeout: jump a delta node to the Inspector via code:// bindings. */
  onNavigate?: (file: string, line: number) => void;
}

function routeLabel(symbol: ArchitectureDeltaSymbol): string {
  const parent = symbol.parentType ? `${symbol.parentType}.` : '';
  return `${parent}${symbol.name}${symbol.displayPath ? ` ${symbol.displayPath}` : ''} @ ${symbol.file}:${symbol.lineStart}`;
}

interface DeltaNavTarget {
  file: string;
  line: number;
}

/**
 * C8 — 结果条目能否跳转：file 必须是非空字符串、line 必须是正整数。缺失或
 * 非法的目标降级为纯文本，绝不把空路径 / NaN / 0 行送进 Inspector。
 */
function navigationTarget(file: unknown, line: unknown): DeltaNavTarget | null {
  if (typeof file !== 'string' || file.trim() === '') return null;
  if (typeof line !== 'number' || !Number.isInteger(line) || line < 1) return null;
  return { file, line };
}

const NAV_ENTRY_CLASS =
  'min-w-0 rounded text-left underline-offset-2 hover:text-accent hover:underline focus-visible:text-accent focus-visible:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent';

/**
 * C8 — 差异结果条目：目标有效且视图已接 onNavigate 时渲染原生 button
 * （Tab 可达、Enter/Space 原生触发、有 hover/focus 视觉指示）；否则保持
 * 与旧版一致的纯文本，不制造点了没反应的假交互。
 */
function DeltaNavEntry({
  target,
  onNavigate,
  testId,
  children
}: {
  target: DeltaNavTarget | null;
  onNavigate?: (file: string, line: number) => void;
  testId: string;
  children: ReactNode;
}) {
  if (!target || !onNavigate) return <span>{children}</span>;
  return (
    <button
      type="button"
      data-testid={testId}
      title={`${target.file}:${target.line}`}
      onClick={() => onNavigate(target.file, target.line)}
      className={NAV_ENTRY_CLASS}
    >
      {children}
    </button>
  );
}

async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand('copy');
  textarea.remove();
}

/** v0.6.0 — 架构差异工作台：base/head ref 的路由增删、断边与风险分级。 */
export function ArchitectureDeltaView({ repo, client, scanClient, onNavigate }: ArchitectureDeltaViewProps) {
  const [base, setBase] = useState('origin/main');
  const [head, setHead] = useState('HEAD');
  const [delta, setDelta] = useState<ArchitectureDeltaReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{ message: string; detail?: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [scan, setScan] = useState<ScanResult | null>(null);
  const [scanAttempt, setScanAttempt] = useState(0);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  // R3-Bug-02 — default the base ref to the repo's real default branch
  // (HEAD / origin/HEAD, resolved by the backend) instead of a hardcoded
  // origin/main that 400s on master-first repos out of the box.
  useEffect(() => {
    if (repo?.defaultBranch) setBase(repo.defaultBranch);
  }, [repo?.id, repo?.defaultBranch]);

  useEffect(() => {
    if (!repo || repo.status !== 'ready' || !scanClient) {
      setScan(null);
      return;
    }
    let cancelled = false;
    scanClient
      .getScan(repo.id)
      .then((result) => {
        if (!cancelled) setScan(result);
      })
      .catch(() => {
        if (!cancelled) setScan(null);
      });
    return () => {
      cancelled = true;
    };
  }, [repo?.id, repo?.status, scanClient, scanAttempt]);

  // Ticket 14 (QA-05): an idle/indexing/error repo has no usable git history —
  // running the delta only produces a raw 400. Gate the action (button stays
  // disabled with guidance) and keep runDelta's own guard as defense-in-depth.
  const repoNotReady = repo !== null && repo.status !== 'ready';
  const notReadyHint = '该仓库尚未索引完成或无可用 Git 引用，请先在「更多操作」重建索引。';

  const runDelta = async () => {
    if (!repo || loading || repo.status !== 'ready') return;
    setLoading(true);
    setError(null);
    try {
      setDelta(await client.getArchitectureDelta(repo.id, base.trim(), head.trim()));
    } catch (err) {
      const e = err as Error & { detail?: string };
      setError({ message: e.message, detail: e.detail });
    } finally {
      setLoading(false);
    }
  };

  const markdown = useMemo(() => {
    if (!delta) return '';
    const lines = [
      '# Architecture Delta',
      '',
      `- base: \`${delta.base}\``,
      `- head: \`${delta.head}\``,
      '',
      `- Added routes: ${delta.addedRoutes.length}`,
      `- Removed routes: ${delta.removedRoutes.length}`,
      `- Broken edges: ${delta.brokenEdges.length}`,
      `- Impacted APIs: ${delta.impactedApis.length}`,
      ''
    ];
    if (delta.addedRoutes.length > 0) {
      lines.push('## Added Routes', '');
      delta.addedRoutes.forEach((route) => lines.push(`- ${routeLabel(route)}`));
      lines.push('');
    }
    if (delta.removedRoutes.length > 0) {
      lines.push('## Removed Routes', '');
      delta.removedRoutes.forEach((route) => lines.push(`- ${routeLabel(route)}`));
      lines.push('');
    }
    if (delta.brokenEdges.length > 0) {
      lines.push('## Broken Edges', '');
      delta.brokenEdges.forEach((edge) =>
        lines.push(
          `- ${edge.from.file}:${edge.from.line} ${edge.from.method} -> ${edge.to.file}:${edge.to.line} ${edge.to.method}`
        )
      );
      lines.push('');
    }
    if (delta.impactedApis.length > 0) {
      lines.push('## Impacted APIs', '');
      delta.impactedApis.forEach((api) =>
        lines.push(
          `- [${api.riskLevel}] ${routeLabel(api.routeSymbol)} (${api.affectedBySymbols.join(', ')})`
        )
      );
      lines.push('');
    }
    return lines.join('\n');
  }, [delta]);

  const handleCopy = async () => {
    if (!markdown) return;
    await copyText(markdown);
    setCopied(true);
  };

  if (!repo) {
    return (
      <div
        data-testid="architecture-delta-empty"
        className="flex flex-1 items-center justify-center p-8"
      >
        <p className="text-sm text-muted">选择一个仓库后对比 base/head 架构差异。</p>
      </div>
    );
  }

  return (
    <div
      data-testid="architecture-delta"
      className="workbench-grid custom-scroll flex-1 overflow-y-auto p-4"
    >
      <div className="mx-auto max-w-5xl space-y-3">
        <header className="grid grid-cols-[132px_minmax(0,1fr)_auto] items-start gap-3">
          <div className="min-w-0">
            <h2 className="whitespace-nowrap text-lg font-semibold text-ink">Diff 影响面</h2>
            <p className="mt-0.5 truncate text-xs text-muted">{repo.name}</p>
          </div>
          <ScenarioGuide
            className="mt-0"
            steps={[
              '① 选基线与目标 Commit（base/head）',
              '② 生成差异：新增路由、断边与风险分级一目了然',
              '③ 点击结果中的符号，定位受影响的调用方'
            ]}
          />
          <button
            type="button"
            data-testid="delta-copy"
            onClick={handleCopy}
            disabled={!markdown}
            className={`shrink-0 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 ${
              copied
                ? 'border-success/40 bg-success/10 text-success'
                : 'border-line bg-surface text-muted hover:border-accent hover:text-accent'
            }`}
          >
            {copied ? '已复制' : '复制报告'}
          </button>
        </header>

        <section className="rounded-md border border-line bg-surface p-2.5">
          <div className="grid gap-2.5 sm:grid-cols-[1fr_1fr_auto]">
            <label className="flex flex-col gap-1 text-xs text-muted">
              基线引用
              <input
                data-testid="delta-base"
                value={base}
                placeholder={
                  repo?.defaultBranch
                    ? `如 ${repo.defaultBranch} 或 HEAD~3`
                    : '如 HEAD~3 或 origin/master'
                }
                onChange={(e) => setBase(e.target.value)}
                className="h-8 rounded-md border border-line bg-surface px-2 font-mono text-xs text-ink outline-none focus:border-accent"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted">
              待审引用
              <input
                data-testid="delta-head"
                value={head}
                onChange={(e) => setHead(e.target.value)}
                className="h-8 rounded-md border border-line bg-surface px-2 font-mono text-xs text-ink outline-none focus:border-accent"
              />
            </label>
            <button
              type="button"
              data-testid="delta-run"
              onClick={runDelta}
              disabled={loading || !base.trim() || !head.trim() || repoNotReady}
              title={repoNotReady ? notReadyHint : undefined}
              className="h-8 shrink-0 self-end rounded-md bg-accent px-4 text-xs font-medium text-on-accent hover:bg-accent/90 disabled:opacity-50"
            >
              {loading ? '分析中…' : '运行差异分析'}
            </button>
          </div>
          {repoNotReady && (
            <p data-testid="delta-not-ready-hint" className="mt-2 text-xs text-warning">
              {notReadyHint}
            </p>
          )}
          {error && (
            <div className="mt-2 text-xs text-danger">
              <p>{error.message}</p>
              {error.detail && error.detail !== error.message && (
                <details className="mt-1" data-testid="delta-error-detail">
                  <summary className="cursor-pointer select-none text-muted">
                    原始 git 输出
                  </summary>
                  <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded-md border border-line bg-code px-2 py-1 font-mono text-xs text-muted">
                    {error.detail}
                  </pre>
                </details>
              )}
            </div>
          )}
        </section>

        {delta && (
          <>
            <section className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              <span
                data-testid="delta-added"
                className="rounded-md border border-line bg-surface px-3 py-2 text-xs text-muted"
              >
                <span className="block text-lg font-semibold text-success">
                  {delta.addedRoutes.length}
                </span>
                新增接口
              </span>
              <span
                data-testid="delta-removed"
                className="rounded-md border border-line bg-surface px-3 py-2 text-xs text-muted"
              >
                <span className="block text-lg font-semibold text-danger">
                  {delta.removedRoutes.length}
                </span>
                移除接口
              </span>
              <span
                data-testid="delta-broken"
                className="rounded-md border border-line bg-surface px-3 py-2 text-xs text-muted"
              >
                <span className="block text-lg font-semibold text-warning">
                  {delta.brokenEdges.length}
                </span>
                断裂边
              </span>
              <span
                data-testid="delta-impact"
                className="rounded-md border border-line bg-surface px-3 py-2 text-xs text-muted"
              >
                <span className="block text-lg font-semibold text-accent">
                  {delta.impactedApis.length}
                </span>
                受影响 API
              </span>
            </section>

            {delta.mermaid && (
              <section
                data-testid="delta-diagram"
                className="rounded-md border border-line bg-surface p-2.5"
              >
                <h3 className="mb-1.5 text-xs font-semibold tracking-wide text-muted">
                  差异图
                </h3>
                <MermaidDiagram code={delta.mermaid} onNavigate={onNavigate} />
              </section>
            )}

            {delta.addedRoutes.length > 0 && (
              <section className="rounded-md border border-line bg-surface p-3">
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-success">
                  新增路由
                </h3>
                <ul className="space-y-1 font-mono text-xs text-ink">
                  {delta.addedRoutes.map((route) => (
                    <li key={`${route.file}:${route.lineStart}:${route.name}`}>
                      <span className="mr-2 text-success">+</span>
                      <DeltaNavEntry
                        target={navigationTarget(route.file, route.lineStart)}
                        onNavigate={onNavigate}
                        testId="delta-added-route"
                      >
                        {routeLabel(route)}
                      </DeltaNavEntry>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {delta.removedRoutes.length > 0 && (
              <section className="rounded-md border border-line bg-surface p-3">
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-danger">
                  删除路由
                </h3>
                <ul className="space-y-1 font-mono text-xs text-ink">
                  {delta.removedRoutes.map((route) => (
                    <li key={`${route.file}:${route.lineStart}:${route.name}`}>
                      <span className="mr-2 text-danger">-</span>
                      <DeltaNavEntry
                        target={navigationTarget(route.file, route.lineStart)}
                        onNavigate={onNavigate}
                        testId="delta-removed-route"
                      >
                        {routeLabel(route)}
                      </DeltaNavEntry>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {delta.brokenEdges.length > 0 && (
              <section className="rounded-md border border-line bg-surface p-3">
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-warning">
                  断边
                </h3>
                <ul className="space-y-1 font-mono text-xs text-ink">
                  {delta.brokenEdges.map((edge, index) => (
                    <li key={index} className="flex flex-wrap items-center gap-x-2">
                      <span className="text-warning">~</span>
                      <span className="text-muted">调用方</span>
                      <DeltaNavEntry
                        target={navigationTarget(edge.from.file, edge.from.line)}
                        onNavigate={onNavigate}
                        testId="delta-edge-from"
                      >
                        {edge.from.file}:{edge.from.line} {edge.from.method}
                      </DeltaNavEntry>
                      <span className="text-muted">→</span>
                      <span className="text-muted">被调用方</span>
                      <DeltaNavEntry
                        target={navigationTarget(edge.to.file, edge.to.line)}
                        onNavigate={onNavigate}
                        testId="delta-edge-to"
                      >
                        {edge.to.file}:{edge.to.line} {edge.to.method}
                      </DeltaNavEntry>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {delta.impactedApis.length > 0 && (
              <section className="rounded-md border border-line bg-surface p-3">
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-accent">
                  受影响 API
                </h3>
                <ul className="space-y-1 font-mono text-xs text-ink">
                  {delta.impactedApis.map((api) => (
                    <li key={`${api.routeSymbol.file}:${api.routeSymbol.lineStart}:${api.routeSymbol.name}`}>
                      {/* v1.2 票 04②（V27-6）— 与 gate 树同权威：Badge + 共享
                          riskTone（红/橙/灰）+ statusLabel 中文映射；修前这是
                          黄/蓝/绿裸类 + 英文原值，同概念两套配色。 */}
                      <Badge tone={riskTone(api.riskLevel)} className="mr-2">
                        {statusLabel(api.riskLevel)}
                      </Badge>
                      <DeltaNavEntry
                        target={navigationTarget(api.routeSymbol.file, api.routeSymbol.lineStart)}
                        onNavigate={onNavigate}
                        testId="delta-impact-route"
                      >
                        {routeLabel(api.routeSymbol)}
                      </DeltaNavEntry>
                      <span className="ml-2 text-muted">
                        ({api.affectedBySymbols.join(', ')})
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {scan && (
              <section
                data-testid="delta-code-health"
                className="flex items-center gap-2 rounded-md border border-line bg-surface px-3 py-2 text-xs"
              >
                <strong className="shrink-0 text-ink">代码体检</strong>
                {scan.buckets.map((bucket) => (
                  <span
                    key={bucket.id}
                    className="rounded-full bg-subtle px-2 py-0.5 text-micro text-muted"
                  >
                    {statusLabel(bucket.id)} {bucket.total}
                  </span>
                ))}
                <button
                  type="button"
                  data-testid="delta-rescan"
                  onClick={() => setScanAttempt((value) => value + 1)}
                  className="ml-auto shrink-0 rounded-md border border-line bg-surface px-2.5 py-1 text-xs text-muted hover:border-accent hover:text-accent"
                >
                  重新扫描
                </button>
              </section>
            )}

            <details className="rounded-md border border-line bg-surface px-3 py-2">
              <summary className="cursor-pointer text-xs font-medium text-muted">
                Markdown 报告
              </summary>
              <pre
                data-testid="delta-markdown"
                className="custom-scroll mt-2 max-h-64 overflow-auto rounded-md border border-line bg-code px-3 py-2 font-mono text-xs leading-relaxed text-ink"
              >
                {markdown}
              </pre>
            </details>
          </>
        )}
      </div>
    </div>
  );
}
