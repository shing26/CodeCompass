import { useCallback, useEffect, useState } from 'react';
import type { RepoQAClient } from '../client/RepoQAClient';
import type { McpAuditSummary } from '../types';

/**
 * 票 04 — Agent 活动视图（ADR-0021 维护者驾驶舱，非产品面）。
 *
 * 数据全部来自服务端已落盘的 MCP 审计日志（`/api/audit/mcp/summary`），
 * 本视图零新增采集。三个读数：per-tool 用量与延迟分布、最近失败样本、
 * 最近调用流——回答的是「agent 到底怎么用我的引擎、哪类调用在失败、
 * 哪些工具没人用」，直接驱动工具描述与编排 prompt 的调优。
 */

function fmtRate(rate: number | null): string {
  if (rate === null) return '—';
  return `${(rate * 100).toFixed(1)}%`;
}

function fmtTs(ts: string): string {
  if (!ts) return '—';
  return ts.replace('T', ' ').replace('Z', '').slice(0, 19);
}

export function AgentActivityView({ client }: { client: RepoQAClient }) {
  const [summary, setSummary] = useState<McpAuditSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setSummary(await client.fetchAuditSummary());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  // 日志文件可能在服务启动时已创建但尚无调用：无调用按空态呈现，不编造 0/率值。
  const hasLogs = Boolean(summary?.logsPresent && summary.totals.calls > 0);
  const metricCards = [
    { label: '总调用', value: hasLogs ? summary!.totals.calls : '—' },
    { label: '成功率', value: hasLogs ? fmtRate(summary!.totals.okRate) : '—' },
    { label: '失败', value: hasLogs ? summary!.totals.failed : '—' },
    { label: '工具数', value: '17' }
  ];

  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4" data-testid="agent-activity-view">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-ink">Agent 活动</h2>
          <p className="mt-0.5 text-xs text-muted">
            工具调用的服务端审计读数 · 只读聚合，判断留给维护者
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {summary && (
            <span
              data-testid="audit-window"
              className="rounded-full border border-line bg-surface px-2.5 py-1 text-micro text-muted"
            >
              窗口起点 · 近 {summary.window.files} 个日志文件
            </span>
          )}
          <button
            type="button"
            data-testid="audit-refresh"
            onClick={() => void load()}
            disabled={loading}
            className="h-8 rounded-md border border-line bg-surface px-3 text-xs text-ink hover:border-accent hover:text-accent disabled:opacity-50"
          >
            刷新
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-md border border-danger/40 bg-surface px-4 py-3 text-sm text-danger" data-testid="audit-error">
          {error}
        </div>
      )}

      {loading && !summary && (
        <div className="rounded-md border border-line bg-surface px-4 py-6 text-sm text-muted" data-testid="audit-loading">
          读取 MCP 审计日志…
        </div>
      )}

      {summary && (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4" data-testid="audit-totals">
            {metricCards.map((metric) => (
              <div key={metric.label} className="rounded-lg border border-line bg-surface px-4 py-3">
                <div className="text-xs text-muted">{metric.label}</div>
                <div className="mt-1 text-lg font-semibold leading-none text-ink">{metric.value}</div>
              </div>
            ))}
          </div>
          <p className="text-micro text-muted">
            读数来自服务端已落盘的 MCP 审计日志，本视图零新增采集；无日志时计数以 — 呈现，不编造。
          </p>

          <div className="grid gap-3 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]">
            <section className="rounded-lg border border-line bg-surface px-4 py-3">
              <h3 className="mb-2 text-sm font-semibold text-accent">工具用量与延迟</h3>
              {hasLogs ? (
                <div className="overflow-hidden">
                  <table className="w-full text-left text-xs" data-testid="audit-bytool">
                    <thead className="border-b border-line text-muted">
                      <tr>
                        <th className="py-1.5 pr-2 font-medium">工具</th>
                        <th className="py-1.5 pr-2 font-medium">调用</th>
                        <th className="py-1.5 pr-2 font-medium">成功率</th>
                        <th className="py-1.5 pr-2 font-medium">p50</th>
                        <th className="py-1.5 font-medium">p95</th>
                      </tr>
                    </thead>
                    <tbody>
                      {summary.byTool.map((tool) => (
                        <tr key={tool.tool} className="border-b border-line/60 last:border-0">
                          <td className="py-2 pr-2 font-mono text-ink">{tool.tool}</td>
                          <td className="py-2 pr-2 text-muted">{tool.calls}</td>
                          <td className={tool.failed > 0 ? 'py-2 pr-2 text-warning' : 'py-2 pr-2 text-muted'}>
                            {fmtRate(tool.okRate)}
                          </td>
                          <td className="py-2 pr-2 text-muted">{tool.p50Ms}ms</td>
                          <td className="py-2 text-muted">{tool.p95Ms}ms</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div data-testid="audit-empty" className="space-y-1.5 text-xs">
                  <p className="text-sm text-ink">该数据目录还没有控制面日志。</p>
                  <p className="text-muted">
                    用 <code className="text-ink">codecompass mcp &lt;repo&gt;</code> 跑一次会话后再回来看。
                  </p>
                  <div className="space-y-2 pt-1" aria-hidden="true">
                    {[0, 1, 2, 3].map((row) => (
                      <div key={row} className="flex gap-3">
                        <span className="h-2 w-36 rounded-full bg-subtle" />
                        <span className="h-2 w-12 rounded-full bg-subtle" />
                        <span className="h-2 w-12 rounded-full bg-subtle" />
                        <span className="h-2 w-12 rounded-full bg-subtle" />
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </section>

            <section className="rounded-lg border border-line bg-surface px-4 py-3">
              <h3 className="mb-2 text-sm font-semibold text-accent">最近失败（服务端已脱敏）</h3>
              {hasLogs && summary.recentFailures.length > 0 ? (
                <ul className="divide-y divide-line/60" data-testid="audit-failures">
                  {summary.recentFailures.map((failure, index) => (
                    <li key={`${failure.ts}-${index}`} className="py-2 text-xs">
                      <span className="text-muted">{fmtTs(failure.ts)}</span>{' '}
                      <span className="font-mono text-ink">{failure.tool}</span>
                      {failure.repoId ? <span className="text-muted"> · {failure.repoId}</span> : null}
                      <div className="mt-0.5 text-danger">{failure.error}</div>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="space-y-1.5">
                  <p className="text-sm text-ink">暂无失败样本</p>
                  <p className="text-xs text-muted">失败样本只展示脱敏后的错误类别，不含源码与路径原文。</p>
                </div>
              )}
              <span className="mt-3 inline-flex items-center gap-1.5 rounded-full bg-success/10 px-2.5 py-1 text-micro font-medium text-success">
                <span className="h-1.5 w-1.5 rounded-full bg-success" />
                本地脱敏已开
              </span>
            </section>
          </div>

          <section className="rounded-lg border border-line bg-surface px-4 py-3">
            <h3 className="mb-2 text-sm font-semibold text-accent">最近调用流</h3>
            {hasLogs ? (
              <table className="w-full text-left text-xs" data-testid="audit-recent">
                <tbody>
                  {summary.recentCalls.map((call, index) => (
                    <tr key={`${call.ts}-${index}`} className="border-b border-line/60 last:border-0">
                      <td className="py-1.5 text-muted">{fmtTs(call.ts)}</td>
                      <td className="py-1.5 font-mono text-ink">{call.tool}</td>
                      <td className={`py-1.5 ${call.ok ? 'text-success' : 'text-danger'}`}>
                        {call.ok ? 'ok' : 'fail'}
                      </td>
                      <td className="py-1.5 text-right text-muted">{call.durationMs}ms</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <div className="space-y-1.5">
                <p className="text-sm text-ink">暂无调用记录</p>
                <p className="text-xs text-muted">
                  回答的是：到底怎么用我的引擎、哪类调用在失败、哪些工具没人用。
                </p>
                <div className="space-y-2 pt-1" aria-hidden="true">
                  {[0, 1].map((row) => (
                    <div key={row} className="flex gap-3">
                      <span className="h-2 w-28 rounded-full bg-subtle" />
                      <span className="h-2 w-64 rounded-full bg-subtle" />
                      <span className="ml-auto h-2 w-16 rounded-full bg-subtle" />
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
