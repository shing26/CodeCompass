import { useEffect, useState } from 'react';
import type { RepoQAClient } from '../client/RepoQAClient';
import type { EvolutionCard, UseEvolutionSessionResult } from '../hooks/useEvolutionSession';
import { MermaidDiagram } from './MermaidDiagram';
import { ScenarioGuide } from './ScenarioGuide';
import { Badge } from './ui/Badge';
import { statusLabel } from '../client/statusLabel';
import type { ModuleEvolutionResult, Repo } from '../types';

interface EvolutionViewProps {
  repo: Repo | null;
  /** Ticket 24.5 — the append-only artifact stream owned by App. */
  session: UseEvolutionSessionResult;
  /** Jump an anchor / placement file into the Monaco Inspector. */
  onNavigate?: (file: string, line: number) => void;
  /**
   * Round 3 Bug-01 — optional client used to fetch a hub symbol for the
   * example-intent placeholder, so the sample names a class that really
   * exists in this repo (the old hardcoded 订单模块 example failed target
   * anchoring on every repo). Absent in some tests; the view must cope.
   */
  client?: Pick<RepoQAClient, 'radar'>;
}

/** Stage pipeline shown as the run header of one plan card. */
const STAGE_ORDER = ['intent_parse', 'target_resolve', 'convention_scan', 'pipeline', 'diagram'] as const;

const STAGE_LABEL: Record<string, string> = {
  intent_parse: '需求理解',
  target_resolve: '目标定位',
  convention_scan: '代码惯例扫描',
  pipeline: '方案生成',
  diagram: '图表生成'
};

/** Wrap a base filename with its click-through affordance. */
function FileLink({
  file,
  line,
  onNavigate
}: {
  file: string;
  line: number;
  onNavigate?: (file: string, line: number) => void;
}) {
  if (!onNavigate) return <span className="font-mono">{file}</span>;
  return (
    <button
      type="button"
      onClick={() => onNavigate(file, line)}
      className="font-mono text-accent underline decoration-dotted hover:opacity-80"
      title={`${file}:${line}`}
    >
      {file}
    </button>
  );
}

/** ConventionManifestCard — decided axes with coverage + divergent anchors. */
function ConventionCard({
  result,
  onNavigate
}: {
  result: ModuleEvolutionResult;
  onNavigate?: (file: string, line: number) => void;
}) {
  const axes = (result.conventions?.axes ?? []).filter((axis) => axis.verdict);
  if (axes.length === 0) return null;
  return (
    <section data-testid="evolve-conventions" className="rounded-md border border-line bg-surface p-3">
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">惯例清单</h3>
      <ul className="space-y-2 text-xs">
        {axes.map((axis) => (
          <li key={axis.axis}>
            <div className="flex flex-wrap items-baseline gap-2">
              <Badge
                data-testid={`evolve-axis-${axis.axis}`}
                tone={
                  axis.coverage && axis.coverage.total > 0 && axis.coverage.match / axis.coverage.total >= 0.85
                    ? 'success'
                    : 'warning'
                }
              >
                {statusLabel(axis.axis)}
              </Badge>
              <span className="text-ink">{axis.verdict}</span>
              {axis.coverage && axis.coverage.total > 0 && (
                <span className="text-muted">
                  {axis.coverage.match}/{axis.coverage.total}
                </span>
              )}
            </div>
            {(axis.dissidents?.length ?? 0) > 0 && (
              <div className="mt-1 flex flex-wrap gap-2 text-xs text-muted">
                <span>偏离样本:</span>
                {axis.dissidents!.map((anchor) => (
                  <FileLink key={`${anchor.file}:${anchor.line}`} file={`${anchor.file}:${anchor.line}`} line={anchor.line} onNavigate={onNavigate} />
                ))}
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** PlacementPlanCard — where the new code lands and how it wires in. */
function PlacementCard({
  result,
  onNavigate
}: {
  result: ModuleEvolutionResult;
  onNavigate?: (file: string, line: number) => void;
}) {
  const placement = result.placement;
  if (!placement) return null;
  return (
    <section data-testid="evolve-placement" className="rounded-md border border-line bg-surface p-3">
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">方案清单</h3>
      <p className="mb-1 font-mono text-xs text-ink">{placement.packagePath}</p>
      <ul className="space-y-1 text-xs text-ink">
        {placement.files.map((file) => (
          <li key={file.filePath}>
            <Badge tone="accent" className="mr-2">{statusLabel(file.role)}</Badge>
            <FileLink file={file.filePath} line={1} onNavigate={onNavigate} />
          </li>
        ))}
      </ul>
      {placement.injection.style !== 'unsupported' && (
        <p className="mt-2 text-xs text-muted">
          注入:{placement.injection.style}
        </p>
      )}
      {placement.handlerSignature && (
        <p className="mt-1 font-mono text-xs text-muted">{placement.handlerSignature}</p>
      )}
    </section>
  );
}

/** DeadCodeCascadeCard — DEPRECATE orphan checklist, anchored to source. */
function DeadCodeCard({
  result,
  onNavigate
}: {
  result: ModuleEvolutionResult;
  onNavigate?: (file: string, line: number) => void;
}) {
  const orphans = result.blastRadius.orphanedSymbols;
  return (
    <section data-testid="evolve-deadcode" className="rounded-md border border-line bg-surface p-3">
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">
        死代码清单({orphans.length})
      </h3>
      {orphans.length === 0 ? (
        <p className="text-xs text-muted">暂无死代码候选</p>
      ) : (
        <ul className="space-y-1 text-xs">
          {orphans.map((orphan) => (
            <li key={`${orphan.filePath}:${orphan.line}:${orphan.name}`} className="flex items-center gap-2">
              <input type="checkbox" className="h-3 w-3 accent-[var(--color-accent)]" readOnly />
              <span className="text-ink">{orphan.name}</span>
              <FileLink file={`${orphan.filePath}:${orphan.line}`} line={orphan.line} onNavigate={onNavigate} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** RiskChecklistCard — transaction decoupling + weak-convention risks. */
function RiskCard({ result }: { result: ModuleEvolutionResult }) {
  const risks = result.risks ?? [];
  return (
    <section data-testid="evolve-risks" className="rounded-md border border-line bg-surface p-3">
      {/* 中英混排词不套 uppercase（浏览器会渲成 CHECKLIST，与 glossary L76 失配；
        toHaveTextContent 读 DOM 原文测不到——review P2 视觉项，A04 截图门兜底）。 */}
      <h3 className="mb-2 text-xs font-semibold tracking-wide text-muted">风险 Checklist</h3>
      {risks.length === 0 ? (
        <p className="text-xs text-muted">暂无风险项</p>
      ) : (
        <ul className="space-y-2 text-xs">
          {risks.map((risk, index) => (
            <li key={index}>
              <span
                className={`mr-2 rounded px-1.5 py-0.5 text-micro font-semibold ${
                  risk.kind === 'transaction-warning' ? 'bg-warning/10 text-warning' : 'bg-accent/10 text-accent'
                }`}
              >
                {risk.kind === 'transaction-warning' ? '事务解耦' : '惯例分歧'}
              </span>
              <span className="text-ink">{risk.message}</span>
              {risk.suggestion && <p className="mt-0.5 pl-1 text-xs text-muted">建议:{risk.suggestion}</p>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Status marker of one artifact card in the stream timeline. */
function CardStatusMark({ card }: { card: EvolutionCard }) {
  if (card.status === 'streaming') return <span data-testid="evolve-card-live" className="text-accent">◌</span>;
  if (card.status === 'cancelled') return <span data-testid="evolve-card-cancelled" className="text-muted">⏹</span>;
  if (card.status === 'error') return <span data-testid="evolve-card-failed" className="text-warning">⚠</span>;
  return <span data-testid="evolve-card-done" className="text-success">✓</span>;
}

/** One artifact card: collapsed summary row, expandable to the full artifacts. */
function StreamCard({
  card,
  expanded,
  onToggle,
  onResubmit,
  onRetry,
  retrying,
  onNavigate
}: {
  card: EvolutionCard;
  expanded: boolean;
  onToggle: () => void;
  /** Re-deliver this card's intent with an alternative target (Correction Pill). */
  onResubmit: (target: string) => void;
  /** C7 / AC2 — re-deliver this failed/cancelled card's intent and input. */
  onRetry: () => void;
  /** A delivery is already in flight; retrying must not stack another one. */
  retrying: boolean;
  onNavigate?: (file: string, line: number) => void;
}) {
  // C7 — a stopped run and a failed run are the two recoverable terminal
  // states; both re-submit the same intent (a cancelled card never reached a
  // completed artifact, so retry is the only way back to a plan).
  const retryable = card.status === 'error' || card.status === 'cancelled';
  return (
    <article data-testid={card.id} className="rounded-md border border-line bg-surface">
      <div className="flex items-center">
        <button
          type="button"
          data-testid="evolve-card-toggle"
          onClick={onToggle}
          className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left"
        >
          <CardStatusMark card={card} />
          <span className="min-w-0 flex-1 truncate text-xs text-ink">{card.intent}</span>
          {/* v1.2.x（V12-3）— 降级产物标注提到折叠态卡头：parsedBy=fallback 的卡
              是引擎规则解析（LLM 不可用时的降级），用户不必展开就能识别产物性质。
              echo 详情区的完整解析说明保留。 */}
          {card.echo?.parsedBy === 'fallback' && (
            <Badge data-testid="evolve-fallback-badge" tone="warning">
              LLM 不可用 · 引擎规则解析
            </Badge>
          )}
          {card.echo?.resolvedTarget && (
            <span className="shrink-0 rounded bg-accent/10 px-1.5 py-0.5 text-micro font-semibold text-accent">
              🎯 {card.echo.resolvedTarget}
            </span>
          )}
          {card.echo && (
            <span className="shrink-0 rounded-full bg-subtle px-2 py-0.5 text-micro text-muted">
              {card.echo.parsedBy === 'llm' ? 'LLM 解析' : '确定性解析'}
            </span>
          )}
          {card.conflict && (
            <span className="shrink-0 rounded-full bg-warning/10 px-2 py-0.5 text-micro font-medium text-warning">
              惯例冲突 · {statusLabel(card.conflict.axis)}
            </span>
          )}
          {card.conflict?.coverage && (
            <span className="shrink-0 text-micro text-muted">
              覆盖率 {card.conflict.coverage.match}/{card.conflict.coverage.total}
            </span>
          )}
          <span className="shrink-0 text-micro text-muted">{expanded ? '收起 ▲' : '展开 ▼'}</span>
        </button>
        {retryable && (
          <button
            type="button"
            data-testid="evolve-retry"
            onClick={onRetry}
            disabled={retrying}
            className="mr-3 shrink-0 rounded border border-line bg-surface px-2 py-0.5 text-xs text-muted hover:border-accent hover:text-accent disabled:opacity-50"
          >
            {card.status === 'cancelled' ? '重新生成' : '重试'}
          </button>
        )}
        {card.status === 'done' && (
          <button
            type="button"
            data-testid="evolve-regenerate"
            onClick={onRetry}
            disabled={retrying}
            className="mr-3 shrink-0 rounded border border-line bg-surface px-2 py-0.5 text-xs text-muted hover:border-accent hover:text-accent disabled:opacity-50"
          >
            重新生成
          </button>
        )}
      </div>

      {expanded && (
        <div className="space-y-2 border-t border-line p-2.5">
          {/* Intent echo + Correction Pill (target anchoring transparency) */}
          {card.echo && (
            <section data-testid="evolve-echo" className="text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="shrink-0 rounded bg-accent/10 px-1.5 py-0.5 text-micro font-semibold text-accent">
                  {statusLabel(card.echo.intentType)}
                </span>
                <span data-testid="evolve-echo-parsedby" className="text-muted">
                  {card.echo.parsedBy === 'llm' ? 'LLM 解析' : '确定性解析'}
                </span>
                {card.echo.resolvedTarget ? (
                  <span data-testid="evolve-target-pill" className="text-ink">
                    🎯 目标定位:{card.echo.resolvedTarget}
                    {card.echo.alternatives[0] && (
                      <span className="text-muted">
                        {' '}(匹配 {Math.round(card.echo.alternatives[0].score)}%)
                      </span>
                    )}
                  </span>
                ) : (
                  <span data-testid="evolve-target-pill" className="text-warning">
                    未定位到目标:{card.echo.rawKeyword}
                  </span>
                )}
              </div>
              {card.echo.extensionGoal && <p className="mt-1 text-xs text-muted">扩展目标:{card.echo.extensionGoal}</p>}
              {(card.echo.alternatives.length > 1 || (card.echo.resolvedTarget && card.echo.alternatives.length > 0)) && (
                <div data-testid="evolve-alternatives" className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                  <span className="text-muted">切换备选(追加新卡):</span>
                  {card.echo.alternatives
                    .filter((alt) => alt.symbol !== card.echo?.resolvedTarget)
                    .slice(0, 3)
                    .map((alt) => (
                      <button
                        key={alt.symbol}
                        type="button"
                        data-testid={`evolve-alt-${alt.symbol}`}
                        onClick={() => onResubmit(alt.symbol)}
                        className="rounded border border-line bg-surface px-2 py-0.5 text-muted hover:border-accent hover:text-accent"
                      >
                        {alt.symbol} ({Math.round(alt.score)}%)
                      </button>
                    ))}
                </div>
              )}
            </section>
          )}

          {/* Stage pipeline header */}
          {Object.keys(card.stages).length > 0 && (
            <section data-testid="evolve-stages" className="flex flex-wrap gap-2 text-xs">
              {STAGE_ORDER.map((stage, index) => {
                const state = card.stages[stage];
                const cls =
                  state === 'done'
                    ? 'border-success/40 bg-success/10 text-success'
                    : state === 'running'
                      ? 'border-accent/40 bg-accent/10 text-accent'
                      : 'border-line bg-surface text-muted';
                return (
                  <span key={stage} className={`rounded border px-2 py-0.5 ${cls}`}>
                    {index + 1}. {STAGE_LABEL[stage]}
                    {state === 'done' ? ' ✓' : state === 'running' ? ' …' : ''}
                  </span>
                );
              })}
            </section>
          )}

          {/* Structured convention conflict (planned outcome, not a crash) */}
          {card.conflict && (
            <section data-testid="evolve-conflict" className="rounded-md border border-warning/40 bg-warning/5 p-3">
              <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-warning">
                惯例冲突 · {statusLabel(card.conflict.axis)}
              </h3>
              <p className="text-xs text-ink">{card.conflict.verdict}</p>
              {card.conflict.coverage && (
                <p className="mt-0.5 text-xs text-muted">
                  覆盖率 {card.conflict.coverage.match}/{card.conflict.coverage.total}
                </p>
              )}
              {card.conflict.suggestion && <p className="mt-1 text-xs text-ink">建议:{card.conflict.suggestion}</p>}
              {(card.conflict.anchors?.length ?? 0) > 0 && (
                <div className="mt-1 flex flex-wrap gap-2 text-xs">
                  {card.conflict.anchors.map((anchor) => (
                    <FileLink
                      key={`${anchor.file}:${anchor.line}`}
                      file={`${anchor.file}:${anchor.line}`}
                      line={anchor.line}
                      onNavigate={onNavigate}
                    />
                  ))}
                </div>
              )}
            </section>
          )}

          {/* Four artifact cards */}
          {card.result && (
            <>
              <div className="grid gap-2 md:grid-cols-2">
                <ConventionCard result={card.result} onNavigate={onNavigate} />
                <PlacementCard result={card.result} onNavigate={onNavigate} />
              </div>
              <div className="grid gap-2 md:grid-cols-2">
                <DeadCodeCard result={card.result} onNavigate={onNavigate} />
                <RiskCard result={card.result} />
              </div>
              {(() => {
                const targets = Array.from(
                  new Set([
                    ...(card.echo?.resolvedTarget ? [card.echo.resolvedTarget] : []),
                    ...card.result.checklists.map(
                      (item) => item.filePath.split(/[\\/]/).pop()?.replace(/\.[a-z0-9]+$/i, '') ?? item.filePath
                    )
                  ])
                ).slice(0, 4);
                if (targets.length === 0) return null;
                return (
                  <section data-testid="evolve-targets" className="text-xs">
                    <p className="mb-1.5 font-semibold text-ink">改动目标</p>
                    <div className="flex flex-wrap gap-2">
                      {targets.map((target) => (
                        <span
                          key={target}
                          className="rounded-full bg-accent/10 px-2.5 py-1 text-micro font-medium text-accent"
                        >
                          {target}
                        </span>
                      ))}
                    </div>
                  </section>
                );
              })()}
              {card.result.checklists.length > 0 && (
                <section data-testid="evolve-checklists" className="rounded-md border border-line bg-surface p-3">
                  {/* Q5「EXTEND 语境作『方案·变更』小节」——按 intentType 收口，
                    DEPRECATE 的 DELETE 拆除项不得顶『方案·变更』牌（review P1）。 */}
                  <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">
                    {card.result.intentType === 'DEPRECATE' ? '下线清单' : '方案·变更'}
                  </h3>
                  <ul className="space-y-1 text-xs">
                    {card.result.checklists.map((item, index) => (
                      <li key={index} className="flex flex-wrap items-baseline gap-2">
                        <span className="rounded bg-muted/10 px-1.5 py-0.5 text-micro font-semibold text-muted">
                          {statusLabel(item.action)} · {item.category}
                        </span>
                        <span className="text-ink">{item.description}</span>
                        <FileLink file={`${item.filePath}`} line={1} onNavigate={onNavigate} />
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {card.mermaid && (
                <section data-testid="evolve-diagram" className="rounded-md border border-line bg-surface p-3">
                  <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">
                    影响示意图
                  </h3>
                  <MermaidDiagram
                    code={card.mermaid}
                    onNavigate={onNavigate}
                    highlightNode={card.echo?.resolvedTarget ?? undefined}
                  />
                </section>
              )}
              <p className="text-micro text-muted">引擎编译产物 · 只读建议，未改动任何文件</p>
            </>
          )}

          {card.error && <p className="text-xs text-danger">{card.error}</p>}
          {card.status === 'cancelled' && (
            <p className="text-xs text-muted">已停止生成，本次方案未完成。</p>
          )}
        </div>
      )}
    </article>
  );
}

/** Issue 24 / Ticket 24.5 — Evolution workbench: append-only artifact stream. */
export function EvolutionView({ repo, session, onNavigate, client }: EvolutionViewProps) {
  const [intent, setIntent] = useState('');
  // Round 3 Bug-01 — placeholder names a real hub symbol (e.g. OrderController)
  // instead of the old always-wrong 订单模块 example. Fails soft: without a
  // client (tests) or on fetch errors the generic example stays.
  const [placeholder, setPlaceholder] = useState('给订单模块加 Excel 导出');
  useEffect(() => {
    if (!repo || !client || typeof client.radar !== 'function') return;
    let cancelled = false;
    client
      .radar(repo.id, '')
      .then((radar) => {
        const hub = radar.hubNodes?.[0]?.symbol;
        if (!cancelled && hub) setPlaceholder(`给${hub}加 Excel 导出`);
      })
      .catch(() => {
        // keep the generic fallback placeholder
      });
    return () => {
      cancelled = true;
    };
  }, [repo?.id, client]);
  // Explicit expand/collapse overrides; untracked cards default to
  // "latest open, history collapsed" so the newest answer reads first.
  const [openOverrides, setOpenOverrides] = useState<Record<string, boolean>>({});
  const { cards: allCards, running, submit, cancel } = session;
  // v1.4.x — the evolution workbench renders evolve cards only. Legacy incident
  // rows can still arrive from the server card stream (hydrate); the Web-side
  // incident composer was removed, so there is no view that would render them.
  const cards = allCards.filter((card): card is EvolutionCard => card.kind === 'evolve');

  const deliver = (target?: string) => {
    if (!repo || !intent.trim() || running) return;
    submit(intent.trim(), target);
    setIntent('');
  };

  /**
   * C7 / AC2 — retry re-delivers the same intent (and the pinned target, when
   * the card had one). The hook's run guard makes a second in-flight submit a
   * no-op even if the disabled state has not rendered yet.
   */
  const retry = (card: EvolutionCard) => {
    if (running) return;
    submit(card.intent, card.target);
  };

  // C7 / AC3 — leaving the evolution view (tab switch / route change) stops
  // the in-flight delivery. The card stays in its (repoId, commit) bucket as
  // `cancelled`, so coming back never shows a phantom running/complete run.
  useEffect(() => () => cancel(), [cancel]);

  if (!repo) {
    return (
      <div data-testid="evolution-empty" className="flex flex-1 items-center justify-center p-8">
        <p className="text-sm text-muted">选择一个仓库后输入演进意图。</p>
      </div>
    );
  }

  const latestCard = cards.length > 0 ? cards[cards.length - 1] : null;
  const streamingCard = running ? latestCard : null;
  const runningStageIndex = streamingCard
    ? STAGE_ORDER.findIndex((stage) => streamingCard.stages[stage] === 'running')
    : -1;

  return (
    <div data-testid="evolution-view" className="flex-1 overflow-y-auto px-5 py-4">
      <div className="mx-auto w-full max-w-[1080px] space-y-3">
        <header className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-ink">规范演进</h2>
            <p className="mt-0.5 text-xs text-muted">
              要方案：给改动意图，产出落地建议与风险清单；引擎只读，改动由你执行
            </p>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1">
            <span className="rounded-full border border-accent/30 bg-accent/10 px-2.5 py-1 text-micro font-medium text-accent">
              {cards.length > 0 ? `${cards.length} 张方案卡` : '方案流未开始'}
            </span>
            <span className="max-w-[240px] truncate text-micro text-muted">
              {repo.name}
              {repo.commit
                ? ` · @ ${repo.commit.replace(/\+dirty$/, '').slice(0, 7)}`
                : ''}
            </span>
          </div>
        </header>

        <section
          data-testid="evolve-intent-card"
          className="rounded-lg border border-line bg-surface px-4 py-3"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-xs font-semibold text-accent">演进意图</p>
              {latestCard ? (
                <p className="mt-1 truncate text-sm font-medium text-ink">
                  当前意图：{latestCard.intent}
                </p>
              ) : (
                <label className="mt-1.5 flex flex-col gap-1 text-xs text-muted">
                  {`演进意图(自然语言,如「${placeholder}」)`}
                  <textarea
                    data-testid="evolve-intent"
                    value={intent}
                    onChange={(e) => setIntent(e.target.value)}
                    rows={1}
                    className="min-h-8 w-full resize-none rounded-md border border-line bg-surface px-3 py-1.5 text-xs text-ink outline-none focus:border-accent"
                    placeholder={placeholder}
                  />
                </label>
              )}
              <details className="mt-2 text-xs">
                <summary className="cursor-pointer text-micro text-muted">使用说明</summary>
                <ScenarioGuide
                  steps={[
                    '① 输入重构意图（如：给订单模块加导出 / 废弃某 Controller）',
                    '② 引擎扫描代码惯例冲突，防止越界改动',
                    '③ 产出方案清单、死代码清单与风险 Checklist；引擎只读，改动由你执行'
                  ]}
                />
              </details>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {/* C7 / AC1 — an in-flight run must be stoppable without waiting
                  for the pipeline; stopping never fabricates a completed card. */}
              {running && (
                <button
                  type="button"
                  data-testid="evolve-cancel"
                  onClick={() => cancel()}
                  className="h-8 rounded-md border border-line bg-surface px-3 text-xs text-muted hover:border-warning hover:text-warning"
                >
                  停止
                </button>
              )}
              <button
                type="button"
                data-testid="evolve-run"
                onClick={() => deliver()}
                disabled={running || !intent.trim()}
                className="h-8 rounded-md bg-accent px-4 text-xs font-semibold text-on-accent hover:bg-accent/90 disabled:opacity-50"
              >
                {running ? '方案生成中…' : cards.length === 0 ? '开始生成方案' : '追加方案'}
              </button>
            </div>
          </div>
        </section>

        {latestCard && (
          <section
            data-testid="evolve-stage-bar"
            className="rounded-lg border border-line bg-surface px-4 py-2.5"
          >
            <ol className="flex items-center gap-2 text-xs">
              {STAGE_ORDER.map((stage, index) => {
                const state = latestCard.stages[stage];
                const done = state === 'done';
                const active = state === 'running';
                return (
                  <li key={stage} className="flex min-w-0 flex-1 items-center gap-2">
                    <span
                      className={`grid h-5 w-5 shrink-0 place-items-center rounded-full text-micro font-semibold ${
                        done
                          ? 'bg-accent text-on-accent'
                          : active
                            ? 'border border-accent bg-accent/10 text-accent'
                            : 'bg-subtle text-muted'
                      }`}
                    >
                      {done ? '✓' : index + 1}
                    </span>
                    <span className={`truncate ${done || active ? 'text-ink' : 'text-muted'}`}>
                      {STAGE_LABEL[stage]}
                    </span>
                    {index < STAGE_ORDER.length - 1 && (
                      <span className="ml-auto shrink-0 text-muted">→</span>
                    )}
                  </li>
                );
              })}
            </ol>
          </section>
        )}

        {/* Append-only plan stream — history collapsed, latest open. */}
        {cards.map((card, index) => {
          const isLatest = index === cards.length - 1;
          const expanded = openOverrides[card.id] ?? isLatest;
          return (
            <StreamCard
              key={card.id}
              card={card}
              expanded={expanded}
              onToggle={() => setOpenOverrides((prev) => ({ ...prev, [card.id]: !expanded }))}
              onResubmit={(target) => submit(card.intent, target)}
              onRetry={() => retry(card)}
              retrying={running}
              onNavigate={onNavigate}
            />
          );
        })}

        {/* Keep the layout honest while the latest delivery streams */}
        {running && runningStageIndex >= 0 && (
          <p className="text-xs text-muted" data-testid="evolve-progress">
            {STAGE_LABEL[STAGE_ORDER[runningStageIndex]]}…
          </p>
        )}

        {latestCard && (
          <section
            data-testid="evolve-followup"
            className="rounded-lg border border-line bg-surface px-4 py-3"
          >
            <div className="flex items-end gap-2">
              <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-muted">
                继续追问
                <textarea
                  data-testid="evolve-intent"
                  value={intent}
                  onChange={(e) => setIntent(e.target.value)}
                  rows={1}
                  className="min-h-8 w-full resize-none rounded-md border border-line bg-surface px-3 py-1.5 text-xs text-ink outline-none focus:border-accent"
                  placeholder="如:排查这次改动对调用方的影响"
                />
              </label>
              <button
                type="button"
                data-testid="evolve-followup-submit"
                onClick={() => deliver()}
                disabled={running || !intent.trim()}
                className="h-8 shrink-0 rounded-md bg-accent px-4 text-xs font-semibold text-on-accent hover:bg-accent/90 disabled:opacity-50"
              >
                追加新卡
              </button>
            </div>
            <p className="mt-1 text-micro text-muted">
              新卡片进入同一方案流，历史方案保持可回看。
            </p>
          </section>
        )}
      </div>
    </div>
  );
}
