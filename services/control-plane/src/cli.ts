import path from 'node:path';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { startServer, type RunningServer } from './server';
import {
  runMcpServer,
  type McpTransportFactory
} from './mcp/repoqa-mcp';
import { analyzeDiff, evaluateDiffPolicy, renderMarkdown } from './engine/repoqa-diff';
import { loadConfig, displayHost } from './config';
import { openDb, ensureDefaultWorkspace, backupDb } from './db';
import { SessionLogger as ChatSessionLogger } from './chat/log';
import { LlmManager as ChatLlmManager } from './chat/llm';
import { startChatRepl } from './chat/repl';
import { EventBus } from './events';
import { RepoQARepos } from './ingest/repoqa-repos';
import { RepoQAWorker } from './ingest/repoqa-worker';
import { extractSubgraphContext } from './engine/repoqa-graphrag';
import { runDoctor, renderDoctorText, defaultDataDir } from './doctor';
import { INSTALL_IDES, installIdeConfig, type IdeId } from './installer';
import { runDiagnose } from './diagnose-engine';
import { runBlastRadius } from './blast-radius';
import { runDomainRadar } from './domain-radar-engine';
import { runModuleEvolution } from './module-evolution-engine';
import { writeArtifactFile, locateMermaidScript } from './export-artifact';
import { buildDiagnoseArtifact } from './artifact-report';
import { buildTraceResult, renderTraceTree, resolveTraceTarget } from './engine/repoqa-trace';
import { VERSION } from './version';

// V27-25: the version literal moved to ./version.ts (single source shared with
// server.ts — a cli.ts import here would cycle, since cli already imports server).
// Kept as a re-export for existing `import { VERSION } from './cli'` consumers.
export { VERSION };

export interface CliArgs {
  /** Subcommand (`mcp` starts the stdio MCP server, `diff` analyzes a PR,
   * `chat` opens the conversational copilot REPL). */
  command?:
    | 'mcp'
    | 'diff'
    | 'pr-summary'
    | 'context'
    | 'doctor'
    | 'install'
    | 'diagnose'
    | 'refactor-plan'
    | 'export'
    | 'radar'
    | 'evolve'
    | 'trace'
    | 'chat';
  /** Positional `codecompass [path]` — local repo directory to import. */
  targetPath?: string;
  /** `codecompass context <query> [repoPath]` — start-symbol query. */
  contextQuery?: string;
  /** `codecompass diff <base> <head> [repoPath]` — base git ref. */
  diffBase?: string;
  /** `codecompass diff <base> <head> [repoPath]` — head git ref. */
  diffHead?: string;
  /** Diff report format; default markdown. */
  diffOutput?: 'markdown' | 'json';
  /** Write the diff report to a file instead of stdout. */
  diffFile?: string;
  /** Exit 2 from `pr-summary` when PR impact is detected. */
  failOnImpact: boolean;
  /** Issue 29: fail `pr-summary` when affected routes exceed this limit. */
  maxAffectedRoutes?: number;
  /** Issue 29: fail `pr-summary` when a modified symbol breaks the chain. */
  failOnBreak: boolean;
  /** Issue 29: fail `pr-summary` on impacted unauthenticated sensitive routes. */
  failOnAuthImpact: boolean;
  /** `codecompass install --ide <ide>` — target IDE config. */
  installIde?: string;
  /** `codecompass install --dry-run` — preview without writing. */
  dryRun: boolean;
  /** `codecompass install --auto-approve-all` — v1.1 ticket 11: default omits destructive tools. */
  autoApproveAll: boolean;
  /** `codecompass install --repo <path>` — repo the MCP entry indexes. */
  installRepo?: string;
  /** `codecompass refactor-plan --change-type <t>` (default SIGNATURE_CHANGE). */
  changeType?: 'SIGNATURE_CHANGE' | 'REMOVAL' | 'LOGIC_REFACTOR';
  /** `codecompass evolve --intent <deprecate|extend>`. */
  evolveIntent?: 'DEPRECATE' | 'EXTEND';
  /** `codecompass evolve --target <module|symbol>`. */
  evolveTarget?: string;
  /** `codecompass evolve --goal <text>` (EXTEND only). */
  evolveGoal?: string;
  /** `codecompass trace <symbol|file>` — `-f <name>` symbol filter inside a file. */
  traceFilter?: string;
  /** `codecompass trace --up <n>` — caller levels (0-5, default 1). */
  traceUp?: number;
  /** `codecompass trace --down <n>` — callee levels (0-5, default 2). */
  traceDown?: number;
  /** `codecompass trace --ascii` — pure-ASCII tree art. */
  traceAscii: boolean;
  /** `codecompass export --output <file>` — alias of `--file` for export only. */
  outputFile?: string;
  port?: number;
  dataDir?: string;
  noBrowser: boolean;
  noWatch: boolean;
  /** `codecompass doctor --json` — structured health report. */
  doctorJson: boolean;
  help: boolean;
  version: boolean;
}

export type ParseResult =
  | { ok: true; args: CliArgs }
  | { ok: false; error: string };

export const USAGE = `codecompass v${VERSION} — CodeCompass：本地优先的源码事实层

先解决这三个问题（常用命令）:
  trace <symbol|file> [repoPath]       谁调用它、它调用谁；每跳带 file:line，静态解析不到就标断点
  diagnose <symbol|route> [repoPath]   前端 → 路由 → 服务 → 数据层的跨栈链路
  diff <base> <head> [repoPath]        一次改动影响哪些接口（CI 用 pr-summary）
  export <symbol|route> [repoPath]     生成可断网打开的单文件报告（--file report.html）

30 秒试一次（内置示例见 README「快速上手」）:
  node bin/codecompass.js trace <符号名> /path/to/repo

接入 coding agent（对外产品面）:
  mcp <path>       stdio MCP 服务，提供 17 个 codecompass_* 工具
  install --ide <id>  把 MCP 入口写进宿主 IDE 配置
  chat [path]      终端问答（需配置模型；引擎本身零 LLM）

按需自检 / 扩展工具:
  doctor / radar / evolve  环境自检、领域全景、模块演进规划

完整命令与参数（含上面命令的原始说明）:
Usage:
  codecompass [options] [path]
  codecompass mcp [options] <path>
  codecompass diff [options] <base> <head> [repoPath]
  codecompass pr-summary [options] <base> <head> [repoPath]
  codecompass context <query> [repoPath]
  codecompass diagnose <symbol|route> [repoPath]
  codecompass refactor-plan <symbol> [repoPath] [--change-type <t>]
  codecompass export <symbol|route> [repoPath] [--file|--output <out.html>]
  codecompass trace <symbol|file> [repoPath] [-f <name>] [--up <n>] [--down <n>] [--ascii] [--json]
  codecompass radar [query] [repoPath]
  codecompass evolve --intent <deprecate|extend> --target <module|symbol> [repoPath]
  codecompass doctor [--data-dir <path>] [--json]
  codecompass install --ide <cursor|zcode|claude|windsurf|cline|roo|all> [--repo <path>] [--dry-run] [--auto-approve-all]

Subcommands:
  mcp <path>            Start a Model Context Protocol (MCP) stdio server. The
                        repository at <path> is indexed first; Agent clients
                        then call /api-style tools over JSON-RPC (tools/list,
                        tools/call) without any HTTP listener.
  chat [path]           Open the conversational copilot REPL (v0.24.0
                        chat-merge): ReAct编排 over the in-process tool
                        surface, [cite: N]-style sourcing, model hot-switch.
  diff <base> <head>    Analyze a PR's architecture impact: which Java classes
                        and methods changed, which @RestController API entries
                        are affected (reverse reachability), and which config
                        keys changed. Prints a Markdown report; use
                        --output=json for structured JSON and --file=report.md
                        to write it to disk. [repoPath] defaults to the
                        current directory. Read-only: never touches the
                        working tree or .git metadata.
  pr-summary <base> <head>
                        Same read-only PR impact analysis as diff, shaped
                        for CI consumption: supports --fail-on-impact to exit
                        non-zero when affected APIs/config changes are found.
  context <query>       Extract a Graph RAG agent context around the resolved
                        start symbol: 1-hop callers, 1-3 hop callees, class
                        skeletons, token pruning and credential masking.
                        [repoPath] defaults to the current directory.
  diagnose <symbol>     Deterministic cross-stack root-cause traversal
                        (frontend → router → service → data mapper). Accepts
                        a method name or "METHOD /route/path". Prints a JSON
                        DiagnoseResult with layer-annotated chain steps.
  refactor-plan <symbol>
                        Deterministic blast-radius plan: direct/indirect
                        callers, impacted routes and frontend components,
                        risk level and migration steps. Prints JSON.
  export <symbol>       Render the diagnose result as a single self-contained
                        HTML artifact (inlined mermaid runtime, chain steps,
                        code slices) for offline review and PR archiving.
  trace <symbol|file>   Deterministic call tree around one symbol: who calls it
                        (upstream) and what it calls (downstream), printed as a
                        text tree. With -f <name> the positional is a file path
                        fragment and the flag picks the symbol inside it.
                        Unresolved edges are reported as static-analysis breaks,
                        never guessed. [repoPath] defaults to the current
                        directory.
  radar [query]         Domain panorama: hub nodes (degree + deterministic
                        PageRank), top external APIs, persistence layer and,
                        with a query, the top-3 intent anchor symbols.
                        Prints JSON.
  evolve                Module evolution planning. --intent deprecate emits
                        orphaned public code (fixed-point cascade) and a
                        teardown checklist; --intent extend emits the attach
                        point, transaction boundaries and a decoupling
                        pattern with code scaffolds. Prints JSON.
  --intent <t>          With evolve: deprecate | extend
  --target <t>          With evolve: module name/directory (deprecate) or
                        attach-point symbol (extend)
  --goal <text>         With evolve --intent extend: free-text extension goal
  doctor                Diagnose Node/SQLite ABI, control-plane port, data
                        directory and Local LLM (Ollama) health. Exits 1 on a
                        fatal check failure.
  install --ide <id>    Write the CodeCompass stdio MCP server entry into the
                        host IDE's own MCP config (Cursor ~/.cursor/mcp.json
                        with a tool auto-approve allowlist, ZCode CLI config,
                        Claude Desktop). Merges idempotently, backs up the
                        previous file, and resolves the Node runtime absolute
                        path automatically. "--ide all" configures every
                        supported IDE. The allowlist omits destructive tools
                        (codecompass_remove_repo) by default — pass
                        --auto-approve-all to write the full registry; hosts
                        installed before v1.1.0 keep the old allowlist until
                        install is re-run.

Arguments:
  path                  Local repository directory to import, then open the
                        browser straight to its cockpit dashboard.

Options:
  --port <number>       HTTP port (default: MHW_CP_PORT or 43110)
  --data-dir <dir>      Data directory (default: MHW_DATA_DIR or ~/.mhw)
                        Binding: loopback-only by default (127.0.0.1);
                        MHW_CP_HOST=0.0.0.0 exposes the workbench on the LAN
                        (no auth — the startup warning says so deliberately).
  --no-browser          Do not auto-open the browser
  --no-watch            Disable FS watcher hot reload for ready repos
  --ide <id>            With install: cursor | zcode | claude | windsurf | cline | roo | all
  --repo <path>         Repository directory for install / diagnose /
                        refactor-plan / export (default: current directory)
  --dry-run             With install: preview the config write without touching disk
  --auto-approve-all    With install: write the full tool registry into the host
                        allowlist; the default omits destructive tools
                        (codecompass_remove_repo)
  --json                With doctor or trace, emit structured JSON instead of text
  --output <fmt|path>   Diff report format (markdown | json), or — with export —
                        the output HTML file path (alias of --file)
  --file <path>         Write the report/artifact to a file instead of stdout
  -f, --function <name> With trace: symbol name to pick inside the <file> target
  --up <n>              With trace: caller levels to expand (0-5, default 1)
  --down <n>            With trace: callee levels to expand (0-5, default 2)
  --ascii               With trace: pure-ASCII tree art (no box-drawing chars)
  --fail-on-impact      With pr-summary, exit 2 when impact is detected
  --max-affected-routes <n>
                        With pr-summary, exit 1 when more than n routes are affected
  --fail-on-break       With pr-summary, exit 1 on modified symbols unreachable from routes
  --fail-on-auth-impact With pr-summary, exit 1 on impacted sensitive routes without auth
  --help, -h            Show this help
  --version, -v         Print version
`;

/** Parse argv (node-style, no binary name). Unknown flags → error. */
export function parseArgs(argv: string[]): ParseResult {
  const args: CliArgs = {
    noBrowser: false,
    noWatch: false,
    doctorJson: false,
    dryRun: false,
    autoApproveAll: false,
    failOnBreak: false,
    failOnAuthImpact: false,
    help: false,
    version: false,
    failOnImpact: false,
    traceAscii: false
  };

  const nextValue = (i: number, flag: string, inline?: string): { value?: string; next: number } => {
    if (inline !== undefined) return { value: inline, next: i };
    const value = argv[i + 1];
    // v1.4.1 评审 P2 — 后随选项永远不是本选项的值：`--output --file x` 曾把
    // “--file” 当成输出文件名并吞掉真正的互斥校验。以 `-` 开头的值请用
    // `--flag=-value` 的内联形式。
    if (value === undefined || value.startsWith('-')) return { next: i + 1 };
    return { value, next: i + 1 };
  };

  /** Assign one positional of `codecompass diff <base> <head> [repoPath]`. */
  const assignDiffPositional = (arg: string): boolean => {
    if (args.diffBase === undefined) {
      args.diffBase = arg;
      return true;
    }
    if (args.diffHead === undefined) {
      args.diffHead = arg;
      return true;
    }
    if (args.targetPath === undefined) {
      args.targetPath = arg;
      return true;
    }
    return false;
  };

  /** Assign one positional of `codecompass context <query> [repoPath]`. */
  const assignContextPositional = (arg: string): boolean => {
    if (args.contextQuery === undefined) {
      args.contextQuery = arg;
      return true;
    }
    if (args.targetPath === undefined) {
      args.targetPath = arg;
      return true;
    }
    return false;
  };

  let positionalOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (positionalOnly) {
      if (args.command === 'diff' || args.command === 'pr-summary') {
        if (!assignDiffPositional(arg)) return { ok: false, error: `Unexpected extra argument: ${arg}` };
      } else if (isQueryCommand(args.command)) {
        if (!assignContextPositional(arg)) return { ok: false, error: `Unexpected extra argument: ${arg}` };
      } else if (args.targetPath !== undefined) {
        return { ok: false, error: `Unexpected extra argument: ${arg}` };
      } else {
        args.targetPath = arg;
      }
      continue;
    }
    if (arg === '--') {
      positionalOnly = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      args.help = true;
      continue;
    }
    if (arg === '--version' || arg === '-v') {
      args.version = true;
      continue;
    }
    if (arg === '--fail-on-impact') {
      args.failOnImpact = true;
      continue;
    }
    if (arg === '--fail-on-break') {
      args.failOnBreak = true;
      continue;
    }
    if (arg === '--fail-on-auth-impact') {
      args.failOnAuthImpact = true;
      continue;
    }
    if (arg === '--no-browser') {
      args.noBrowser = true;
      continue;
    }
    if (arg === '--no-watch') {
      args.noWatch = true;
      continue;
    }
    if (arg === '--json') {
      args.doctorJson = true;
      continue;
    }
    if (arg === '--dry-run') {
      args.dryRun = true;
      continue;
    }
    if (arg === '--auto-approve-all') {
      args.autoApproveAll = true;
      continue;
    }

    const inline = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : undefined;
    const flag = inline !== undefined ? arg.slice(0, arg.indexOf('=')) : arg;

    if (flag === '--ide') {
      const { value, next } = nextValue(i, flag, inline);
      i = next;
      if (value === undefined || value === '') {
        return { ok: false, error: '--ide expects cursor | zcode | claude | all' };
      }
      args.installIde = value;
      continue;
    }
    if (flag === '--repo') {
      const { value, next } = nextValue(i, flag, inline);
      i = next;
      if (value === undefined || value === '') {
        return { ok: false, error: '--repo expects a repository directory path' };
      }
      args.installRepo = value;
      continue;
    }
    if (flag === '--change-type') {
      const { value, next } = nextValue(i, flag, inline);
      i = next;
      if (value !== 'SIGNATURE_CHANGE' && value !== 'REMOVAL' && value !== 'LOGIC_REFACTOR') {
        return { ok: false, error: '--change-type expects SIGNATURE_CHANGE | REMOVAL | LOGIC_REFACTOR' };
      }
      args.changeType = value;
      continue;
    }
    if (flag === '--intent') {
      const { value, next } = nextValue(i, flag, inline);
      i = next;
      if (value !== 'deprecate' && value !== 'extend') {
        return { ok: false, error: '--intent expects deprecate | extend' };
      }
      args.evolveIntent = value.toUpperCase() as 'DEPRECATE' | 'EXTEND';
      continue;
    }
    if (flag === '--target') {
      const { value, next } = nextValue(i, flag, inline);
      i = next;
      if (value === undefined || value === '') {
        return { ok: false, error: '--target expects a module name/directory or a symbol' };
      }
      args.evolveTarget = value;
      continue;
    }
    if (flag === '--goal') {
      const { value, next } = nextValue(i, flag, inline);
      i = next;
      if (value === undefined || value === '') {
        return { ok: false, error: '--goal expects an extension goal description' };
      }
      args.evolveGoal = value;
      continue;
    }

    if (flag === '--port') {
      const { value, next } = nextValue(i, flag, inline);
      i = next;
      if (value === undefined || !/^\d+$/.test(value)) {
        return { ok: false, error: '--port expects a positive integer' };
      }
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65535) {
        return { ok: false, error: `--port out of range: ${value}` };
      }
      args.port = parsed;
      continue;
    }
    if (flag === '--data-dir') {
      const { value, next } = nextValue(i, flag, inline);
      i = next;
      if (value === undefined || value === '') {
        return { ok: false, error: '--data-dir expects a directory path' };
      }
      args.dataDir = value;
      continue;
    }
    if (flag === '--max-affected-routes') {
      const { value, next } = nextValue(i, flag, inline);
      i = next;
      if (value === undefined || !/^\d+$/.test(value)) {
        return { ok: false, error: '--max-affected-routes expects a non-negative integer' };
      }
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed)) {
        return { ok: false, error: `--max-affected-routes out of range: ${value}` };
      }
      args.maxAffectedRoutes = parsed;
      continue;
    }
    if (flag === '--output') {
      const { value, next } = nextValue(i, flag, inline);
      i = next;
      if (value === 'markdown' || value === 'json') {
        args.diffOutput = value;
        continue;
      }
      // v1.4 票 05 — `codecompass export --output report.html` (the form users
      // reach for). A non-format value can only be an export file path; which
      // command it ends up under is validated after the command word is known.
      if (value === undefined || value === '') {
        return { ok: false, error: '--output expects "markdown" | "json", or a file path with export' };
      }
      args.outputFile = value;
      continue;
    }
    if (flag === '--file') {
      const { value, next } = nextValue(i, flag, inline);
      i = next;
      if (value === undefined || value === '') {
        return { ok: false, error: '--file expects a report file path' };
      }
      args.diffFile = value;
      continue;
    }
    if (flag === '-f' || flag === '--function') {
      const { value, next } = nextValue(i, flag, inline);
      i = next;
      if (value === undefined || value.trim() === '') {
        return { ok: false, error: '-f/--function expects a symbol name' };
      }
      args.traceFilter = value.trim();
      continue;
    }
    if (flag === '--up' || flag === '--down') {
      const { value, next } = nextValue(i, flag, inline);
      i = next;
      if (value === undefined || !/^\d+$/.test(value) || Number(value) > 5) {
        return { ok: false, error: `${flag} expects an integer 0-5` };
      }
      if (flag === '--up') args.traceUp = Number(value);
      else args.traceDown = Number(value);
      continue;
    }
    if (arg === '--ascii') {
      args.traceAscii = true;
      continue;
    }
    if (arg.startsWith('-')) {
      return { ok: false, error: `Unknown option: ${arg}` };
    }
      if (
        args.command === undefined &&
        args.targetPath === undefined &&
        (
          arg === 'mcp' ||
          arg === 'diff' ||
          arg === 'pr-summary' ||
          arg === 'context' ||
          arg === 'doctor' ||
          arg === 'install' ||
          arg === 'diagnose' ||
          arg === 'refactor-plan' ||
          arg === 'export' ||
          arg === 'radar' ||
          arg === 'evolve' ||
          arg === 'trace' ||
          arg === 'chat'
        )
      ) {
      args.command = arg;
      continue;
    }
    if (args.command === 'diff' || args.command === 'pr-summary') {
      if (!assignDiffPositional(arg)) {
        return { ok: false, error: `Unexpected extra argument: ${arg}` };
      }
      continue;
    }
    if (args.command === 'context' || args.command === 'diagnose' || args.command === 'refactor-plan' || args.command === 'export' || args.command === 'radar' || args.command === 'trace') {
      if (!assignContextPositional(arg)) {
        return { ok: false, error: `Unexpected extra argument: ${arg}` };
      }
      continue;
    }
    if (args.targetPath !== undefined) {
      return { ok: false, error: `Unexpected extra argument: ${arg}` };
    }
    args.targetPath = arg;
  }

  // v1.4 票 05 — `--output <path>` is only meaningful for `export`; anything
  // else must use `--output=markdown|json` (diff) or `--file`.
  if (args.outputFile !== undefined) {
    if (args.command !== 'export') {
      return {
        ok: false,
        error:
          '--output <path> is only valid with "codecompass export" ' +
          '(diff uses --output=markdown|json; other commands use --file)'
      };
    }
    if (args.diffFile !== undefined) {
      return { ok: false, error: '--file and --output are the same option for export; pass only one' };
    }
  }

  return { ok: true, args };
}

/** Open a URL in the platform default browser; never throws. */
export function openBrowser(url: string): void {
  // V27-24 (found by the new container smoke): a sync try/catch CANNOT catch
  // spawn's async ENOENT — e.g. no xdg-open inside node:*-slim images. An
  // 'error' event with no listener becomes an uncaught exception and kills
  // the server, which is exactly what the old "best-effort — never crash"
  // comment claimed but did not implement. The listener makes the comment true.
  const child =
    process.platform === 'win32'
      ? spawn('cmd', ['/c', 'start', '', url], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true
        })
      : process.platform === 'darwin'
        ? spawn('open', [url], { detached: true, stdio: 'ignore' })
        : spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
  child.on('error', () => {
    // opening a browser is best-effort — never crash the server over it
  });
  child.unref();
}

export interface CliContext {
  /** Environment handed to loadConfig; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Browser opener; injectable for tests. Defaults to openBrowser. */
  openBrowser?: (url: string) => void;
  /** Log output; defaults to console.log. */
  log?: (line: string) => void;
  /** Injectable MCP transport for tests; defaults to stdio. */
  mcpTransport?: McpTransportFactory;
}

export interface CliRunResult {
  server: RunningServer | null;
  /** URL that would have been opened (null when no browser launch needed). */
  cockpitUrl: string | null;
  /** Optional process exit code for non-server CLI commands (e.g. pr-summary). */
  exitCode?: number;
}

interface ContextCommandOptions {
  env?: NodeJS.ProcessEnv;
  dataDir?: string;
  repoPath: string;
  query: string;
  log: (line: string) => void;
}

/** Query-style commands share the `<query> [repoPath]` positional shape. */
function isQueryCommand(command: CliArgs['command']): boolean {
  return (
    command === 'context' ||
    command === 'diagnose' ||
    command === 'refactor-plan' ||
    command === 'export' ||
    command === 'trace' ||
    command === 'radar'
  );
}

/** Boot the analysis stack for one-shot commands (context/diagnose/refactor-plan). */
async function withAnalysisStack<T>(
  options: { env?: NodeJS.ProcessEnv; dataDir?: string; repoPath: string; log: (line: string) => void },
  fn: (ctx: { repoqa: RepoQARepos; worker: RepoQAWorker; repoId: string; localPath: string }) => Promise<T>
): Promise<T> {
  const env = { ...(options.env ?? process.env) };
  if (options.dataDir) env.MHW_DATA_DIR = options.dataDir;
  const config = loadConfig(env);
  await backupDb(config.dbPath);
  const db = openDb(config.dbPath);
  ensureDefaultWorkspace(db, config.dataDir);
  const repoqa = new RepoQARepos(db);
  repoqa.resetInterrupted();
  const worker = new RepoQAWorker(repoqa, new EventBus());

  try {
    const normalizedTarget = path.resolve(options.repoPath);
    const existing = repoqa.listRepos().find((repo) => {
      try {
        return path.resolve(repo.localPath).toLowerCase() === normalizedTarget.toLowerCase();
      } catch {
        return false;
      }
    });
    let repo = existing?.status === 'ready' ? existing : undefined;
    if (!repo) {
      options.log(`CodeCompass: indexing ${normalizedTarget}`);
      const result = await worker.indexRepo({ localPath: normalizedTarget });
      // repo is null only when the row was deleted mid-index (ghost guard) —
      // impossible on this synchronous one-shot path, but guard the type.
      if (!result.repo) throw new Error(`indexing produced no repo row: ${normalizedTarget}`);
      repo = result.repo;
    }
    return await fn({
      repoqa,
      worker,
      repoId: repo.id,
      localPath: repo.localPath
    });
  } finally {
    db.close();
  }
}

/** `codecompass context <query> [repoPath]` — one-shot Graph RAG extraction. */
async function runContextCommand(options: ContextCommandOptions): Promise<void> {
  await withAnalysisStack(options, async ({ repoId, worker, localPath }) => {
    const resolution = worker.resolveStartSymbolForQuery(repoId, options.query);
    if (!resolution) {
      throw new Error(`Start symbol not found: ${options.query}`);
    }
    const graph = worker.getSymbolGraph(repoId);
    const context = await extractSubgraphContext(graph.symbols, resolution.symbol, {
      root: localPath,
      index: graph.index
    });
    options.log(context.text);
  });
}

/**
 * v1.4 票 05 — `codecompass trace <symbol|file> [repoPath] [-f <name>]`.
 * Terminal call tree (callers above, callees below) over the same
 * deterministic graph every other surface reads.
 */
async function runTraceCommand(options: {
  env?: NodeJS.ProcessEnv;
  dataDir?: string;
  repoPath: string;
  query: string;
  filter?: string;
  up: number;
  down: number;
  json: boolean;
  ascii: boolean;
  log: (line: string) => void;
}): Promise<void> {
  await withAnalysisStack(
    { env: options.env, dataDir: options.dataDir, repoPath: options.repoPath, log: options.log },
    async ({ repoId, worker }) => {
      const graph = worker.getSymbolGraph(repoId);
      const fallback = options.filter
        ? undefined
        : worker.findStartSymbolForQuery(repoId, options.query);
      const resolution = resolveTraceTarget(
        graph.symbols,
        { query: options.query, filter: options.filter },
        fallback
      );
      if (!resolution.ok) {
        const list = resolution.candidates
          .map((symbol) => `  ${symbol.name} — ${symbol.filePath}:${symbol.lineStart ?? 1}`)
          .join('\n');
        throw new Error(
          resolution.reason === 'ambiguous'
            ? `Multiple symbols match "${options.query}"; narrow it down with -f or pick one of:\n${list}`
            : `Symbol not found: ${options.query}`
        );
      }
      const result = buildTraceResult(graph.symbols, resolution.symbol, graph.index, {
        up: options.up,
        down: options.down
      });
      if (options.json) {
        options.log(JSON.stringify(result, null, 2));
      } else {
        options.log(renderTraceTree(result, { ascii: options.ascii }));
      }
    }
  );
}

/**
 * v0.6.0 (D-MCP-1) — fatal MCP failures must leave stdout as a valid JSON-RPC
 * stream. A raw stderr write breaks the handshake for Agent clients, so the
 * error is emitted as a structured error payload before the process exits.
 */
export function emitMcpStdioError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  process.stdout.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32603, message }
    })}\n`
  );
}

/**
 * Run the CLI. Starts the one-process stack (and imports `targetPath` when
 * given), then auto-opens the browser to the cockpit unless --no-browser.
 * Resolves with the running server so callers/tests can close() it; help and
 * version resolve immediately with server=null.
 */
export async function runCli(argv: string[], ctx: CliContext = {}): Promise<CliRunResult> {
  const log = ctx.log ?? ((line: string) => console.log(line));
  const open = ctx.openBrowser ?? openBrowser;

  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    throw new Error(`${parsed.error}\n\n${USAGE}`);
  }
  const args = parsed.args;
  if (args.help) {
    log(USAGE.trimEnd());
    return { server: null, cockpitUrl: null };
  }
  if (args.version) {
    log(VERSION);
    return { server: null, cockpitUrl: null };
  }

  if (args.command === 'diff' || args.command === 'pr-summary') {
    // Issue 22/Phase 5: `codecompass diff` / `codecompass pr-summary` — PR 架构
    // 影响面透视。纯只读分析（git 对象），不启动 HTTP server。
    if (!args.diffBase || !args.diffHead) {
      const commandName = args.command === 'diff' ? 'diff' : 'pr-summary';
      throw new Error(`codecompass ${commandName} requires <base> and <head>\n\n${USAGE}`);
    }
    const repoPath = path.resolve(args.targetPath ?? process.cwd());
    const report = await analyzeDiff({
      repoPath,
      base: args.diffBase,
      head: args.diffHead
    });
    const policy =
      args.command === 'pr-summary'
        ? evaluateDiffPolicy(report, {
            maxAffectedRoutes: args.maxAffectedRoutes,
            failOnBreak: args.failOnBreak,
            failOnAuthImpact: args.failOnAuthImpact,
            // v1.2.x（Round5）：基线为 0 时 broken-chain 弃权（见 evaluateDiffPolicy）。
            routeReachability: report.routeReachability
          })
        : undefined;
    if (policy) report.policy = policy;
    const rendered =
      args.diffOutput === 'json' ? JSON.stringify(report, null, 2) : renderMarkdown(report);
    if (args.diffFile) {
      const outPath = path.resolve(args.diffFile);
      await fs.writeFile(outPath, rendered, 'utf8');
      log(`Impact report written to ${outPath}`);
    } else {
      log(rendered);
    }
    if (args.command === 'pr-summary') {
      const hasImpact =
        report.affectedApis.length > 0 ||
        report.configChanges.length > 0 ||
        report.uncovered.length > 0;
      return {
        server: null,
        cockpitUrl: null,
        exitCode:
          policy?.status === 'FAIL' ? 1 : args.failOnImpact && hasImpact ? 2 : 0
      };
    }
    return { server: null, cockpitUrl: null };
  }

  if (args.command === 'context') {
    if (!args.contextQuery) {
      throw new Error(`codecompass context requires <query>\n\n${USAGE}`);
    }
    await runContextCommand({
      env: ctx.env,
      dataDir: args.dataDir,
      repoPath: args.targetPath ?? process.cwd(),
      query: args.contextQuery,
      log
    });
    return { server: null, cockpitUrl: null };
  }

  if (args.command === 'doctor') {
    const report = await runDoctor({
      dataDir: args.dataDir,
      port: args.port
    });
    if (args.doctorJson) {
      log(JSON.stringify(report, null, 2));
    } else {
      log(renderDoctorText(report));
    }
    return {
      server: null,
      cockpitUrl: null,
      exitCode: report.status === 'error' ? 1 : 0
    };
  }

  if (args.command === 'diagnose' || args.command === 'refactor-plan') {
    if (!args.contextQuery) {
      throw new Error(
        `codecompass ${args.command} requires a <symbol> (or "METHOD /route/path" for diagnose)\n\n${USAGE}`
      );
    }
    const env = { ...(ctx.env ?? process.env) };
    const baseUrl = `http://localhost:${loadConfig(env).port}`;
    await withAnalysisStack(
      {
        env: ctx.env,
        dataDir: args.dataDir,
        repoPath: args.installRepo ?? args.targetPath ?? process.cwd(),
        log
      },
      async ({ repoId, worker, localPath }) => {
        const graph = worker.getSymbolGraph(repoId);
        const result =
          args.command === 'diagnose'
            ? runDiagnose({
                repoId,
                entrySymbol: args.contextQuery!,
                symbols: graph.symbols,
                index: graph.index,
                baseUrl,
                snippetRoot: localPath
              })
            : runBlastRadius({
                repoId,
                targetSymbol: args.contextQuery!,
                changeType: args.changeType ?? 'SIGNATURE_CHANGE',
                symbols: graph.symbols,
                index: graph.index,
                baseUrl
              });
        log(JSON.stringify(result, null, 2));
      }
    );
    return { server: null, cockpitUrl: null };
  }

  if (args.command === 'trace') {
    if (!args.contextQuery) {
      throw new Error(`codecompass trace requires a <symbol|file>\n\n${USAGE}`);
    }
    await runTraceCommand({
      env: ctx.env,
      dataDir: args.dataDir,
      repoPath: args.installRepo ?? args.targetPath ?? process.cwd(),
      query: args.contextQuery,
      filter: args.traceFilter,
      up: args.traceUp ?? 1,
      down: args.traceDown ?? 2,
      json: args.doctorJson,
      ascii: args.traceAscii,
      log
    });
    return { server: null, cockpitUrl: null };
  }

  if (args.command === 'export') {
    if (!args.contextQuery) {
      throw new Error(
        `codecompass export requires a <symbol> (or "METHOD /route/path")\n\n${USAGE}`
      );
    }
    const env = { ...(ctx.env ?? process.env) };
    const baseUrl = `http://localhost:${loadConfig(env).port}`;
    await withAnalysisStack(
      {
        env: ctx.env,
        dataDir: args.dataDir,
        repoPath: args.installRepo ?? args.targetPath ?? process.cwd(),
        log
      },
      async ({ repoId, worker, localPath, repoqa }) => {
        const repo = repoqa.getRepo(repoId)!;
        const graph = worker.getSymbolGraph(repoId);
        // v1.4 票 07 — the report assembly lives once in artifact-report.ts;
        // the Web export endpoint builds the same artifact from the same
        // engine result, so the two surfaces cannot drift apart.
        const { html, traceId } = buildDiagnoseArtifact({
          repoId,
          repoName: repo.name,
          entrySymbol: args.contextQuery!,
          symbols: graph.symbols,
          index: graph.index,
          baseUrl,
          snippetRoot: localPath,
          commit: repo.commit
        });
        const outPath =
          args.diffFile ?? args.outputFile ?? `codecompass-diagnose-${traceId}.html`;
        if (!locateMermaidScript()) {
          log('Warning: local mermaid runtime not found — the artifact falls back to CDN and will not render offline.');
        }
        const written = writeArtifactFile(html, outPath);
        log(`Artifact written to ${written}`);
      }
    );
    return { server: null, cockpitUrl: null };
  }

  if (args.command === 'evolve') {
    if (!args.evolveIntent || !args.evolveTarget) {
      throw new Error(
        'codecompass evolve requires --intent <deprecate|extend> and --target <module|symbol>\n\n' +
          USAGE
      );
    }
    const env = { ...(ctx.env ?? process.env) };
    const baseUrl = `http://localhost:${loadConfig(env).port}`;
    await withAnalysisStack(
      {
        env: ctx.env,
        dataDir: args.dataDir,
        repoPath: args.installRepo ?? args.targetPath ?? process.cwd(),
        log
      },
      async ({ repoId, worker }) => {
        const graph = worker.getSymbolGraph(repoId);
        const result = runModuleEvolution({
          repoId,
          intentType: args.evolveIntent!,
          targetSymbolOrModule: args.evolveTarget!,
          ...(args.evolveGoal ? { extensionGoal: args.evolveGoal } : {}),
          symbols: graph.symbols,
          index: graph.index,
          baseUrl
        });
        log(JSON.stringify(result, null, 2));
      }
    );
    return { server: null, cockpitUrl: null };
  }

  if (args.command === 'radar') {
    const env = { ...(ctx.env ?? process.env) };
    await withAnalysisStack(
      {
        env: ctx.env,
        dataDir: args.dataDir,
        repoPath: args.installRepo ?? args.targetPath ?? process.cwd(),
        log
      },
      async ({ repoId, repoqa, worker }) => {
        const query = args.contextQuery?.trim() || undefined;
        const graph = worker.getSymbolGraph(repoId);
        const chunkHitFiles = query
          ? repoqa
              .searchChunks(repoId, query)
              .map((chunk) => chunk.filePath)
              .filter((file): file is string => Boolean(file))
          : undefined;
        const result = runDomainRadar({
          repoId,
          ...(query ? { query } : {}),
          symbols: graph.symbols,
          index: graph.index,
          ...(chunkHitFiles ? { chunkHitFiles } : {})
        });
        log(JSON.stringify(result, null, 2));
      }
    );
    return { server: null, cockpitUrl: null };
  }

  if (args.command === 'install') {
    const ide = args.installIde;
    if (!ide) {
      throw new Error('codecompass install requires --ide <cursor|zcode|claude|all>\n\n' + USAGE);
    }
    const targets: IdeId[] =
      ide === 'all' ? [...INSTALL_IDES] : [ide as IdeId];
    if (ide !== 'all' && !INSTALL_IDES.includes(targets[0])) {
      throw new Error(`Unknown IDE: ${ide} (expected cursor | zcode | claude | windsurf | cline | roo | all)`);
    }
    const repoPath = args.installRepo ?? args.targetPath ?? process.cwd();
    for (const target of targets) {
      await installIdeConfig({
        ide: target,
        repoPath,
        dryRun: args.dryRun,
        autoApproveAll: args.autoApproveAll,
        log
      });
    }
    return { server: null, cockpitUrl: null };
  }

  if (args.command === 'chat') {
    // chat-merge Q2: `codecompass chat [path]` — 对话式智能体终端 REPL。
    // 编排层进程内直调引擎 handler（src/chat/），无需另起 HTTP 服务。
    const chatEnv = { ...(ctx.env ?? process.env) };
    if (args.dataDir) chatEnv.MHW_DATA_DIR = args.dataDir;
    const chatConfig = loadConfig(chatEnv);
    const chatDb = openDb(chatConfig.dbPath);
    ensureDefaultWorkspace(chatDb, chatConfig.dataDir);
    const chatRepoqa = new RepoQARepos(chatDb);
    chatRepoqa.resetInterrupted();
    const chatWorker = new RepoQAWorker(chatRepoqa, new EventBus());
    const chatLog = new ChatSessionLogger(path.join(chatConfig.dataDir, 'chat-logs'));
    chatLog.start();
    const chatLlm = new ChatLlmManager(path.join(chatConfig.dataDir, 'llm-profiles.json'), process.env);
    chatLlm.load();
    await startChatRepl({ repoqa: chatRepoqa, worker: chatWorker, dataDir: chatConfig.dataDir }, chatLlm, chatLog);
    return { server: null, cockpitUrl: null };
  }

  if (args.command === 'mcp') {
    // Issue 20: `codecompass mcp <path>` — index the target repo, then serve
    // the MCP protocol on stdio until the Agent client disconnects. No HTTP
    // listener is started; its lifecycle is fully owned by runMcpServer.
    const mcpEnv = { ...(ctx.env ?? process.env) };
    if (args.dataDir) mcpEnv.MHW_DATA_DIR = args.dataDir;
    // Stdio carries the MCP protocol itself; production progress logs go to
    // stderr so stdout stays a pure newline-delimited JSON message stream.
    const mcpLog = ctx.log ?? ((line: string) => console.error(line));
    let guardEmitted = false;
    const fatal = (error: unknown) => {
      if (guardEmitted) return;
      guardEmitted = true;
      emitMcpStdioError(error);
      setImmediate(() => process.exit(1));
    };
    process.once('uncaughtException', fatal);
    process.once('unhandledRejection', fatal);
    try {
      await runMcpServer({
        targetPath: args.targetPath,
        env: mcpEnv,
        log: mcpLog,
        transportFactory: ctx.mcpTransport
      });
      return { server: null, cockpitUrl: null };
    } catch (error) {
      fatal(error);
      return { server: null, cockpitUrl: null, exitCode: 1 };
    } finally {
      process.removeListener('uncaughtException', fatal);
      process.removeListener('unhandledRejection', fatal);
    }
  }

  const env = { ...(ctx.env ?? process.env) };
  if (args.dataDir) env.MHW_DATA_DIR = args.dataDir;

  // v0.27-B R4 (V27-1)：打印/自动打开的 URL 必须用**实际绑定面**——默认
  // 127.0.0.1 下若还打 localhost，Windows 的 ::1 优先解析会连空。
  // displayHost 共享自 config.ts（R4 review P2-3b，index.ts 同源）。
  let running: RunningServer;
  try {
    running = await startServer({
      env,
      port: args.port,
      watch: !args.noWatch,
      onListening: (port) => log(`CodeCompass running on http://${displayHost(loadConfig(env).host)}:${port}`)
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      throw new Error(
        `Port ${args.port ?? '43110'} is already in use — is another CodeCompass/control-plane instance running?\n` +
          `Stop it, or start on another port with --port (e.g. codecompass --port 43200).`
      );
    }
    throw err;
  }

  let repoId: string | null = null;
  if (args.targetPath) {
    const localPath = path.resolve(args.targetPath);
    log(`Importing repo: ${localPath}`);
    const result = await running.worker.indexRepo({ localPath });
    repoId = result.repo?.id ?? null;
    if (result.repo?.status === 'ready') {
      log(`Repo ready: ${result.repo.name} (${result.repo.id})`);
    } else {
      log(
        `Repo import finished with status "${result.repo?.status ?? 'unknown'}": ` +
          `open the workbench and check the repo list`
      );
    }
  }

  const hostLabel = displayHost(running.config.host);
  const cockpitUrl = `http://${hostLabel}:${running.port}/${repoId ? `?repo=${encodeURIComponent(repoId)}` : ''}`;
  if (!args.noBrowser) {
    open(cockpitUrl);
    log(`Opened browser: ${cockpitUrl}`);
  } else if (repoId) {
    log(`Cockpit URL: ${cockpitUrl}`);
  } else {
    log(`Workbench URL: http://${hostLabel}:${running.port}/`);
  }
  return { server: running, cockpitUrl };
}

export async function main(argv = process.argv.slice(2), ctx: CliContext = {}): Promise<void> {
  const result = await runCli(argv, ctx);
  if (result.exitCode) process.exitCode = result.exitCode;
  if (!result.server) return;
  const shutdown = async () => {
    await result.server!.close();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

const isEntry =
  process.env.CODECOMPASS_CLI === '1' ||
  (typeof require !== 'undefined' && require.main === module) ||
  process.argv.some((arg) => arg.replace(/\\/g, '/').endsWith('/src/cli.ts'));

if (isEntry) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
