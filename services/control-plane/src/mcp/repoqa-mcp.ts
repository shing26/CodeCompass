import path from 'node:path';
import fs from 'node:fs/promises';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { loadConfig, cockpitBaseUrl } from '../config';
import { openDb, ensureDefaultWorkspace, backupDb } from '../db';
import { maskSensitiveText } from '../engine/repoqa-masking';
import { MCP_OUTPUT_SCHEMAS } from './output-schemas';
import { EventBus } from '../events';
import { ServerLogger } from '../log-sink';
import type { Repo } from '../ingest/repoqa-repos';
import {
  RepoQARepos,
  deriveLocalRepoName,
  readRepoHeadSync,
  type RepoSymbol
} from '../ingest/repoqa-repos';
import { RepoQAWorker } from '../ingest/repoqa-worker';
import { resolveCallChain } from '../engine/repoqa-callchain';
import { buildDashboard } from '../engine/repoqa-dashboard';
import { buildTours } from '../engine/repoqa-tours';
import { matchConfigSymbols } from '../ingest/repoqa-config';
import { analyzeDiff } from '../engine/repoqa-diff';
import { extractSubgraphContext, type SubgraphContextResult } from '../engine/repoqa-graphrag';
import { runDiagnose } from '../diagnose-engine';
import { runBlastRadius } from '../blast-radius';
import { runDomainRadar } from '../domain-radar-engine';
import { runModuleEvolution, ConventionConflictError } from '../module-evolution-engine';
import { runScan } from '../scan-engine';
import { runConventionScan } from '../engine/repoqa-conventions';
import {
  cloneGitRepo,
  deriveCloneName,
  validateGitBranch,
  validateGitUrl
} from '../git-importer';
import { VERSION } from '../version';
import { buildVerificationReceipt } from './output-contract';

/**
 * Issue 20 — Model Context Protocol (MCP) server.
 *
 * Exposes the deterministic RepoQA analysis plane as MCP tools over stdio so
 * Agent clients (Claude, Codex, …) can query an indexed repository through the
 * standard JSON-RPC protocol:
 *
 *   codecompass_trace_call_chain(repoId, symbolOrMethod)
 *   codecompass_get_dashboard(repoId)
 *   codecompass_get_config_evidence(repoId, query?)
 *   codecompass_get_tours(repoId)
 *
 * All tools run against the same indexed SQLite evidence plane as the REST/SSE
 * workbench. Tool output keeps the Issue 06 invariant: configuration evidence
 * points to key locations (file:line) and never contains values.
 */

export const MCP_SERVER_NAME = 'codecompass';
// V30-11 (整理批): this sat as a hardcoded literal ('0.26.0') for four releases
// while every other version surface was bumped — the MCP handshake shipped a
// stale version to clients. Alias the single source (version.ts); the e2e gate
// now ratchets against a literal reappearing here.
export const MCP_SERVER_VERSION = VERSION;

/**
 * Issue 07(a) — the cross-tool orchestration string handed to clients at
 * initialize. Tool descriptions say what each tool does; none of them can say
 * in what ORDER to use the 17 tools, and the ADR-0016 async contract
 * (index_repo returns immediately, list_repos must be polled) lived only inside
 * index_repo's own description — an agent that started elsewhere never saw it.
 * Kept deliberately short: it is a prompt, not documentation.
 */
export const MCP_SERVER_INSTRUCTIONS = [
  'CodeCompass is a deterministic, zero-LLM code-fact layer over an indexed repository.',
  '',
  'Workflow order:',
  '1. list_repos first — never guess a repoId. If the repo is missing, call index_repo.',
  '2. index_repo returns { status: "indexing" } immediately (ADR-0016). It does NOT wait;',
  '   poll list_repos until that repoId reports "ready" or "error" before any other tool.',
  '3. scan to find where to start (orphans / hubs / oversized / deep chains), then',
  '   diagnose, trace_call_chain or reverse_deps to locate the exact code path.',
  '4. plan_evolution and get_conventions to draft a change plan on a located symbol.',
  '',
  'Boundaries: every tool is read-only except index_repo and remove_repo; the engine never',
  'edits your source. Static call edges are not runtime paths — treat BREAK/SUSPECT markers',
  'as facts about what static resolution could prove, and do not narrate around them.',
  'Facts only: file paths, line numbers and symbol names returned here are exact anchors.'
].join('\n');

/* ------------------------------------------------------------------ */
/* Stdout protocol guard                                               */
/* ------------------------------------------------------------------ */

let stdioGuardInstalled = false;

/**
 * v0.8.0 — last-line stdout purity guard. The codebase's own logs already go
 * through console.error, but third-party dependencies occasionally emit
 * progress via console.log/info/warn; on the stdio transport a single such
 * line corrupts the JSON-RPC handshake. Redirect the non-protocol console
 * methods to stderr once, before any dependency is exercised. Idempotent.
 */
export function installStdioProtocolGuard(): void {
  if (stdioGuardInstalled) return;
  stdioGuardInstalled = true;
  const toStderr = (...args: unknown[]) => console.error(...args);
  console.log = toStderr;
  console.info = toStderr;
  console.warn = toStderr;
}

/** Dependencies required to serve MCP tools (subset of the control-plane stack). */
export interface McpDeps {
  repoqa: RepoQARepos;
  worker: RepoQAWorker;
  /** Data root; remote clones land under `<dataDir>/clones/`. */
  dataDir: string;
  /**
   * Issue 12 (评估维 E-M12) — optional audit sink. Absent in unit tests on
   * purpose: no logger injected ⇒ no files written, tests stay hermetic.
   * `runMcpServer` constructs one from the data dir. Writes go through the
   * sink's own sanitize (maskSensitiveText + truncation), never a bespoke
   * serializer — the R1 masking invariant extends to this surface.
   */
  logger?: ServerLogger;
  /**
   * 票 03 — event bus shared with the worker. Absent in unit tests on purpose:
   * no bus ⇒ no progress notifications, tests stay hermetic. runMcpServer
   * injects the same instance the worker was built with.
   */
  eventBus?: EventBus;
}

/** Handlers shared by worker + MCP tests; JSON is the wire format for tool results. */
export interface McpToolHandlerArgs {
  repoId?: unknown;
  symbolOrMethod?: unknown;
  query?: unknown;
  base?: unknown;
  head?: unknown;
  repoPath?: unknown;
  maxTokens?: unknown;
  entrySymbol?: unknown;
  symptomDescription?: unknown;
  targetSymbol?: unknown;
  changeType?: unknown;
  intentType?: unknown;
  targetSymbolOrModule?: unknown;
  extensionGoal?: unknown;
  url?: unknown;
  localPath?: unknown;
  branch?: unknown;
  name?: unknown;
  nearPackages?: unknown;
}

/* ------------------------------------------------------------------ */
/* Tool metadata                                                       */
/* ------------------------------------------------------------------ */

export interface McpToolMeta {
  name: string;
  description: string;
  /** JSON Schema (rendered by the SDK from the zod shape) — used by tests. */
  inputSchema: { type: 'object'; properties: Record<string, { type: string; description?: string }>; required: string[] };
  /** Assigned once to every entry by the loop after MCP_TOOLS (票 01). */
  annotations?: McpToolAnnotations;
}

/**
 * 票 01 — protocol-level hints hosts use for their own permission UX. The tool
 * face stays frozen (ADR-0021): annotations change no signature, they only let
 * hosts infer what the install-time autoApprove lists previously hand-coded.
 */
export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
}

/**
 * 票 02 — recoverable failures travel as isError results with a
 * machine-readable payload (code + hint). Honest baseline: the SDK ALREADY
 * converts any thrown handler error into a bare-text isError result, so this
 * is an additive classification layer — agents can now branch on `code` —
 * not a move from protocol error to isError. Non-McpToolError failures keep
 * the SDK's bare-text default.
 */
export type McpToolErrorCode =
  | 'invalid_argument'
  | 'repo_not_found'
  | 'repo_not_ready'
  | 'symbol_not_found';

export class McpToolError extends Error {
  readonly code: McpToolErrorCode;
  readonly hint?: string;

  constructor(code: McpToolErrorCode, message: string, hint?: string) {
    super(message);
    this.name = 'McpToolError';
    this.code = code;
    this.hint = hint;
  }
}

/**
 * 票 03 — the slice of the SDK's RequestHandlerExtra this server consumes.
 * Kept structural (not the SDK type) so handlers stay unit-testable without
 * constructing a protocol request; registerPlain forwards the real object.
 */
export interface McpToolExtra {
  _meta?: { progressToken?: unknown };
  sendNotification?: (notification: { method: string; params?: unknown }) => Promise<void>;
  signal?: AbortSignal;
}

export const MCP_TOOLS: McpToolMeta[] = [
  {
    name: 'codecompass_list_repos',
    description:
      'List every indexed repo with its id, display name, status and file count. ' +
      'Use this first instead of guessing a repo id.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: []
    }
  },
  {
    name: 'codecompass_trace_call_chain',
    description:
      'Resolve the static call chain starting from a method/route/service/class name in an indexed repo. ' +
      'Returns ordered hops (file, method, line, lineEnd, callLine) plus break markers when static resolution stops.',
    inputSchema: {
      type: 'object',
      properties: {
        repoId: { type: 'string', description: 'Repo id or name (from codecompass_list_repos, GET /api/repos)' },
        symbolOrMethod: { type: 'string', description: 'Start symbol, e.g. "listOrders" or "OrdersController"' }
      },
      required: ['repoId', 'symbolOrMethod']
    }
  },
  {
    name: 'codecompass_get_dashboard',
    description:
      'Aggregate the repo cockpit: tech stack / dependency categories, config key topology (never values), ' +
      'scale counts (routes, services, methods…) and top @RestController call chains. One call replaces ' +
      'walking the tree yourself — spend the saved context on reading the files that matter.',
    inputSchema: {
      type: 'object',
      properties: {
        repoId: { type: 'string', description: 'Repo id or name' }
      },
      required: ['repoId']
    }
  },
  {
    name: 'codecompass_get_config_evidence',
    description:
      'Find configuration key evidence (YAML/properties/pom dependency keys) matching a natural-language query. ' +
      'Returns key paths with file:line locations only — values are never indexed or exposed.',
    inputSchema: {
      type: 'object',
      properties: {
        repoId: { type: 'string', description: 'Repo id or name' },
        query: { type: 'string', description: 'Natural-language query, e.g. "数据库连接" or "datasource"' }
      },
      required: ['repoId']
    }
  },
  {
    name: 'codecompass_get_tours',
    description:
      'List the deterministic onboarding tours for a repo: auth-chain, main-flow and error-handling, ' +
      'each with ordered source steps and a Mermaid flowchart.',
    inputSchema: {
      type: 'object',
      properties: {
        repoId: { type: 'string', description: 'Repo id or name' }
      },
      required: ['repoId']
    }
  },
  {
    name: 'codecompass_reverse_deps',
    description:
      'Find which methods call a target method/route/class (who-uses). Returns deterministic callers ' +
      'with file, method, line and call-site line, sorted by source location.',
    inputSchema: {
      type: 'object',
      properties: {
        repoId: { type: 'string', description: 'Repo id or name' },
        symbolOrMethod: { type: 'string', description: 'Target symbol, e.g. "findOrders"' }
      },
      required: ['repoId', 'symbolOrMethod']
    }
  },
  {
    name: 'codecompass_get_pr_impact',
    description:
      'Analyze a base→head PR in a local git repo and return the deterministic architecture impact: ' +
      'changed Java symbols, affected @RestController APIs, config key changes, uncovered methods and Mermaid graph. ' +
      'Reads git objects only; configuration values are never included.',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Local git repository directory to analyze' },
        base: { type: 'string', description: 'Base git ref (branch, tag or commit)' },
        head: { type: 'string', description: 'Head git ref (branch, tag or commit)' }
      },
      required: ['repoPath', 'base', 'head']
    }
  },
  {
    name: 'codecompass_get_subgraph_context',
    description:
      'Extract a deterministic Graph RAG subgraph around a resolved start symbol: 1-hop callers, ' +
      '1-3 hop callees, class skeletons, token pruning and 13-pattern credential masking. ' +
      'Returns agent-ready Markdown with code:// source anchors.',
    inputSchema: {
      type: 'object',
      properties: {
        repoId: { type: 'string', description: 'Repo id or name' },
        query: { type: 'string', description: 'Start symbol or natural-language phrase, e.g. "listOrders"' },
        maxTokens: { type: 'number', description: 'Optional soft output budget in estimated tokens (default 6000)' }
      },
      required: ['repoId', 'query']
    }
  },
  {
    name: 'codecompass_domain_radar',
    description:
      'Domain panorama over the symbol graph (deterministic, zero-LLM): hub nodes by degree and ' +
      'deterministic PageRank (damping 0.85, sink mass redistributed), top external APIs, the ' +
      'persistence layer, and — with a natural-language query — the top-3 anchor symbols blended ' +
      'from identifier fuzzy matching, doc-chunk evidence and graph rank. Matching is keyword/' +
      'substring over indexed chunks — no embeddings, no semantic retrieval (ADR-0002). Chunk ' +
      'language coverage: .md/readme* (structured by heading), *.java Javadoc, TS/TSX/JS/PY ' +
      'comments and docstrings; Go is not covered (v1.1 spec §1.3 trigger line).',
    inputSchema: {
      type: 'object',
      properties: {
        repoId: { type: 'string', description: 'Repo id or name' },
        query: { type: 'string', description: 'Optional intent phrase, e.g. "用户点赞" or "like"' }
      },
      required: ['repoId']
    }
  },
  {
    name: 'codecompass_module_evolution',
    description:
      '[Deprecated: Superseded by codecompass_plan_evolution] ' +
      'Module evolution planning (deterministic, zero-LLM). DEPRECATE: clusters a module, computes ' +
      'external references, cascades orphaned public code with a fixed-point scan and emits a ' +
      'teardown checklist. EXTEND: locates the attach point, surfaces declaration-level transaction ' +
      'boundaries (method/class/interface) and emits a decoupling pattern with code scaffolds. ' +
      'Patches are never produced here (ADR-0006). Behavior is unchanged for backward compat; ' +
      'new integrations should call codecompass_plan_evolution (structured convention-conflict ' +
      'payload + the convention profile as a first-class tool).',
    inputSchema: {
      type: 'object',
      properties: {
        repoId: { type: 'string', description: 'Repo id or name' },
        intentType: { type: 'string', description: 'DEPRECATE | EXTEND' },
        targetSymbolOrModule: {
          type: 'string',
          description: 'Module name/directory for DEPRECATE; main-flow symbol for EXTEND'
        },
        extensionGoal: { type: 'string', description: 'Optional free-text goal for EXTEND' }
      },
      required: ['repoId', 'intentType', 'targetSymbolOrModule']
    }
  },
  {
    name: 'codecompass_diagnose',
    description:
      'Cross-stack root-cause traversal (deterministic, zero-LLM): frontend components → HTTP router → ' +
      'service → data mapper. Every hop is a statically bound graph edge; unresolvable hops are reported ' +
      'BROKEN with the deterministic reason. Entry is a method name or "METHOD /route/path". ' +
      'Returns a layer-annotated chain, a root-cause summary and a cockpit deep link.',
    inputSchema: {
      type: 'object',
      properties: {
        repoId: { type: 'string', description: 'Repo id or name' },
        entrySymbol: { type: 'string', description: 'Entry symbol, e.g. "handleLike" or "POST /api/v1/posts/:id/like"' },
        symptomDescription: { type: 'string', description: 'Optional free-text symptom carried into the report' }
      },
      required: ['repoId', 'entrySymbol']
    }
  },
  {
    name: 'codecompass_refactor_plan',
    description:
      'Blast-radius refactor planning (deterministic, zero-LLM): recursively aggregates direct/indirect ' +
      'callers of a target symbol, lifts impacted API routes and bridged frontend components, scores risk ' +
      'HIGH/MEDIUM/LOW and emits migration steps plus a cockpit deep link.',
    inputSchema: {
      type: 'object',
      properties: {
        repoId: { type: 'string', description: 'Repo id or name' },
        targetSymbol: { type: 'string', description: 'Target symbol, e.g. "PostService.deletePost" or "deletePost"' },
        changeType: {
          type: 'string',
          description: 'One of SIGNATURE_CHANGE | REMOVAL | LOGIC_REFACTOR'
        }
      },
      required: ['repoId', 'targetSymbol', 'changeType']
    }
  },
  {
    name: 'codecompass_index_repo',
    description:
      'Clone and index a git repository (by URL) or add a local directory, then make ' +
      'it available to all other codecompass tools. ASYNCHRONOUS (ADR-0016): returns ' +
      '{repoId, status: "indexing"} immediately once the repo row exists — the AST ' +
      'index runs in the background. Poll codecompass_list_repos until this repoId ' +
      'reports status "ready" or "error" (error carries the root-cause summary); ' +
      'then pass the repoId to the other tools. Synchronous failures (invalid URL, ' +
      'unreachable remote, missing local path) throw immediately and create no repo ' +
      'record. The clone phase (≤60s) runs before the first return.',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Git repository URL (https://github.com/org/repo.git) — mutually exclusive with localPath'
        },
        localPath: {
          type: 'string',
          description: 'Local directory path — mutually exclusive with url'
        },
        branch: {
          type: 'string',
          description: 'Optional git branch or tag (default: the remote default branch)'
        },
        name: {
          type: 'string',
          description: 'Optional display name (default: derived from the URL or directory basename)'
        }
      },
      required: []
    }
  },
  {
    name: 'codecompass_remove_repo',
    description:
      'Remove a repo from the CodeCompass index: deletes its catalog row and all ' +
      'indexed data (symbols, chunks, files, events). Source files and any cloned ' +
      'directory on disk are intentionally kept — re-index the same path later with ' +
      'codecompass_index_repo. Refuses while the repo is still indexing; poll ' +
      'codecompass_list_repos until ready/error first.',
    inputSchema: {
      type: 'object',
      properties: {
        repoId: { type: 'string', description: 'Repo id or name (from codecompass_list_repos)' }
      },
      required: ['repoId']
    }
  },
  {
    name: 'codecompass_scan',
    description:
      'Candidate Scan — proactive "what should I touch in this repo?" (deterministic, ' +
      'zero-LLM). Returns five buckets with file:line anchors: orphanedPublic (zero ' +
      'static callers among CALLABLE symbols — types and interface members are out of ' +
      'scope by ADR-0018 and counted in census.excluded; candidates flagged testOnly ' +
      'have callers only in tests — verify reflectively-invoked code first), hubs (highest ' +
      'PageRank, run refactor_plan before touching), oversized (methods ≥150 lines), ' +
      'deepChains (longest entry flows — run diagnose on them), oversizedFiles ' +
      '(file-level debt hotspots). Each bucket carries the deterministic next tool ' +
      'to run. Use this when you know a repo is indexed but do not know where to ' +
      'start — one call replaces reading dozens of files just to locate the ' +
      'interesting ones, saving your context window for the files that matter.',
    inputSchema: {
      type: 'object',
      properties: {
        repoId: { type: 'string', description: 'Repo id or name (from codecompass_list_repos)' }
      },
      required: ['repoId']
    }
  },
  {
    name: 'codecompass_get_conventions',
    description:
      'Convention profile of the indexed tree (deterministic, zero-LLM, sub-second sync — ' +
      'ADR-0016 budget). Five-axis AST sniff (return_wrapping / interface_impl_style / di_style / ' +
      'naming / async_pattern): per-axis verdict + coverage + file:line anchors, neighbor-first ' +
      'arbitration (targetSymbol package or explicit nearPackages win over the global vote). ' +
      'Anchors are physically validated against the raw files; a supported axis that loses all ' +
      'its anchors degrades to unsupported. Same scan the Web evolution workbench consumes ' +
      '(dual-surface parity). Call this before codecompass_plan_evolution to draft intents ' +
      'that pass the STRICT gates.',
    inputSchema: {
      type: 'object',
      properties: {
        repoId: { type: 'string', description: 'Repo id or name (from codecompass_list_repos)' },
        targetSymbol: {
          type: 'string',
          description: 'Optional placement target ("OrderService" or "OrderService.find"); its package becomes the arbitration neighborhood'
        },
        nearPackages: {
          type: 'string',
          description: 'Optional dotted package names (comma-separated) overriding the neighborhood; the first entry wins'
        }
      },
      required: ['repoId']
    }
  },
  {
    name: 'codecompass_plan_evolution',
    description:
      'Deterministic evolution plan for an explicit intent (zero-LLM; NLU stays host-side — ' +
      'resolve the user text into these physical parameters yourself). EXTEND: locates the ' +
      'attach point, returns placement candidates, declaration-level transaction boundaries, ' +
      'decoupling pattern with scaffolds and a convention profile. DEPRECATE: clusters the ' +
      'module and cascades orphaned public code (fixed-point) into a teardown checklist. ' +
      'An intent that fights a STRICT convention axis (or an injection point already on a ' +
      'bean-field cycle) fails closed with a structured payload: ' +
      '{error, conventionConflict:{axis, verdict, coverage, anchors, suggestion}} — identical ' +
      'shape to the Web workbench (dual-surface parity); never a bare exception. ' +
      'Sync and bounded (pure AST over the in-memory graph; well under the 5s ADR-0016 ' +
      'budget — if it ever exceeds 5s that is an engine-bug, not a reason to go async). ' +
      'Supersedes codecompass_module_evolution (same engine, structured conflicts, ' +
      'conventions as a first-class output).',
    inputSchema: {
      type: 'object',
      properties: {
        repoId: { type: 'string', description: 'Repo id or name (from codecompass_list_repos)' },
        intentType: { type: 'string', description: 'EXTEND | DEPRECATE' },
        targetSymbolOrModule: {
          type: 'string',
          description: 'Module name/directory for DEPRECATE; main-flow symbol (class or Class.method) for EXTEND'
        },
        extensionGoal: {
          type: 'string',
          description: 'Optional physical goal text for EXTEND (e.g. "record extension metrics"); wording is checked against STRICT axes'
        },
        nearPackages: {
          type: 'string',
          description: 'Optional dotted package names (comma-separated) for the convention neighborhood'
        }
      },
      required: ['repoId', 'intentType', 'targetSymbolOrModule']
    }
  },
];

/* 票 01 — everything indexes/reads the evidence plane except two write-side
 * tools. remove_repo cascades index data away (the install autoApprove list
 * already excludes it for the same reason); index_repo re-indexes the same
 * path on repeat calls, so it is not idempotent.
 * AGING RULE: this default means a FUTURE write-side tool added to MCP_TOOLS
 * will silently advertise readOnlyHint unless it is named here. Adding a
 * tool therefore requires editing this loop AND the e2e tool-name ratchet —
 * neither may be skipped. */
for (const meta of MCP_TOOLS) {
  meta.annotations =
    meta.name === 'codecompass_remove_repo'
      ? { destructiveHint: true }
      : meta.name === 'codecompass_index_repo'
        ? { idempotentHint: false }
        : { readOnlyHint: true };
}

/* ------------------------------------------------------------------ */
/* Pure tool handlers (deterministic, unit-testable)                   */
/* ------------------------------------------------------------------ */

/** Resolve a repo from an id or, as a convenience for agents, its display name. */
export function resolveMcpRepo(deps: McpDeps, repoId?: unknown): Repo {
  const raw = String(repoId ?? '').trim();
  if (!raw) throw new McpToolError('invalid_argument', 'repoId is required', 'Pass the repoId from codecompass_list_repos.');
  const byId = deps.repoqa.getRepo(raw);
  if (byId) return byId;
  const byName = deps.repoqa.listRepos().find((repo) => repo.name === raw);
  if (byName) return byName;
  throw new McpToolError(
    'repo_not_found',
    `Repo not found: ${raw}`,
    'Call codecompass_list_repos to see indexed repos, or codecompass_index_repo to import one.'
  );
}

/**
 * v1.6.1 票 01（评审 L3）— verification 回执的仓库根只能来自两处：
 * ① 工具输入里的 `repoId`（经 resolveMcpRepo 解析成 repo.localPath）；
 * ② `codecompass_get_pr_impact` 的 `repoPath`——它是**唯一**声明了该参数的工具。
 *
 * 此前对所有工具都接受 `repoPath` 兜底：任意调用方塞一个路径就能改写锚点校验的基准，
 * 等于替调用方猜仓库。其余工具拿到同名参数一律忽略（回执退 UNCHECKED，不静默换基准）。
 */
export function receiptRootFromRepoPath(
  tool: string,
  args: McpToolHandlerArgs
): string | undefined {
  if (tool !== 'codecompass_get_pr_impact') return undefined;
  const repoPath = (args as { repoPath?: unknown }).repoPath;
  if (typeof repoPath !== 'string' || !repoPath.trim()) return undefined;
  return path.resolve(repoPath);
}

function requireReady(repo: Repo): Repo {
  if (repo.status !== 'ready') {
    throw new McpToolError(
      'repo_not_ready',
      `Repo "${repo.name}" is not ready (status=${repo.status})`,
      'Poll codecompass_list_repos until status is ready or error (ADR-0016 async contract).'
    );
  }
  return repo;
}

export function mcpListRepos(deps: McpDeps): {
  repos: Array<{
    id: string;
    name: string;
    status: Repo['status'];
    fileCount: number;
    symbolCount: number;
    localPath: string;
    /** Root-cause summary when status === 'error' (v0.18 observability). */
    error?: string;
  }>;
} {
  return {
    repos: deps.repoqa.listRepos().map((repo) => ({
      id: repo.id,
      name: repo.name,
      status: repo.status,
      fileCount: repo.fileCount,
      symbolCount: repo.symbolCount,
      localPath: repo.localPath,
      // ADR-0003: error summaries carry raw exception text (git stderr, paths);
      // they pass the sensitive-info filter before leaving the process.
      ...(repo.error ? { error: maskSensitiveText(repo.error) } : {})
    }))
  };
}

export function mcpTraceCallChain(
  deps: McpDeps,
  args: McpToolHandlerArgs
): Array<{
  file: string;
  method: string;
  line: number | null;
  lineEnd: number | null;
  callLine: number | null;
  break: boolean;
  reason: string | null;
}> {
  const repo = requireReady(resolveMcpRepo(deps, args.repoId));
  const symbolOrMethod = String(args.symbolOrMethod ?? '').trim();
  if (!symbolOrMethod) throw new McpToolError('invalid_argument', 'symbolOrMethod is required', 'Pass an exact method/class name, e.g. "listOrders".');
  const start = deps.worker.findStartSymbolForQuery(repo.id, symbolOrMethod);
  if (!start) {
    throw new McpToolError(
      'symbol_not_found',
      `Start symbol not found: ${symbolOrMethod}`,
      'Names are exact identifiers; use codecompass_scan or codecompass_get_dashboard to find the exact symbol name.'
    );
  }
  const graph = deps.worker.getSymbolGraph(repo.id);
  const trace = resolveCallChain(graph.symbols, start, 4, graph.index);
  return trace.map((hop) => ({
    file: hop.file,
    method: hop.method,
    line: hop.line ?? null,
    lineEnd: hop.lineEnd ?? null,
    callLine: hop.callLine ?? null,
    break: hop.break === true,
    reason: hop.reason ?? null
  }));
}

export function mcpGetDashboard(deps: McpDeps, args: McpToolHandlerArgs): Record<string, unknown> {
  const repo = requireReady(resolveMcpRepo(deps, args.repoId));
  const { symbols } = deps.worker.getSymbolGraph(repo.id);
  return buildDashboard({ repoId: repo.id, repoName: repo.name, symbols }) as unknown as Record<string, unknown>;
}

export function mcpGetConfigEvidence(
  deps: McpDeps,
  args: McpToolHandlerArgs
): {
  repoId: string;
  matchedKeys: Array<{ key: string; file: string; line: number }>;
  totalMatched: number;
  note: string;
} {
  const repo = requireReady(resolveMcpRepo(deps, args.repoId));
  const configs = deps.repoqa
    .listSymbols(repo.id)
    .filter((symbol) => symbol.kind === 'config' || symbol.kind === 'dependency');
  const query = String(args.query ?? '').trim();
  const matched = query ? matchConfigSymbols(query, configs) : configs;
  return {
    repoId: repo.id,
    matchedKeys: matched.slice(0, 50).map((symbol) => ({
      key: symbol.name,
      file: symbol.filePath,
      line: symbol.lineStart ?? 1
    })),
    totalMatched: matched.length,
    note: 'Values are never indexed by design; evidence points to file:line locations only.'
  };
}

export function mcpGetTours(deps: McpDeps, args: McpToolHandlerArgs): Record<string, unknown> {
  const repo = requireReady(resolveMcpRepo(deps, args.repoId));
  const { symbols } = deps.worker.getSymbolGraph(repo.id);
  // Honest degradation (v0.18): empty-step shells would mislead agents, so tours
  // with no steps are dropped and the boundary is explained instead. Mirror the
  // HTTP layer's filtering (http.ts GET /tours).
  //
  // Issue 17 — the boundary is no longer "Java only": `auth-chain` is also built
  // for a TS/JS repo's middleware registrations (`app.use(name)`) and `main-flow`
  // for its mount chain (the module that renders the root component), so the note
  // names what is actually missing per repo shape rather than claiming the feature
  // is Java-only.
  const tours = buildTours({ repoId: repo.id, repoName: repo.name, symbols }).filter(
    (tour) => tour.steps.length > 0
  );
  const note =
    tours.length === 0
      ? 'No entry patterns detected in this repo: auth-chain needs a servlet filter/interceptor (Java) or a named middleware registration (`app.use(fn)`, TS/JS), main-flow needs a REST route method or a module that renders a root component, error-handling needs a @RestControllerAdvice class. Nothing matched, so no tour is reported rather than an empty shell.'
      : undefined;
  return { tours, ...(note ? { note } : {}) } as unknown as Record<string, unknown>;
}

export function mcpReverseDeps(
  deps: McpDeps,
  args: McpToolHandlerArgs
): {
  repoId: string;
  target: { name: string; file: string; line: number };
  callers: Array<{ file: string; method: string; line: number; callLine: number | null }>;
  count: number;
  fallback: boolean;
} {
  const repo = requireReady(resolveMcpRepo(deps, args.repoId));
  return deps.worker.reverseDeps(repo.id, String(args.symbolOrMethod ?? ''));
}

async function realpathOrResolve(candidate: string): Promise<string> {
  try {
    return await fs.realpath(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

/** PR impact only runs against local paths already owned by an indexed repo. */
export async function isTrustedRepoPath(deps: McpDeps, repoPath: string): Promise<boolean> {
  const target = await realpathOrResolve(repoPath);
  const roots = await Promise.all(
    deps.repoqa.listRepos().map((repo) => realpathOrResolve(repo.localPath))
  );
  return roots.some((root) => {
    const relative = path.relative(root, target);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  });
}

export async function mcpGetPrImpact(deps: McpDeps, args: McpToolHandlerArgs): Promise<Record<string, unknown>> {
  const repoPath = String(args.repoPath ?? '').trim();
  const base = String(args.base ?? '').trim();
  const head = String(args.head ?? '').trim();
  if (!repoPath || !base || !head) {
    throw new McpToolError('invalid_argument', 'repoPath, base and head are required', 'Pass a local git directory inside an indexed repo plus two git refs.');
  }
  if (!(await isTrustedRepoPath(deps, repoPath))) {
    throw new McpToolError(
      'invalid_argument',
      'repoPath is outside the indexed repos; import the repository first',
      'Call codecompass_index_repo with this directory as localPath first.'
    );
  }
  return (await analyzeDiff({ repoPath, base, head })) as unknown as Record<string, unknown>;
}

export async function mcpGetSubgraphContext(
  deps: McpDeps,
  args: McpToolHandlerArgs
): Promise<{ context: SubgraphContextResult }> {
  const repo = requireReady(resolveMcpRepo(deps, args.repoId));
  const query = String(args.query ?? '').trim();
  if (!query) throw new McpToolError('invalid_argument', 'query is required', 'Pass a start symbol or a phrase containing one, e.g. "listOrders".');

  let maxTokens: number | undefined;
  if (args.maxTokens !== undefined) {
    const parsed = Number(args.maxTokens);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100_000) {
      throw new McpToolError('invalid_argument', 'maxTokens must be a positive integer (1..100000)');
    }
    maxTokens = parsed;
  }

  const graph = deps.worker.getSymbolGraph(repo.id);
  const resolution = deps.worker.resolveStartSymbolForQuery(repo.id, query);
  if (!resolution) {
    throw new McpToolError(
      'symbol_not_found',
      `Start symbol not found: ${query}`,
      'Names are exact identifiers; use codecompass_scan or codecompass_get_dashboard to find the exact symbol name.'
    );
  }
  const context = await extractSubgraphContext(graph.symbols, resolution.symbol, {
    root: repo.localPath,
    index: graph.index,
    ...(maxTokens === undefined ? {} : { maxTokens })
  });
  return { context };
}

/** v0.9.0 — deterministic domain panorama (hubs, top APIs, intent anchors). */
export function mcpDomainRadar(deps: McpDeps, args: McpToolHandlerArgs): Record<string, unknown> {
  const repo = requireReady(resolveMcpRepo(deps, args.repoId));
  const graph = deps.worker.getSymbolGraph(repo.id);
  const query = args.query === undefined ? undefined : String(args.query ?? '').trim();
  // Chunk LIKE hits bridge Chinese/colloquial intents to symbol-bearing files.
  const chunkHitFiles = query
    ? deps.repoqa
        .searchChunks(repo.id, query)
        .map((chunk) => chunk.filePath)
        .filter((file): file is string => Boolean(file))
    : undefined;
  return runDomainRadar({
    repoId: repo.id,
    ...(query ? { query } : {}),
    symbols: graph.symbols,
    index: graph.index,
    ...(chunkHitFiles ? { chunkHitFiles } : {})
  }) as unknown as Record<string, unknown>;
}

/** v0.9.0 — deterministic module evolution planning (deprecate / extend). */
export function mcpModuleEvolution(deps: McpDeps, args: McpToolHandlerArgs): Record<string, unknown> {
  const repo = requireReady(resolveMcpRepo(deps, args.repoId));
  const graph = deps.worker.getSymbolGraph(repo.id);
  const intentType = String(args.intentType ?? 'DEPRECATE') as 'DEPRECATE' | 'EXTEND';
  // V27-22: cockpit base via the shared rule (display host follows bind
  // host) — the old hardcoded `http://localhost` dead-linked whenever the
  // server was escaped to a LAN interface via MHW_CP_HOST.
  const baseUrl = cockpitBaseUrl();
  try {
    return runModuleEvolution({
      repoId: repo.id,
      intentType,
      targetSymbolOrModule: String(args.targetSymbolOrModule ?? ''),
      ...(args.extensionGoal === undefined ? {} : { extensionGoal: String(args.extensionGoal) }),
      ...(nearPackagesFrom(args) ? { nearPackages: nearPackagesFrom(args) } : {}),
      symbols: graph.symbols,
      index: graph.index,
      baseUrl,
      // ADR-0010: `unversioned` is the honest fallback when no commit is known.
      commit: repo.commit ?? 'unversioned'
    }) as unknown as Record<string, unknown>;
  } catch (error) {
    // Ticket 25.2 (dual-surface parity fix): a STRICT-axis collision or a
    // bean-field cycle is a planned outcome — return the same structured
    // payload the Web workbench streams instead of a bare exception string.
    if (error instanceof ConventionConflictError) {
      return { error: error.message, conventionConflict: error.conflict };
    }
    throw error;
  }
}

/** v0.8.0 — deterministic cross-stack root-cause traversal. */
export function mcpDiagnose(deps: McpDeps, args: McpToolHandlerArgs): Record<string, unknown> {
  const repo = requireReady(resolveMcpRepo(deps, args.repoId));
  const graph = deps.worker.getSymbolGraph(repo.id);
  // Deep links must honor the actually-bound control-plane port, not a guess.
  // V27-22: cockpit base via the shared rule (display host follows bind
  // host) — the old hardcoded `http://localhost` dead-linked whenever the
  // server was escaped to a LAN interface via MHW_CP_HOST.
  const baseUrl = cockpitBaseUrl();
  return runDiagnose({
    repoId: repo.id,
    entrySymbol: String(args.entrySymbol ?? ''),
    ...(args.symptomDescription === undefined
      ? {}
      : { symptomDescription: String(args.symptomDescription) }),
    symbols: graph.symbols,
    index: graph.index,
    baseUrl,
    snippetRoot: repo.localPath
  }) as unknown as Record<string, unknown>;
}

/** v0.8.0 — deterministic blast-radius refactor planning. */
export function mcpRefactorPlan(deps: McpDeps, args: McpToolHandlerArgs): Record<string, unknown> {
  const repo = requireReady(resolveMcpRepo(deps, args.repoId));
  const graph = deps.worker.getSymbolGraph(repo.id);
  // V27-22: cockpit base via the shared rule (display host follows bind
  // host) — the old hardcoded `http://localhost` dead-linked whenever the
  // server was escaped to a LAN interface via MHW_CP_HOST.
  const baseUrl = cockpitBaseUrl();
  return runBlastRadius({
    repoId: repo.id,
    targetSymbol: String(args.targetSymbol ?? ''),
    changeType: String(args.changeType ?? 'SIGNATURE_CHANGE') as
      | 'SIGNATURE_CHANGE'
      | 'REMOVAL'
      | 'LOGIC_REFACTOR',
    symbols: graph.symbols,
    index: graph.index,
    baseUrl
  }) as unknown as Record<string, unknown>;
}

/** Ticket 25.2 — accept nearPackages as a comma-separated string or a JSON array. */
function nearPackagesFrom(args: McpToolHandlerArgs): string[] | undefined {
  const list = Array.isArray(args.nearPackages)
    ? args.nearPackages.map((entry) => String(entry).trim())
    : typeof args.nearPackages === 'string'
      ? args.nearPackages.split(',')
      : [];
  const cleaned = list.map((entry) => entry.trim()).filter(Boolean);
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Ticket 25.2 — the convention profile as a first-class MCP tool
 * (dual-surface parity: same engine output the Web /evolve workbench
 * renders, anchors physically validated). Sync and bounded: pure AST over
 * the in-memory graph, well inside the ADR-0016 5s sync budget.
 */
export async function mcpGetConventions(
  deps: McpDeps,
  args: McpToolHandlerArgs
): Promise<Record<string, unknown>> {
  const repo = requireReady(resolveMcpRepo(deps, args.repoId));
  const targetSymbol = typeof args.targetSymbol === 'string' ? args.targetSymbol.trim() : '';
  const nearPackages = nearPackagesFrom(args);
  const profile = await deps.worker.runConventionScan({
    repoId: repo.id,
    ...(targetSymbol ? { targetSymbol } : {}),
    ...(nearPackages ? { nearPackages } : {})
  });
  return profile as unknown as Record<string, unknown>;
}

/**
 * Ticket 25.2 — deterministic EXTEND/DEPRECATE evolution plan over explicit
 * physical parameters (NLU stays host-side). STRICT conflicts come back as
 * the structured {error, conventionConflict} payload (dual-surface parity),
 * and the whole plan stays synchronous inside the ADR-0016 5s budget.
 */
export function mcpPlanEvolution(deps: McpDeps, args: McpToolHandlerArgs): Record<string, unknown> {
  const repo = requireReady(resolveMcpRepo(deps, args.repoId));
  const graph = deps.worker.getSymbolGraph(repo.id);
  const intentType = String(args.intentType ?? '');
  if (intentType !== 'EXTEND' && intentType !== 'DEPRECATE') {
    throw new McpToolError('invalid_argument', 'intentType must be EXTEND or DEPRECATE');
  }
  // V27-22: cockpit base via the shared rule (display host follows bind
  // host) — the old hardcoded `http://localhost` dead-linked whenever the
  // server was escaped to a LAN interface via MHW_CP_HOST.
  const baseUrl = cockpitBaseUrl();
  try {
    return runModuleEvolution({
      repoId: repo.id,
      intentType: intentType as 'DEPRECATE' | 'EXTEND',
      targetSymbolOrModule: String(args.targetSymbolOrModule ?? ''),
      ...(args.extensionGoal === undefined || String(args.extensionGoal).trim() === ''
        ? {}
        : { extensionGoal: String(args.extensionGoal) }),
      ...(nearPackagesFrom(args) ? { nearPackages: nearPackagesFrom(args) } : {}),
      symbols: graph.symbols,
      index: graph.index,
      baseUrl,
      // ADR-0010: `unversioned` is the honest fallback when no commit is known.
      commit: repo.commit ?? 'unversioned'
    }) as unknown as Record<string, unknown>;
  } catch (error) {
    // Same structured contract as the Web worker (repoqa.evolve.error):
    // {error, conventionConflict:{axis, verdict, coverage, anchors, suggestion}}.
    if (error instanceof ConventionConflictError) {
      return { error: error.message, conventionConflict: error.conflict };
    }
    throw error;
  }
}

/**
 * 票 03 — best-effort progress forwarding. While the client asked for a
 * progressToken, worker `repoqa.index.progress` events for this repo are
 * re-emitted as notifications/progress. Honest boundary: index_repo answers
 * before indexing finishes, so these notifications arrive after the response
 * and some clients drop them — the ADR-0016 polling contract stays the
 * authority; this channel is additive and can never fail the call.
 */
export function forwardIndexProgress(
  deps: McpDeps,
  extra: McpToolExtra | undefined,
  repoId: string,
  indexing: Promise<unknown>
): void {
  const token = extra?._meta?.progressToken;
  if (!deps.eventBus || token === undefined || !extra?.sendNotification) return;
  const progressToken = token;
  const sendNotification = extra.sendNotification;
  const send = (progress: number, message: string): void => {
    if (extra.signal?.aborted) return;
    void sendNotification({
      method: 'notifications/progress',
      params: { progressToken, progress, total: 100, message }
    }).catch(() => {
      // Best-effort by design: a dropped notification must not fail the call.
    });
  };
  const detach = deps.eventBus.on((event) => {
    if (event.type !== 'repoqa.index.progress') return;
    const payload = event.payload as {
      repoId?: string;
      percent?: number;
      phaseLabel?: string;
      detail?: string;
    };
    if (payload.repoId !== repoId) return;
    const message = [payload.phaseLabel, payload.detail].filter(Boolean).join(' — ');
    send(payload.percent ?? 0, message || 'indexing');
  });
  void indexing.finally(() => {
    detach();
    send(100, 'indexing settled — poll codecompass_list_repos for the result');
  });
}

/**
 * v0.18.0 — index a new repo from a local path or git URL, asynchronously.
 *
 * ADR-0016: MCP long operations return immediately. The synchronous portion of
 * this handler is bounded and fail-fast: URL/branch validation, the (≤60s)
 * shallow clone, and — for localPath — an existence/readability pre-check.
 * Any failure there throws before a repo row is ever created, so a failed
 * start never leaves zombie records. Once the row exists it is marked
 * `indexing` and the AST index itself runs fire-and-forget; agents observe
 * progress via `codecompass_list_repos` (status: indexing → ready | error,
 * with the error summary on the row).
 */
export async function mcpIndexRepo(
  deps: McpDeps,
  args: McpToolHandlerArgs,
  extra?: McpToolExtra
): Promise<Record<string, unknown>> {
  const url = typeof args.url === 'string' ? args.url.trim() : '';
  const localPath = typeof args.localPath === 'string' ? args.localPath.trim() : '';
  const branch = typeof args.branch === 'string' ? args.branch.trim() : undefined;
  const name = typeof args.name === 'string' ? args.name.trim() : undefined;

  if (url && localPath) {
    throw new McpToolError('invalid_argument', 'Provide either url or localPath, not both');
  }
  if (!url && !localPath) {
    throw new McpToolError('invalid_argument', 'Either url (git repository URL) or localPath (local directory) is required');
  }

  // Fast-fail URL/branch validation before any clone side effect, matching the
  // http.ts entry-point convention (cloneGitRepo re-validates as a guard).
  if (url) {
    const urlCheck = validateGitUrl(url);
    if (!urlCheck.ok) throw new McpToolError('invalid_argument', urlCheck.error, 'Use a git repository URL, e.g. https://github.com/org/repo.git');
  }
  const validatedBranch = validateGitBranch(branch);

  let targetPath: string;
  let effectiveName: string | undefined = name;

  if (url) {
    const baseName = deriveCloneName(url);
    effectiveName = name ?? baseName;
    targetPath = path.join(deps.dataDir, 'clones', `${baseName}-${Date.now()}`);
    await cloneGitRepo({ url, branch: validatedBranch, targetDir: targetPath });
  } else {
    // Pre-check gate (v0.18, mirrors clone-failure semantics): an invalid or
    // unreadable localPath must fail synchronously WITHOUT creating a repo
    // row — otherwise a zombie `indexing` record would linger in list_repos
    // with the real error only visible to the background task.
    const stat = await fs.stat(localPath).catch(() => null);
    if (!stat?.isDirectory()) {
      throw new McpToolError('invalid_argument', `local path is not a directory: ${localPath}`);
    }
    await fs.access(localPath, fs.constants.R_OK).catch(() => {
      throw new McpToolError('invalid_argument', `local path is not readable: ${localPath}`);
    });
    targetPath = localPath;
  }
  // upsertByLocalPath binds name directly into a NOT NULL column; mirror the
  // worker's basename fallback here.
  if (!effectiveName) {
    effectiveName = deriveLocalRepoName(targetPath);
  }

  // COALESCE keeps repo_url across the worker's own re-upsert inside indexRepo.
  const upsert = deps.repoqa.upsertByLocalPath({
    name: effectiveName,
    localPath: targetPath,
    branch: validatedBranch,
    ...(url ? { repoUrl: url } : {})
  });
  const repoId = upsert.repo.id;
  deps.repoqa.updateRepoStatus(repoId, 'indexing');

  // Fire-and-forget (ADR-0016). indexRepo records failures as status='error'
  // on the repo row itself, but its pre-try prologue (fs.stat, upsert) can
  // still reject — swallowing that would leave the row stuck in `indexing`
  // forever (the zombie ADR-0016 §3 forbids). So the catch flips the row to
  // error with the root cause for list_repos polling; the catch itself is
  // guarded too — the background tail may land after db.close()
  // (shutdown/teardown race, v1.2 ticket 03 review P2: symmetric with the
  // HTTP side's guardIndexFailure).
  const indexing = deps.worker
    .indexRepo({ localPath: targetPath, branch: validatedBranch, name: effectiveName })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      try {
        deps.repoqa.updateRepoStatus(repoId, 'error', undefined, undefined, message);
      } catch {
        // db already closed — nothing left to record on
      }
    });
  void indexing;

  forwardIndexProgress(deps, extra, repoId, indexing);

  return {
    repoId,
    name: upsert.repo.name,
    status: 'indexing',
    localPath: targetPath,
    pollHint: 'Poll codecompass_list_repos until this repoId reports status ready or error'
  };
}

/**
 * v0.18.0 — remove a repo from the index. Mirrors the DELETE /api/repos/:id
 * semantics: refuses while indexing (the worker would otherwise resurrect a
 * ghost index when it finishes), then invalidates the symbol cache and
 * cascade-deletes the row plus its symbols/chunks/files/events. Disk contents
 * (source trees and clones) are intentionally untouched (ADR-0001).
 */
export function mcpRemoveRepo(deps: McpDeps, args: McpToolHandlerArgs): Record<string, unknown> {
  const repo = resolveMcpRepo(deps, args.repoId);
  if (repo.status === 'indexing') {
    throw new McpToolError(
      'repo_not_ready',
      `Repo "${repo.name}" is still indexing; poll codecompass_list_repos until ready or error first`
    );
  }
  deps.worker.invalidate(repo.id);
  deps.repoqa.deleteRepo(repo.id);
  return { removed: true, repoId: repo.id, name: repo.name };
}

/** v0.20.0 — Candidate Scan: proactive "where should I start" buckets. */
export function mcpScan(deps: McpDeps, args: McpToolHandlerArgs): Record<string, unknown> {
  const repo = requireReady(resolveMcpRepo(deps, args.repoId));
  const graph = deps.worker.getSymbolGraph(repo.id);
  // V27-22: cockpit base via the shared rule (display host follows bind
  // host) — the old hardcoded `http://localhost` dead-linked whenever the
  // server was escaped to a LAN interface via MHW_CP_HOST.
  const baseUrl = cockpitBaseUrl();
  return runScan({
    repoId: repo.id,
    repoName: repo.name,
    symbols: graph.symbols,
    index: graph.index,
    baseUrl
  }) as unknown as Record<string, unknown>;
}

/* ------------------------------------------------------------------ */
/* CC-2 index freshness                                                */
/* ------------------------------------------------------------------ */

export type FreshnessState = 'fresh' | 'stale' | 'dirty' | 'unknown';
export type FreshnessReason =
  | 'ok'
  | 'commit_changed'
  | 'working_tree_dirty'
  | 'index_not_ready'
  | 'not_indexed'
  | 'unversioned'
  | 'head_unavailable'
  | 'repo_path_outside_index';

export interface Freshness {
  state: FreshnessState;
  reason: FreshnessReason;
  indexedCommit: string | null;
  indexedAt: string | null;
  headCommit: string | null;
  checkedAt: string;
}

function makeFreshness(
  state: FreshnessState,
  reason: FreshnessReason,
  repo: Repo | undefined,
  headCommit: string | null,
  checkedAt: string
): Freshness {
  return {
    state,
    reason,
    indexedCommit: repo?.commit ?? null,
    indexedAt: repo?.indexedAt ?? null,
    headCommit,
    checkedAt
  };
}

/**
 * CC-2 §2.2 — one call-time decision per repo. Never throws: a HEAD read
 * failure degrades to `unknown/head_unavailable` and the tool still answers.
 * Commit equality is exact (no short-hash prefix matching); any `+dirty`
 * suffix wins over equality; `unversioned` on either side is a hard unknown.
 */
export function computeRepoFreshness(
  repo: Repo | undefined,
  options: { repoPath?: string } = {}
): Freshness {
  const checkedAt = new Date().toISOString();
  if (!repo) return makeFreshness('unknown', 'not_indexed', undefined, null, checkedAt);

  if (options.repoPath !== undefined) {
    const target = RepoQARepos.normalizeLocalPath(options.repoPath);
    const root = RepoQARepos.normalizeLocalPath(repo.localPath);
    if (target !== root) {
      // A nested repo / subdirectory / external path is a different working
      // tree. Do not compare its HEAD against this index's commit.
      return makeFreshness('unknown', 'repo_path_outside_index', repo, null, checkedAt);
    }
  }

  if (repo.status !== 'ready') {
    return makeFreshness('unknown', 'index_not_ready', repo, null, checkedAt);
  }
  if (!repo.commit) {
    return makeFreshness('unknown', 'not_indexed', repo, null, checkedAt);
  }

  const head = readRepoHeadSync(repo.localPath);
  if (repo.commit === 'unversioned') {
    return makeFreshness('unknown', 'unversioned', repo, head, checkedAt);
  }
  if (head === null) {
    return makeFreshness('unknown', 'head_unavailable', repo, null, checkedAt);
  }
  if (repo.commit.includes('+dirty') || head.includes('+dirty')) {
    return makeFreshness('dirty', 'working_tree_dirty', repo, head, checkedAt);
  }
  if (repo.commit === head) {
    return makeFreshness('fresh', 'ok', repo, head, checkedAt);
  }
  return makeFreshness('stale', 'commit_changed', repo, head, checkedAt);
}

/** `list_repos` freshness is a per-repo map; one bad repo cannot poison the rest. */
export function computeListFreshness(deps: McpDeps): Record<string, Freshness> {
  const map: Record<string, Freshness> = {};
  for (const repo of deps.repoqa.listRepos()) {
    try {
      map[repo.id] = computeRepoFreshness(repo);
    } catch {
      map[repo.id] = makeFreshness(
        'unknown',
        'head_unavailable',
        repo,
        null,
        new Date().toISOString()
      );
    }
  }
  return map;
}

/**
 * `get_pr_impact` is the only tool addressed by `repoPath`. Prefer the exact
 * indexed root; a path merely *inside* an indexed repo still maps to that row
 * so freshness can report `repo_path_outside_index` instead of `not_indexed`.
 */
export function findRepoForRepoPath(deps: McpDeps, repoPath: string): Repo | undefined {
  const repos = deps.repoqa.listRepos();
  const target = RepoQARepos.normalizeLocalPath(repoPath);
  const exact = repos.find(
    (repo) => RepoQARepos.normalizeLocalPath(repo.localPath) === target
  );
  if (exact) return exact;
  const resolved = path.resolve(repoPath);
  return repos.find((repo) => {
    const relative = path.relative(path.resolve(repo.localPath), resolved);
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
  });
}

function freshnessForTool(
  deps: McpDeps,
  tool: string,
  args: McpToolHandlerArgs,
  value: Record<string, unknown>
): Freshness | Record<string, Freshness> {
  if (tool === 'codecompass_list_repos') return computeListFreshness(deps);
  if (tool === 'codecompass_get_pr_impact') {
    const repoPath = String(args.repoPath ?? '');
    const repo = repoPath ? findRepoForRepoPath(deps, repoPath) : undefined;
    return computeRepoFreshness(repo, repoPath ? { repoPath } : {});
  }

  let repoId = args.repoId;
  if (
    (tool === 'codecompass_index_repo' || tool === 'codecompass_remove_repo') &&
    typeof value.repoId === 'string'
  ) {
    repoId = value.repoId;
  }
  const raw = typeof repoId === 'string' ? repoId.trim() : '';
  const repo = raw
    ? deps.repoqa.getRepo(raw) ?? deps.repoqa.listRepos().find((candidate) => candidate.name === raw)
    : undefined;
  return computeRepoFreshness(repo);
}

/* ------------------------------------------------------------------ */
/* MCP server (SDK)                                                    */
/* ------------------------------------------------------------------ */

/**
 * Issue 07(b) — map a declared JSON Schema type to a concrete zod type.
 *
 * The previous implementation was `spec.type === 'string' ? z.string() : z.unknown()`,
 * i.e. every non-string parameter was validated by ZodUnknown, which accepts
 * anything: maxTokens="500" / {} / true / [1,2] all reached the handler (the
 * handler's own Number() + range check was the only guard). Unrecognised types
 * now throw instead of silently degrading — a new parameter type must be mapped
 * deliberately rather than becoming unvalidated by accident.
 */
function zodForJsonType(meta: McpToolMeta, key: string, type: string): z.ZodType {
  switch (type) {
    case 'string':
      return z.string();
    case 'number':
      return z.number();
    case 'boolean':
      return z.boolean();
    case 'array':
      return z.array(z.string());
    default:
      throw new Error(
        `zodForJsonType: unmapped JSON Schema type "${type}" for ${meta.name}.${key}`
      );
  }
}

function zodShapeFor(meta: McpToolMeta): Record<string, z.ZodType> {
  const required = new Set(meta.inputSchema.required);
  const shape: Record<string, z.ZodType> = {};
  for (const [key, spec] of Object.entries(meta.inputSchema.properties)) {
    const base = zodForJsonType(meta, key, spec.type);
    shape[key] = required.has(key) ? base : base.optional();
  }
  return shape;
}

/**
 * Issue 07(c) — single egress chokepoint for every tool result.
 *
 * Before this, masking on the MCP surface existed in exactly one place
 * (repo.error); diagnose's readSnippet and graphrag mask internally, so those
 * two paths happened to be safe — but nothing guarded the exit itself, so any
 * future tool returning a credential-bearing field would ship it silently.
 * Masking here covers all 17 tools and every tool added later. Exported so the
 * egress layer itself is unit-tested (not just the two paths that self-mask).
 */
export function textResult(value: unknown, meta?: Record<string, unknown>) {
  const text = maskSensitiveText(
    typeof value === 'string'
      ? value
      : JSON.stringify(value, null, 2)
  );
  // 票 05(mcp-structured-output) — the structured channel is derived from the
  // MASKED text, never from the raw value, so masking covers both channels by
  // construction (R1, ADR-0003/0019). Arrays wrap as { items } because MCP
  // requires structuredContent to be an object; the text channel keeps the
  // bare array. The parse cannot structurally fail: the text is JSON.stringify
  // output and credential patterns contain no quotes, so mask substitutions
  // never cross a JSON string boundary. If a future masking rule breaks that
  // invariant, JSON.parse throws and the call fails loudly as isError — with
  // outputSchema declared there is no soft path: the SDK rejects a text-only
  // success anyway, so pretending otherwise would just move the failure.
  let structuredContent: Record<string, unknown> | undefined;
  if (typeof value !== 'string') {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) structuredContent = { items: parsed };
    else if (parsed !== null && typeof parsed === 'object') structuredContent = parsed as Record<string, unknown>;
  }
  return {
    content: [{ type: 'text' as const, text }],
    ...(structuredContent === undefined ? {} : { structuredContent }),
    ...(meta === undefined ? {} : { _meta: meta })
  };
}

/** 票 02 — isError envelope for McpToolError; mask keeps the R1 egress invariant. */
export function errorResult(error: McpToolError) {
  const payload = {
    error: {
      code: error.code,
      message: error.message,
      ...(error.hint ? { hint: error.hint } : {})
    }
  };
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text: maskSensitiveText(JSON.stringify(payload, null, 2)) }]
  };
}

/** Build the stdio MCP server with all CodeCompass tools registered. */
export function createMcpServer(deps: McpDeps): McpServer {
  const server = new McpServer(
    { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    { capabilities: { tools: {} }, instructions: MCP_SERVER_INSTRUCTIONS }
  );

  const handlers: Record<string, (args: McpToolHandlerArgs, extra?: McpToolExtra) => unknown | Promise<unknown>> = {
    codecompass_list_repos: () => mcpListRepos(deps),
    codecompass_trace_call_chain: (args) => mcpTraceCallChain(deps, args),
    codecompass_get_dashboard: (args) => mcpGetDashboard(deps, args),
    codecompass_get_config_evidence: (args) => mcpGetConfigEvidence(deps, args),
    codecompass_get_tours: (args) => mcpGetTours(deps, args),
    codecompass_reverse_deps: (args) => mcpReverseDeps(deps, args),
    codecompass_get_pr_impact: (args) => mcpGetPrImpact(deps, args),
    codecompass_get_subgraph_context: (args) => mcpGetSubgraphContext(deps, args),
    codecompass_domain_radar: (args) => mcpDomainRadar(deps, args),
    codecompass_module_evolution: (args) => mcpModuleEvolution(deps, args),
    codecompass_diagnose: (args) => mcpDiagnose(deps, args),
    codecompass_refactor_plan: (args) => mcpRefactorPlan(deps, args),
    codecompass_index_repo: (args, extra) => mcpIndexRepo(deps, args, extra),
    codecompass_remove_repo: (args) => mcpRemoveRepo(deps, args),
    codecompass_scan: (args) => mcpScan(deps, args),
    codecompass_get_conventions: (args) => mcpGetConventions(deps, args),
    codecompass_plan_evolution: (args) => mcpPlanEvolution(deps, args)
  };

  // The SDK's registerTool generics infer very deep schemas; register through a
  // thin helper that treats the zod shape as opaque so typecheck stays shallow.
  //
  // Issue 12 (评估维 E-M12) — this is the ONLY exit for all 17 tools, so the
  // audit hook lives here: one place covers every tool and every tool added
  // later. The scoring standard asks for 入参/出参/耗时/结果 per call, and the
  // 3-point tier wants success rate + latency distribution + error distribution
  // — all derivable from these fields (see scripts/mcp/audit_stats.mjs).
  // Args/results are logged as JSON strings so the sink's sanitize masks and
  // truncates them (≤4096 chars each) while the true byte sizes stay recorded.
  const audit = (
    tool: string,
    args: McpToolHandlerArgs,
    outcome: { ok: boolean; value?: unknown; error?: unknown },
    startedAt: number
  ): void => {
    const logger = deps.logger;
    if (!logger) return;
    const serialize = (value: unknown): { text: string | undefined; bytes: number } => {
      if (value === undefined) return { text: undefined, bytes: 0 };
      try {
        const text = typeof value === 'string' ? value : JSON.stringify(value);
        return { text, bytes: Buffer.byteLength(text, 'utf8') };
      } catch {
        // Circular / non-serializable payloads must never break a tool call.
        return { text: '<unserializable>', bytes: 0 };
      }
    };
    const argsJson = serialize(args ?? {});
    const resultJson = serialize(outcome.value);
    const fields: Record<string, unknown> = {
      tool,
      durationMs: Math.round(performance.now() - startedAt),
      ok: outcome.ok,
      argsBytes: argsJson.bytes,
      resultBytes: outcome.ok ? resultJson.bytes : 0
    };
    if (argsJson.text !== undefined) fields.args = argsJson.text;
    if (outcome.ok && resultJson.text !== undefined) fields.result = resultJson.text;
    if (!outcome.ok) {
      fields.error = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
    }
    const repoId = (args as { repoId?: unknown })?.repoId;
    if (typeof repoId === 'string') fields.repoId = repoId;
    logger.info('mcp', 'tool_call', fields);
  };

  /* v1.5 票 02 — 对象载荷在出库前附 verification 回执（增量字段，17 个
   * 输入签名零变化）。root 解析失败不阻塞交付：回执退 UNCHECKED。
   * CC-2 — the same chokepoint appends freshness. Object payloads get a
   * top-level key (text + structuredContent stay in sync); trace_call_chain
   * keeps its bare-array text/{items} shape and carries `_meta.freshness`. */
  const withResultEnvelope = async (
    tool: string,
    args: McpToolHandlerArgs,
    value: unknown
  ): Promise<{ value: unknown; meta?: Record<string, unknown> }> => {
    if (value === null || typeof value !== 'object') return { value };

    let freshness: Freshness | Record<string, Freshness>;
    try {
      freshness = freshnessForTool(deps, tool, args, value as Record<string, unknown>);
    } catch {
      freshness = makeFreshness(
        'unknown',
        'head_unavailable',
        undefined,
        null,
        new Date().toISOString()
      );
    }
    if (Array.isArray(value)) return { value, meta: { freshness } };

    let root: string | undefined;
    const repoId = (args as { repoId?: unknown }).repoId;
    if (typeof repoId === 'string' && repoId) {
      try {
        root = resolveMcpRepo(deps, repoId).localPath;
      } catch {
        root = undefined;
      }
    }
    // v1.6.1 票 01（评审 L3）— repoPath 只存在于 codecompass_get_pr_impact 的输入里。
    // 其余工具拿到同名参数不得据此当仓库根：那等于替调用方猜仓库，锚点校验基准就不可信了。
    if (!root) root = receiptRootFromRepoPath(tool, args);
    const verification = await buildVerificationReceipt({ tool, value, root });
    return { value: { ...(value as Record<string, unknown>), verification, freshness } };
  };

  const registerPlain = (
    meta: McpToolMeta,
    handler: (args: McpToolHandlerArgs, extra?: McpToolExtra) => unknown | Promise<unknown>
  ) => {
    (server.registerTool as any)(
      meta.name,
      {
        description: meta.description,
        inputSchema: zodShapeFor(meta),
        // 票 05 — the SDK hard-validates every successful result against this
        // (missing/mismatched structuredContent → McpError InvalidParams), so
        // the shapes in output-schemas.ts must track the handler payloads
        // exactly; MCP_OUTPUT_SCHEMAS covering all 17 names is test-ratcheted.
        outputSchema: MCP_OUTPUT_SCHEMAS[meta.name],
        annotations: meta.annotations
      },
      async (args: McpToolHandlerArgs, extra?: McpToolExtra) => {
        const startedAt = performance.now();
        try {
          const envelope = await withResultEnvelope(meta.name, args, await handler(args, extra));
          audit(meta.name, args, { ok: true, value: envelope.value }, startedAt);
          return textResult(envelope.value, envelope.meta);
        } catch (error) {
          // Audit then classify (票 02): McpToolError becomes a structured
          // isError payload so agents can branch on code + hint; anything
          // else falls through to the SDK's bare-text isError default. The
          // audit row records both paths alike.
          audit(meta.name, args, { ok: false, error }, startedAt);
          if (error instanceof McpToolError) return errorResult(error);
          throw error;
        }
      }
    );
  };

  for (const meta of MCP_TOOLS) {
    registerPlain(meta, handlers[meta.name]);
  }

  return server;
}

/* ------------------------------------------------------------------ */
/* CLI bootstrap: codecompass mcp <path>                               */
/* ------------------------------------------------------------------ */

export type McpTransportFactory = () => (Transport | Promise<Transport>);

export interface RunMcpServerOptions {
  /** Local repo directory to index before serving (auto-import). */
  targetPath?: string;
  /** Data directory override (MHW_DATA_DIR). */
  dataDir?: string;
  /** Environment passed to loadConfig; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Log output; defaults to console.error (stdio must stay protocol-only). */
  log?: (line: string) => void;
  /** Injectable transport for tests; defaults to StdioServerTransport. */
  transportFactory?: McpTransportFactory;
}

/**
 * Boot the database-backed analysis stack (no HTTP listener), optionally index
 * the target repo, then serve the MCP protocol on stdio until the client
 * disconnects (stdin EOF) or the transport closes.
 */
export async function runMcpServer(options: RunMcpServerOptions = {}): Promise<void> {
  // Stdout is the MCP message channel (newline-delimited JSON); human-readable
  // progress must go to stderr so it can never corrupt the protocol stream.
  // The guard also traps stray console.log/info/warn from third-party deps.
  installStdioProtocolGuard();
  const log = options.log ?? ((line: string) => console.error(line));
  const env = { ...(options.env ?? process.env) };
  if (options.dataDir) env.MHW_DATA_DIR = options.dataDir;
  const config = loadConfig(env);

  await backupDb(config.dbPath);
  const db = openDb(config.dbPath);
  ensureDefaultWorkspace(db, config.dataDir);
  const repoqa = new RepoQARepos(db);
  repoqa.resetInterrupted();
  const eventBus = new EventBus();
  const worker = new RepoQAWorker(repoqa, eventBus);

  try {
    if (options.targetPath) {
      const target = path.resolve(options.targetPath);
      log(`CodeCompass MCP: indexing ${target}`);
      const result = await worker.indexRepo({ localPath: target });
      // Synchronous one-shot path: the ghost guard cannot trip here, but the
      // type is Repo | null since v0.18 — fail loudly instead of crashing.
      if (!result.repo) throw new Error(`indexing produced no repo row: ${target}`);
      const repo = result.repo;
      log(
        `CodeCompass MCP: indexed "${repo.name}" (${repo.id}) status=${repo.status} files=${repo.fileCount} symbols=${repo.symbolCount}`
      );
    }

    // Issue 12 — the audit sink exists only on the real serving path: unit
    // tests inject nothing and therefore write no files.
    const logger = new ServerLogger(config.dataDir, env.MHW_LOG_LEVEL);
    const server = createMcpServer({ repoqa, worker, dataDir: config.dataDir, logger, eventBus });
    const done = new Promise<void>((resolve) => {
      server.server.onclose = () => resolve();
      server.server.onerror = () => resolve();
    });

    const transport = options.transportFactory
      ? await options.transportFactory()
      : new StdioServerTransport();
    if (!options.transportFactory) {
      // Exit cleanly when the MCP client disconnects (stdin EOF).
      const onEof = () => {
        server.close().catch(() => {});
      };
      process.stdin.once('end', onEof);
      process.stdin.once('close', onEof);
    }

    await server.connect(transport);
    log('CodeCompass MCP: server ready on stdio (tools/list, tools/call)');
    await done;
    await server.close().catch(() => {});
  } finally {
    db.close();
  }
}
