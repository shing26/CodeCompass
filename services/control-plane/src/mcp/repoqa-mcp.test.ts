import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { openDb, ensureDefaultWorkspace } from '../db';
import { EventBus } from '../events';
import { RepoQARepos, type Repo } from '../ingest/repoqa-repos';
import { RepoQAWorker } from '../ingest/repoqa-worker';
import { git } from '../engine/repoqa-diff';
import {
  createMcpServer,
  errorResult,
  forwardIndexProgress,
  McpToolError,
  resolveMcpRepo,
  MCP_TOOLS,
  MCP_SERVER_INSTRUCTIONS,
  runMcpServer,
  textResult,
  type McpDeps,
  type McpToolExtra
} from './repoqa-mcp';
import { parseArgs, runCli } from '../cli';
import { ServerLogger } from '../log-sink';
import { z } from 'zod';
import { MCP_OUTPUT_SCHEMAS } from './output-schemas';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop()!;
    await cleanup().catch(() => {});
  }
});

function registerCleanup(fn: () => Promise<void>): void {
  cleanups.push(fn);
}

async function makeSpringRepo(root: string): Promise<void> {
  const pkg = path.join(root, 'src', 'main', 'java', 'com', 'demo');
  const res = path.join(root, 'src', 'main', 'resources');
  await fs.mkdir(pkg, { recursive: true });
  await fs.mkdir(res, { recursive: true });
  await fs.writeFile(
    path.join(root, 'pom.xml'),
    `<project>
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.demo</groupId>
  <artifactId>demo</artifactId>
  <version>1.0.0</version>
  <dependencies>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-web</artifactId>
      <version>3.2.4</version>
    </dependency>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-security</artifactId>
      <version>3.2.4</version>
    </dependency>
    <dependency>
      <groupId>com.mysql</groupId>
      <artifactId>mysql-connector-j</artifactId>
      <version>8.3.0</version>
    </dependency>
  </dependencies>
</project>
`
  );
  await fs.writeFile(path.join(root, 'README.md'), '# Demo\n');
  await fs.writeFile(
    path.join(res, 'application.yml'),
    'spring:\n  datasource:\n    password: supersecret\nserver:\n  port: 8080\n'
  );
  await fs.writeFile(
    path.join(pkg, 'OrdersController.java'),
    'package com.demo;\n\n@RestController\npublic class OrdersController {\n  private final OrderService orderService = new OrderService();\n\n  public String listOrders() {\n    return orderService.findOrders();\n  }\n}\n'
  );
  await fs.writeFile(
    path.join(pkg, 'OrderService.java'),
    'package com.demo;\n\n@Service\npublic class OrderService {\n  private final OrderRepository orderRepository = new OrderRepository();\n\n  public String findOrders() {\n    return orderRepository.findAll();\n  }\n}\n'
  );
  await fs.writeFile(
    path.join(pkg, 'OrderRepository.java'),
    'package com.demo;\n\n@Repository\npublic class OrderRepository {\n  public String findAll() {\n    return "orders";\n  }\n}\n'
  );
}

/** Create a tiny base→head git repo that has an impacted API after the head commit. */
async function makePrFixtureRepo(root: string): Promise<{ base: string; head: string }> {
  const pkg = path.join(root, 'src', 'main', 'java', 'com', 'demo');
  await fs.mkdir(pkg, { recursive: true });
  await fs.writeFile(path.join(root, 'README.md'), '# PR fixture\n');
  await fs.writeFile(
    path.join(pkg, 'OrdersController.java'),
    'package com.demo;\n\n@RestController\npublic class OrdersController {\n  private final OrderService orderService = new OrderService();\n\n  public String listOrders() {\n    return orderService.findOrders();\n  }\n}\n'
  );
  await fs.writeFile(
    path.join(pkg, 'OrderService.java'),
    'package com.demo;\n\n@Service\npublic class OrderService {\n  private final OrderRepository orderRepository = new OrderRepository();\n\n  public String findOrders() {\n    return orderRepository.findAll();\n  }\n}\n'
  );
  await fs.writeFile(
    path.join(pkg, 'OrderRepository.java'),
    'package com.demo;\n\n@Repository\npublic class OrderRepository {\n  public String findAll() {\n    return "orders";\n  }\n}\n'
  );
  await git(['init', '-q'], root);
  await git(['config', 'user.email', 'repoqa@test.local'], root);
  await git(['config', 'user.name', 'RepoQA Test'], root);
  await git(['add', '-A'], root);
  await git(['commit', '-q', '-m', 'base'], root);
  const base = (await git(['rev-parse', 'HEAD'], root)).trim();
  await fs.writeFile(
    path.join(pkg, 'OrderRepository.java'),
    'package com.demo;\n\n@Repository\npublic class OrderRepository {\n  public String findAll() {\n    return "orders-v2";\n  }\n}\n'
  );
  await git(['add', '-A'], root);
  await git(['commit', '-q', '-m', 'head'], root);
  const head = (await git(['rev-parse', 'HEAD'], root)).trim();
  return { base, head };
}

interface TestHarness {
  dir: string;
  repoqa: RepoQARepos;
  worker: RepoQAWorker;
  repo: Repo;
  deps: McpDeps;
}

/** Boot the control-plane stack (db + worker + MCP deps) over an existing repo dir.
 * Writes NO fixture source: callers own whatever lives inside repoDir. */
async function bootHarness(dir: string, repoDir: string): Promise<TestHarness> {
  const dataDir = path.join(dir, 'data');
  await fs.mkdir(dataDir, { recursive: true });

  const db = openDb(path.join(dataDir, 'mcp-test.db'));
  ensureDefaultWorkspace(db, dataDir);
  const repoqa = new RepoQARepos(db);
  repoqa.resetInterrupted();
  const worker = new RepoQAWorker(repoqa, new EventBus());
  const result = await worker.indexRepo({ localPath: repoDir });
  if (!result.repo) throw new Error('fixture repo row lost during indexing');
  expect(result.repo.status).toBe('ready');
  expect(result.repo.fileCount).toBeGreaterThan(0);
  expect(result.repo.symbolCount).toBeGreaterThan(0);

  registerCleanup(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { dir, repoqa, worker, repo: result.repo, deps: { repoqa, worker, dataDir } };
}

/** Boot an isolated control-plane stack (no HTTP listener) and index a Spring repo. */
async function setupIndexedRepo(repoRoot?: string): Promise<TestHarness> {
  const dir = repoRoot
    ? path.dirname(repoRoot)
    : await fs.mkdtemp(path.join(os.tmpdir(), 'repoqa-mcp-'));
  const repoDir = repoRoot ?? path.join(dir, 'repo');
  await makeSpringRepo(repoDir);
  return bootHarness(dir, repoDir);
}

async function startServerPair(deps: McpDeps): Promise<{
  server: ReturnType<typeof createMcpServer>;
  clientTransport: InMemoryTransport;
  serverTransport: InMemoryTransport;
}> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(deps);
  await server.connect(serverTransport);
  return { server, clientTransport, serverTransport };
}

interface RawResponse {
  jsonrpc: string;
  id: number;
  result?: any;
  error?: { code: number; message: string };
}

let nextRequestId = 1;

/** Send a raw JSON-RPC request over the in-memory transport and await its response. */
function rawRequest(
  transport: InMemoryTransport,
  method: string,
  params?: Record<string, unknown>
): Promise<RawResponse> {
  const id = nextRequestId++;
  return new Promise((resolve, reject) => {
    const previous = transport.onmessage;
    transport.onmessage = (message: any, _extra) => {
      if (message && message.id === id) {
        transport.onmessage = previous;
        resolve(message as RawResponse);
      }
    };
    transport
      .send({
        jsonrpc: '2.0',
        id,
        method,
        ...(params === undefined ? {} : { params })
      } as any)
      .catch(reject);
  });
}

/** Standard MCP handshake, then run `tools/list`. */
async function rawInitialize(transport: InMemoryTransport): Promise<RawResponse> {
  const init = await rawRequest(transport, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'repoqa-mcp-test', version: '0.0.1' }
  });
  expect(init.result).toBeDefined();
  expect(init.result.protocolVersion).toBeDefined();
  await transport.send({
    jsonrpc: '2.0',
    method: 'notifications/initialized',
    params: {}
  } as any);
  return init;
}

/** tools/call against the raw client transport; resolves the parsed text result. */
async function rawCallTool(
  transport: InMemoryTransport,
  name: string,
  args: Record<string, unknown>,
  meta?: Record<string, unknown>
): Promise<{ response: RawResponse; text: string; structured?: Record<string, unknown> }> {
  const response = await rawRequest(transport, 'tools/call', {
    name,
    arguments: args,
    ...(meta === undefined ? {} : { _meta: meta })
  });
  expect(response.error).toBeUndefined();
  const content = response.result.content as Array<{ type: string; text?: string }>;
  expect(content[0].type).toBe('text');
  const structured = (response.result as { structuredContent?: Record<string, unknown> })
    .structuredContent;
  return { response, text: content[0].text ?? '', structured };
}

describe('Issue 20 MCP tool metadata', () => {
  it('exposes the seventeen required tools with JSON Schema input contracts', () => {
    expect(MCP_TOOLS.map((tool) => tool.name).sort()).toEqual([
      'codecompass_diagnose',
      'codecompass_domain_radar',
      'codecompass_get_config_evidence',
      'codecompass_get_conventions',
      'codecompass_get_dashboard',
      'codecompass_get_pr_impact',
      'codecompass_get_subgraph_context',
      'codecompass_get_tours',
      'codecompass_index_repo',
      'codecompass_list_repos',
      'codecompass_module_evolution',
      'codecompass_plan_evolution',
      'codecompass_refactor_plan',
      'codecompass_remove_repo',
      'codecompass_reverse_deps',
      'codecompass_scan',
      'codecompass_trace_call_chain'
    ]);
    for (const tool of MCP_TOOLS) {
      expect(tool.description.length).toBeGreaterThan(10);
      expect(tool.inputSchema.type).toBe('object');
      if (
        tool.name === 'codecompass_get_pr_impact' ||
        tool.name === 'codecompass_index_repo' ||
        tool.name === 'codecompass_list_repos'
      ) {
        continue;
      }
      expect(tool.inputSchema.required).toContain('repoId');
      const props = Object.keys(tool.inputSchema.properties);
      expect(props.length).toBeGreaterThan(0);
    }
    const list = MCP_TOOLS.find((tool) => tool.name === 'codecompass_list_repos')!;
    expect(list.inputSchema.required).toEqual([]);
    const reverse = MCP_TOOLS.find((tool) => tool.name === 'codecompass_reverse_deps')!;
    expect(reverse.inputSchema.required).toEqual(['repoId', 'symbolOrMethod']);
    const trace = MCP_TOOLS.find((tool) => tool.name === 'codecompass_trace_call_chain')!;
    expect(trace.inputSchema.required).toEqual(['repoId', 'symbolOrMethod']);
    const config = MCP_TOOLS.find((tool) => tool.name === 'codecompass_get_config_evidence')!;
    expect(config.inputSchema.required).toEqual(['repoId']);
    expect(config.inputSchema.properties.query).toBeDefined();
    const prImpact = MCP_TOOLS.find((tool) => tool.name === 'codecompass_get_pr_impact')!;
    expect(prImpact.inputSchema.required).toEqual(['repoPath', 'base', 'head']);
    const subgraph = MCP_TOOLS.find((tool) => tool.name === 'codecompass_get_subgraph_context')!;
    expect(subgraph.inputSchema.required).toEqual(['repoId', 'query']);
    expect(subgraph.inputSchema.properties.maxTokens).toBeDefined();
  });

  it('resolves repo ids and falls back to display names', async () => {
    const { repoqa, worker, repo, deps } = await setupIndexedRepo();
    expect(resolveMcpRepo(deps, repo.id).id).toBe(repo.id);
    expect(resolveMcpRepo(deps, repo.name).id).toBe(repo.id);
    expect(() => resolveMcpRepo(deps, 'missing-repo')).toThrow('Repo not found');
  });
});

describe('Issue 20 MCP protocol (JSON-RPC over in-memory transport)', () => {
  it('tools/list discovered over the raw JSON-RPC handshake is spec-compliant', async () => {
    const { deps } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const list = await rawRequest(clientTransport, 'tools/list', {});
      expect(list.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([
        'codecompass_diagnose',
        'codecompass_domain_radar',
        'codecompass_get_config_evidence',
        'codecompass_get_conventions',
        'codecompass_get_dashboard',
        'codecompass_get_pr_impact',
        'codecompass_get_subgraph_context',
        'codecompass_get_tours',
        'codecompass_index_repo',
        'codecompass_list_repos',
        'codecompass_module_evolution',
        'codecompass_plan_evolution',
        'codecompass_refactor_plan',
        'codecompass_remove_repo',
        'codecompass_reverse_deps',
        'codecompass_scan',
        'codecompass_trace_call_chain'
      ]);
      for (const tool of list.result.tools) {
        expect(tool.inputSchema.type).toBe('object');
        if (
          tool.name === 'codecompass_get_pr_impact' ||
          tool.name === 'codecompass_index_repo' ||
          tool.name === 'codecompass_list_repos'
        ) {
          continue;
        }
        expect(tool.inputSchema.required).toContain('repoId');
      }
    } finally {
      await server.close();
    }
  });

  it('tools/list via the SDK Client exposes the same seventeen tools', async () => {
    const { deps } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      const client = new Client({ name: 'repoqa-mcp-client', version: '0.0.1' });
      await client.connect(clientTransport);
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name).sort()).toEqual([
        'codecompass_diagnose',
        'codecompass_domain_radar',
        'codecompass_get_config_evidence',
        'codecompass_get_conventions',
        'codecompass_get_dashboard',
        'codecompass_get_pr_impact',
        'codecompass_get_subgraph_context',
        'codecompass_get_tours',
        'codecompass_index_repo',
        'codecompass_list_repos',
        'codecompass_module_evolution',
        'codecompass_plan_evolution',
        'codecompass_refactor_plan',
        'codecompass_remove_repo',
        'codecompass_reverse_deps',
        'codecompass_scan',
        'codecompass_trace_call_chain'
      ]);
      const trace = tools.tools.find((tool) => tool.name === 'codecompass_trace_call_chain')!;
      expect((trace.inputSchema as any).required).toEqual(['repoId', 'symbolOrMethod']);
    } finally {
      await server.close();
    }
  });

  it('tools/call codecompass_list_repos lists indexed repos for agent discovery', async () => {
    const { deps, repo } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const { text } = await rawCallTool(clientTransport, 'codecompass_list_repos', {});
      const body = JSON.parse(text) as {
        repos: Array<{
          id: string;
          name: string;
          status: string;
          fileCount: number;
          symbolCount: number;
          localPath: string;
        }>;
      };
      expect(body.repos).toContainEqual({
        id: repo.id,
        name: repo.name,
        status: 'ready',
        fileCount: repo.fileCount,
        symbolCount: repo.symbolCount,
        localPath: repo.localPath
      });
    } finally {
      await server.close();
    }
  });

  it('tools/call codecompass_index_repo returns indexing immediately, then polls to ready', async () => {
    const { deps } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const newRepoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'index-repo-'));
      registerCleanup(async () => fs.rm(newRepoDir, { recursive: true, force: true }));
      await makeSpringRepo(newRepoDir);

      // ADR-0016: the call returns {status: 'indexing'} right away — no 30s
      // synchronous wait, no file/symbol counts yet.
      const { text } = await rawCallTool(clientTransport, 'codecompass_index_repo', {
        localPath: newRepoDir
      });
      const body = JSON.parse(text) as {
        repoId: string;
        name: string;
        status: string;
        localPath: string;
        pollHint?: string;
      };
      expect(body.repoId).toBeTruthy();
      expect(body.status).toBe('indexing');
      expect(body.localPath).toBe(newRepoDir);
      expect(body.pollHint).toContain('codecompass_list_repos');

      // Poll list_repos until the background index flips to ready.
      const listed = await rawCallTool(clientTransport, 'codecompass_list_repos', {});
      const listBody = JSON.parse(listed.text) as {
        repos: Array<{ id: string; status: string; localPath: string; error?: string }>;
      };
      const row = listBody.repos.find((entry) => entry.id === body.repoId);
      expect(row).toBeDefined();
      expect(['indexing', 'ready']).toContain(row!.status);
      expect(row!.localPath).toBe(newRepoDir);

      // Eventually-ready: poll up to ~20s, then the repoId is fully usable.
      let ready = false;
      for (let attempt = 0; attempt < 100 && !ready; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        const poll = await rawCallTool(clientTransport, 'codecompass_list_repos', {});
        const pollBody = JSON.parse(poll.text) as {
          repos: Array<{ id: string; status: string; error?: string; symbolCount?: number }>;
        };
        const polled = pollBody.repos.find((entry) => entry.id === body.repoId);
        if (polled?.status === 'ready') {
          ready = true;
          expect(polled.symbolCount).toBeGreaterThan(0);
        } else if (polled?.status === 'error') {
          throw new Error(`index failed: ${polled.error ?? 'unknown'}`);
        }
      }
      expect(ready).toBe(true);

      // The newly indexed repo is usable by other tools.
      const dash = await rawCallTool(clientTransport, 'codecompass_get_dashboard', {
        repoId: body.repoId
      });
      expect(JSON.parse(dash.text).repoId).toBe(body.repoId);
    } finally {
      await server.close();
    }
  }, 30_000);

  it('tools/call codecompass_index_repo rejects a non-existent local path without leaving a record', async () => {
    const { deps } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const response = await rawRequest(clientTransport, 'tools/call', {
        name: 'codecompass_index_repo',
        arguments: { localPath: '/nonexistent/path/xyz' }
      });
      expect(response.result.isError).toBe(true);
      expect(response.result.content[0].text).toContain('not a directory');
      // Pre-check gate: the failure happens before any DB row, so no zombie
      // indexing record may linger in list_repos.
      const listed = await rawCallTool(clientTransport, 'codecompass_list_repos', {});
      const listBody = JSON.parse(listed.text) as {
        repos: Array<{ localPath: string }>;
      };
      expect(listBody.repos.some((entry) => entry.localPath === '/nonexistent/path/xyz')).toBe(false);
    } finally {
      await server.close();
    }
  });

  it('tools/call codecompass_index_repo rejects when both url and localPath are provided', async () => {
    const { deps } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const response = await rawRequest(clientTransport, 'tools/call', {
        name: 'codecompass_index_repo',
        arguments: { url: 'https://github.com/org/repo.git', localPath: '/some/path' }
      });
      expect(response.result.isError).toBe(true);
      expect(response.result.content[0].text).toContain('not both');
    } finally {
      await server.close();
    }
  });

  it('tools/call codecompass_index_repo rejects when neither url nor localPath is provided', async () => {
    const { deps } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const response = await rawRequest(clientTransport, 'tools/call', {
        name: 'codecompass_index_repo',
        arguments: {}
      });
      expect(response.result.isError).toBe(true);
      expect(response.result.content[0].text).toContain('Either url');
    } finally {
      await server.close();
    }
  });

  it('tools/call codecompass_remove_repo deletes a ready repo and cascades its index data', async () => {
    const { deps, repo } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);

      // Symbols/chunks exist for the repo before removal.
      expect(deps.repoqa.listSymbols(repo.id).length).toBeGreaterThan(0);

      const { text } = await rawCallTool(clientTransport, 'codecompass_remove_repo', {
        repoId: repo.id
      });
      const body = JSON.parse(text) as { removed: boolean; repoId: string };
      expect(body.removed).toBe(true);
      expect(body.repoId).toBe(repo.id);

      // Catalog row gone, index data cascade-deleted.
      expect(deps.repoqa.getRepo(repo.id)).toBeUndefined();
      expect(deps.repoqa.listSymbols(repo.id)).toHaveLength(0);

      const listed = await rawCallTool(clientTransport, 'codecompass_list_repos', {});
      const listBody = JSON.parse(listed.text) as { repos: Array<{ id: string }> };
      expect(listBody.repos.some((entry) => entry.id === repo.id)).toBe(false);
    } finally {
      await server.close();
    }
  });

  it('tools/call codecompass_remove_repo refuses while the repo is indexing', async () => {
    const { deps } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const newRepoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'remove-repo-'));
      registerCleanup(async () => fs.rm(newRepoDir, { recursive: true, force: true }));
      await makeSpringRepo(newRepoDir);

      const { text } = await rawCallTool(clientTransport, 'codecompass_index_repo', {
        localPath: newRepoDir
      });
      const body = JSON.parse(text) as { repoId: string; status: string };
      expect(body.status).toBe('indexing');

      // Force the row to stay indexing regardless of how fast the background
      // index finishes, so the refusal path is deterministic.
      deps.repoqa.updateRepoStatus(body.repoId, 'indexing');
      const response = await rawRequest(clientTransport, 'tools/call', {
        name: 'codecompass_remove_repo',
        arguments: { repoId: body.repoId }
      });
      expect(response.result.isError).toBe(true);
      expect(response.result.content[0].text).toContain('still indexing');

      // The row survives the refused removal.
      expect(deps.repoqa.getRepo(body.repoId)).toBeDefined();

      // Drain the fire-and-forget index started above before the harness
      // closes the DB — an index still running past cleanup would hit
      // "database connection is not open" as an unhandled error (CI flake).
      await untilAsync(async () => {
        const row = deps.repoqa.getRepo(body.repoId);
        return row?.status === 'ready' || row?.status === 'error';
      });
    } finally {
      await server.close();
    }
  }, 30_000);

  it('tools/call codecompass_remove_repo rejects an unknown repoId', async () => {
    const { deps } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const response = await rawRequest(clientTransport, 'tools/call', {
        name: 'codecompass_remove_repo',
        arguments: { repoId: 'repo-does-not-exist' }
      });
      expect(response.result.isError).toBe(true);
      expect(response.result.content[0].text).toContain('Repo not found');
    } finally {
      await server.close();
    }
  });

  it('tools/call codecompass_reverse_deps returns deterministic who-uses callers', async () => {
    const { deps, repo } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const { text } = await rawCallTool(clientTransport, 'codecompass_reverse_deps', {
        repoId: repo.id,
        symbolOrMethod: 'findAll'
      });
      const body = JSON.parse(text) as {
        target: { name: string };
        callers: Array<{ method: string }>;
        count: number;
      };
      expect(body.target.name).toBe('findAll');
      expect(body.count).toBeGreaterThan(0);
      expect(body.callers.map((caller) => caller.method)).toContain('findOrders');
    } finally {
      await server.close();
    }
  });

  it('tools/call codecompass_trace_call_chain returns ordered hops with source locations', async () => {
    const { deps, repo } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const { response, text } = await rawCallTool(clientTransport, 'codecompass_trace_call_chain', {
        repoId: repo.id,
        symbolOrMethod: 'listOrders'
      });
      expect(response.result.isError).toBeUndefined();
      const hops = JSON.parse(text);
      expect(hops.map((hop: { method: string }) => hop.method)).toEqual([
        'listOrders',
        'findOrders',
        'findAll'
      ]);
      expect(hops[0]).toMatchObject({
        file: 'src/main/java/com/demo/OrdersController.java',
        line: expect.any(Number),
        break: false,
        reason: null
      });
      expect(hops.every((hop: { file: string }) => hop.file.startsWith('src/main/java/'))).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('tools/call codecompass_get_dashboard aggregates the cockpit', async () => {
    const { deps, repo } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const { text } = await rawCallTool(clientTransport, 'codecompass_get_dashboard', {
        repoId: repo.id
      });
      const dash = JSON.parse(text);
      expect(dash.repoId).toBe(repo.id);
      expect(dash.scale).toMatchObject({ routes: 1, services: 1, repositories: 1 });
      expect(dash.scale.methods).toBeGreaterThanOrEqual(3);
      expect(dash.config.maskedValues).toBe(true);
      expect(dash.topApis[0].hops).toEqual(['listOrders', 'findOrders', 'findAll']);
    } finally {
      await server.close();
    }
  });

  it('tools/call codecompass_get_config_evidence never leaks values and matches queries', async () => {
    const { deps, repo } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const { text } = await rawCallTool(clientTransport, 'codecompass_get_config_evidence', {
        repoId: repo.id,
        query: 'datasource'
      });
      const body = JSON.parse(text);
      expect(body.note).toContain('never indexed');
      const keys = body.matchedKeys.map((entry: { key: string }) => entry.key);
      expect(keys).toContain('spring.datasource.password');
      // evidence is location-only: file + line, never the secret value
      expect(body.matchedKeys.every(
        (entry: { file: string; line: number }) => typeof entry.file === 'string' && typeof entry.line === 'number'
      )).toBe(true);
      expect(text).not.toContain('supersecret');
      expect(text).not.toContain('8080');
    } finally {
      await server.close();
    }
  });

  it('tools/call codecompass_get_config_evidence without a query returns all config keys', async () => {
    const { deps, repo } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const { text } = await rawCallTool(clientTransport, 'codecompass_get_config_evidence', {
        repoId: repo.id
      });
      const body = JSON.parse(text);
      expect(body.totalMatched).toBeGreaterThanOrEqual(5);
      expect(body.matchedKeys.map((entry: { key: string }) => entry.key)).toContain('server.port');
    } finally {
      await server.close();
    }
  });

  it('tools/call codecompass_get_tours returns the deterministic onboarding tours', async () => {
    const { deps, repo } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const { text } = await rawCallTool(clientTransport, 'codecompass_get_tours', {
        repoId: repo.id
      });
      const body = JSON.parse(text);
      // v0.18 honest degradation: empty-step shells are filtered out — the
      // Spring fixture has no @RestControllerAdvice, so error-handling is gone.
      expect(body.tours.map((tour: { id: string }) => tour.id)).toEqual([
        'auth-chain',
        'main-flow'
      ]);
      const main = body.tours.find((tour: { id: string }) => tour.id === 'main-flow');
      expect(main.steps.length).toBeGreaterThan(0);
      expect(main.steps[0]).toMatchObject({
        filePath: expect.any(String),
        lineNumber: expect.any(Number),
        symbol: expect.any(String)
      });
      expect(main.mermaid).toContain('flowchart');
    } finally {
      await server.close();
    }
  });

  it('tools/call codecompass_scan returns the four candidate buckets with anchors', async () => {
    const { deps, repo } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const { text } = await rawCallTool(clientTransport, 'codecompass_scan', {
        repoId: repo.id
      });
      const body = JSON.parse(text) as {
        repoId: string;
        buckets: Array<{
          id: string;
          nextAction: string;
          total: number;
          items: Array<{ symbol: string; filePath: string; line: number; detail: string }>;
        }>;
      };
      expect(body.repoId).toBe(repo.id);
      expect(body.buckets.map((bucket) => bucket.id)).toEqual([
        'orphanedPublic',
        'hubs',
        'oversized',
        'deepChains',
        'oversizedFiles'
      ]);
      for (const bucket of body.buckets) {
        // Issue 05: empty buckets carry a neutral action, not a tool pointer.
        if (bucket.total === 0) {
          expect(bucket.nextAction).not.toContain('codecompass_');
        } else {
          expect(bucket.nextAction).toContain('codecompass_');
        }
        for (const item of bucket.items) {
          expect(item.filePath).toBeTruthy();
          expect(item.line).toBeGreaterThan(0);
          expect(item.detail).toBeTruthy();
        }
      }
      // The Spring fixture has a route→service→repository chain, so hubs and
      // deepChains are populated; every item of the orphan bucket carries the
      // zero-caller evidence.
      const hubs = body.buckets.find((bucket) => bucket.id === 'hubs')!;
      expect(hubs.items.length).toBeGreaterThan(0);
      const orphans = body.buckets.find((bucket) => bucket.id === 'orphanedPublic')!;
      for (const item of orphans.items) {
        expect(item.detail).toContain('0 static callers');
      }
    } finally {
      await server.close();
    }
  });

  it('tools/call codecompass_get_tours degrades honestly on a repo without routes', async () => {
    const { deps } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      // Pure-Python fixture: no @RestController symbols, no routes at all.
      const pyRepoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tours-py-'));
      registerCleanup(async () => fs.rm(pyRepoDir, { recursive: true, force: true }));
      await fs.writeFile(
        path.join(pyRepoDir, 'app.py'),
        [
          'from bottle import Bottle, run',
          '',
          'app = Bottle()',
          '',
          '@app.route("/pets")',
          'def list_pets():',
          '    return {"pets": []}',
          '',
          'run(app, host="localhost", port=8080)',
          ''
        ].join('\n')
      );

      const { text } = await rawCallTool(clientTransport, 'codecompass_index_repo', {
        localPath: pyRepoDir
      });
      const indexed = JSON.parse(text) as { repoId: string; status: string };
      expect(indexed.status).toBe('indexing');

      // Wait until ready, then ask for tours.
      let repoReady = false;
      for (let attempt = 0; attempt < 100 && !repoReady; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        const poll = await rawCallTool(clientTransport, 'codecompass_list_repos', {});
        const pollBody = JSON.parse(poll.text) as { repos: Array<{ id: string; status: string }> };
        repoReady = pollBody.repos.some(
          (entry) => entry.id === indexed.repoId && entry.status === 'ready'
        );
      }
      expect(repoReady).toBe(true);

      const { text: toursText } = await rawCallTool(clientTransport, 'codecompass_get_tours', {
        repoId: indexed.repoId
      });
      const toursBody = JSON.parse(toursText) as { tours: unknown[]; note?: string };
      expect(toursBody.tours).toEqual([]);
      // Issue 17 — the note names what each tour needs, per repo shape, instead of
      // claiming the feature is Java-only (a TS repo now gets middleware/mount tours).
      expect(toursBody.note).toContain('No entry patterns detected');
      expect(toursBody.note).toContain('app.use(fn)');
    } finally {
      await server.close();
    }
  }, 30_000);

  it('tools/call codecompass_get_subgraph_context extracts masked Graph RAG context', async () => {
    const { deps, repo } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const { text } = await rawCallTool(
        clientTransport,
        'codecompass_get_subgraph_context',
        {
          repoId: repo.id,
          query: 'listOrders',
          maxTokens: 2000
        }
      );
      const body = JSON.parse(text) as {
        context: {
          start: { name: string };
          nodes: Array<{ name: string; direction: string }>;
          tokenCount: number;
          truncated: boolean;
          text: string;
        };
      };
      expect(body.context.start.name).toBe('listOrders');
      expect(body.context.nodes.length).toBeGreaterThan(1);
      expect(body.context.nodes.map((node) => node.name)).toEqual(
        expect.arrayContaining(['findOrders', 'findAll'])
      );
      expect(body.context.text).toContain('findAll');
      expect(body.context.tokenCount).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  });

  it('tools/call returns structured isError results for unknown repos and bad args', async () => {
    const { deps, repo } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);

      const missing = await rawRequest(clientTransport, 'tools/call', {
        name: 'codecompass_trace_call_chain',
        arguments: { repoId: 'repo-missing', symbolOrMethod: 'listOrders' }
      });
      expect(missing.result.isError).toBe(true);
      expect(missing.result.content[0].text).toContain('Repo not found');

      const notReady = await rawRequest(clientTransport, 'tools/call', {
        name: 'codecompass_get_dashboard',
        arguments: { repoId: repo.id }
      });
      expect(notReady.result.isError).toBeUndefined();

      const badArgs = await rawRequest(clientTransport, 'tools/call', {
        name: 'codecompass_trace_call_chain',
        arguments: { repoId: repo.id }
      });
      expect(badArgs.result.isError).toBe(true);
      expect(badArgs.result.content[0].text.toLowerCase()).toContain('validation');
    } finally {
      await server.close();
    }
  });
});

/** Ticket 25.2 — wrapped-return STRICT repo (mirrors the gate's demo-conflict): 5/5 route
 * methods return ApiResult<T> over a field-injection backdrop. An EXTEND goal asking for
 * bare returns must collide into the structured conventionConflict payload. */
async function makeConflictRepo(root: string): Promise<void> {
  const pkg = path.join(root, 'src', 'main', 'java', 'com', 'demo', 'order');
  await fs.mkdir(pkg, { recursive: true });
  await fs.writeFile(path.join(root, 'pom.xml'), '<project/>\n');
  for (let index = 0; index < 4; index += 1) {
    await fs.writeFile(
      path.join(pkg, `FieldService${index}.java`),
      'package com.demo.order;\n' +
        'public class FieldService' + index + ' {\n' +
        '  @Autowired\n' +
        '  private OrderRepository orderRepository;\n' +
        '  public String doWork' + index + '() {\n' +
        '    return "v' + index + '";\n' +
        '  }\n' +
        '}\n'
    );
  }
  await fs.writeFile(
    path.join(pkg, 'OrderRepository.java'),
    'package com.demo.order;\npublic class OrderRepository {}\n'
  );
  await fs.writeFile(
    path.join(pkg, 'OrderController.java'),
    'package com.demo.order;\n' +
      '@RestController\n' +
      'public class OrderController {\n' +
      '  public ApiResult<String> list() { return ApiResult.ok(); }\n' +
      '  public ApiResult<String> get() { return ApiResult.ok(); }\n' +
      '  public ApiResult<String> create() { return ApiResult.ok(); }\n' +
      '  public ApiResult<String> update() { return ApiResult.ok(); }\n' +
      '  public ApiResult<String> delete() { return ApiResult.ok(); }\n' +
      '}\n'
  );
}

describe('Issue 25 / Ticket 25.2 - get_conventions + plan_evolution over MCP', () => {
  it('tools/call codecompass_get_conventions returns the profile with validated anchors and arbitrates neighbor-first', async () => {
    const { deps, repo } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const started = Date.now();
      const { text } = await rawCallTool(clientTransport, 'codecompass_get_conventions', {
        repoId: repo.id,
        targetSymbol: 'OrderService'
      });
      const elapsed = Date.now() - started;
      const body = JSON.parse(text) as {
        repoId: string;
        neighborPackage?: string;
        axes: Array<{
          axis: string;
          supported?: boolean;
          verdict?: string;
          primary?: string;
          anchors?: Array<{ file: string; line: number; symbol?: string }>;
        }>;
      };
      expect(body.repoId).toBe(repo.id);
      // Neighbor-first arbitration: the target's package becomes the neighborhood.
      expect(body.neighborPackage).toBe('com.demo');
      expect(body.axes.length).toBeGreaterThan(0);
      // The Spring fixture returns String everywhere - the wrapping axis decides bare.
      const wrapping = body.axes.find((axis) => axis.axis === 'return_wrapping');
      expect(wrapping?.supported).toBe(true);
      // `primary` is the machine-readable mirror; `verdict` is the human sentence.
      expect(wrapping?.primary).toBe('bare');
      expect(wrapping?.verdict).toContain('bare');
      for (const anchor of wrapping?.anchors ?? []) {
        // Zero-Hallucination Contract: every anchor is a physical file:line.
        expect(anchor.file).toBeTruthy();
        expect(anchor.line).toBeGreaterThan(0);
      }
      // Ruling 5 - ADR-0016 sync budget: a pure-AST profile stays well under 5s.
      expect(elapsed).toBeLessThan(5000);
      // Issue 07 masking invariant: the engine output never carries config values.
      expect(text).not.toContain('supersecret');
    } finally {
      await server.close();
    }
  });

  it('tools/call codecompass_plan_evolution EXTEND returns conventions + blast radius inside the sync budget', async () => {
    const { deps, repo } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const started = Date.now();
      const { text } = await rawCallTool(clientTransport, 'codecompass_plan_evolution', {
        repoId: repo.id,
        intentType: 'EXTEND',
        targetSymbolOrModule: 'OrderService',
        extensionGoal: 'record extension metrics'
      });
      const elapsed = Date.now() - started;
      const body = JSON.parse(text) as {
        intentType: string;
        riskLevel: string;
        blastRadius: { orphanedSymbols: unknown[] };
        conventions?: { axes: unknown[] };
        transactionBoundaries: unknown[];
        scaffoldTemplates?: Array<{ suggestedPattern: string }>;
      };
      expect(body.intentType).toBe('EXTEND');
      expect(['HIGH', 'MEDIUM', 'LOW']).toContain(body.riskLevel);
      expect(body.blastRadius).toBeTruthy();
      // ADR-0014: the EXTEND plan carries the neighbor-first convention profile.
      expect(Array.isArray(body.conventions?.axes)).toBe(true);
      expect(Array.isArray(body.transactionBoundaries)).toBe(true);
      expect(Array.isArray(body.scaffoldTemplates)).toBe(true);
      // Ruling 5 - the whole plan is one synchronous bounded call (no job id, no polling).
      expect(elapsed).toBeLessThan(5000);
      expect(text).not.toContain('supersecret');
    } finally {
      await server.close();
    }
  });

  it('tools/call codecompass_plan_evolution fails closed with the structured conventionConflict payload', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'repoqa-mcp-conflict-'));
    const repoRoot = path.join(dir, 'repo');
    await makeConflictRepo(repoRoot);
    const { deps, repo } = await bootHarness(dir, repoRoot);
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const { response, text } = await rawCallTool(clientTransport, 'codecompass_plan_evolution', {
        repoId: repo.id,
        intentType: 'EXTEND',
        targetSymbolOrModule: 'FieldService0',
        extensionGoal: '直接返回裸数据,不要包装'
      });
      // A structured result - not a JSON-RPC error, not a bare exception string.
      expect(response.result.isError).toBeFalsy();
      const body = JSON.parse(text) as {
        error: string;
        conventionConflict: {
          axis: string;
          verdict: string;
          coverage: { match: number; total: number };
          anchors: Array<{ file: string; line: number; symbol?: string }>;
          suggestion: string;
        };
      };
      expect(body.error).toContain('Convention conflict');
      expect(body.conventionConflict.axis).toBe('return_wrapping');
      expect(body.conventionConflict.verdict).toContain('ApiResult');
      expect(body.conventionConflict.coverage.total).toBeGreaterThan(0);
      for (const anchor of body.conventionConflict.anchors) {
        expect(anchor.file).toBeTruthy();
        expect(anchor.line).toBeGreaterThan(0);
      }
      expect(body.conventionConflict.suggestion).toContain('ApiResult');

      // Dual-surface parity: the legacy tool surfaces the same structured payload.
      const legacy = await rawCallTool(clientTransport, 'codecompass_module_evolution', {
        repoId: repo.id,
        intentType: 'EXTEND',
        targetSymbolOrModule: 'FieldService0',
        extensionGoal: '直接返回裸数据,不要包装'
      });
      expect(legacy.response.result.isError).toBeFalsy();
      const legacyBody = JSON.parse(legacy.text);
      expect(legacyBody.conventionConflict.axis).toBe('return_wrapping');
    } finally {
      await server.close();
    }
  });

  it('tools/call codecompass_plan_evolution rejects a non-physical intentType and the legacy tool is marked deprecated', async () => {
    const { deps, repo } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const { response, text } = await rawCallTool(clientTransport, 'codecompass_plan_evolution', {
        repoId: repo.id,
        intentType: 'REFACTOR_EVERYTHING',
        targetSymbolOrModule: 'OrderService'
      });
      // NLU stays host-side: only EXTEND/DEPRECATE are physical intents.
      expect(response.result.isError).toBe(true);
      expect(text).toContain('intentType must be EXTEND or DEPRECATE');

      // Ruling 3 - the legacy tool keeps its old behavior behind a deprecation note.
      const meta = MCP_TOOLS.find((tool) => tool.name === 'codecompass_module_evolution')!;
      expect(
        meta.description.startsWith('[Deprecated: Superseded by codecompass_plan_evolution]')
      ).toBe(true);
      const plan = MCP_TOOLS.find((tool) => tool.name === 'codecompass_plan_evolution')!;
      expect(plan.description).toContain('codecompass_module_evolution');
      expect(plan.inputSchema.required).toEqual(['repoId', 'intentType', 'targetSymbolOrModule']);
    } finally {
      await server.close();
    }
  });
});

describe('Phase 5 MCP PR impact', () => {
  it('tools/call codecompass_get_pr_impact only runs inside an indexed repo', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'repoqa-mcp-pr-'));
    const repoDir = path.join(dir, 'repo');
    const { base, head } = await makePrFixtureRepo(repoDir);

    const { deps, repo } = await setupIndexedRepo(repoDir);
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const { text } = await rawCallTool(clientTransport, 'codecompass_get_pr_impact', {
        repoPath: repo.localPath,
        base,
        head
      });
      const parsed = JSON.parse(text) as { schemaVersion: number; repoName: string; affectedApis: unknown[] };
      expect(parsed.schemaVersion).toBe(1);
      expect(parsed.repoName).toBe('repo');
      expect(parsed.affectedApis.length).toBeGreaterThan(0);

      const outside = await rawRequest(clientTransport, 'tools/call', {
        name: 'codecompass_get_pr_impact',
        arguments: {
          repoPath: path.join(dir, 'outside'),
          base,
          head
        }
      });
      expect(outside.result.isError).toBe(true);
      expect(outside.result.content[0].text).toContain('outside the indexed repos');
    } finally {
      await server.close();
    }
  }, 30_000);
});

describe('Issue 20 MCP CLI wiring', () => {
  it('parses `codecompass mcp <path>` as the mcp subcommand', () => {
    expect(parseArgs(['mcp', 'C:/repos/demo'])).toEqual({
      ok: true,
      args: {
        command: 'mcp',
        targetPath: 'C:/repos/demo',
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
      }
    });
    expect(parseArgs(['mcp', '--data-dir', 'D:/data', 'C:/repos/demo'])).toMatchObject({
      ok: true,
      args: { command: 'mcp', dataDir: 'D:/data', targetPath: 'C:/repos/demo' }
    });
    expect(parseArgs(['mcp'])).toMatchObject({ ok: true, args: { command: 'mcp' } });
  });

  it('`codecompass mcp <path>` auto-indexes and serves tools until the client disconnects', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'repoqa-mcp-cli-'));
    const repoDir = path.join(dir, 'repo');
    const dataDir = path.join(dir, 'data');
    await makeSpringRepo(repoDir);
    await fs.mkdir(dataDir, { recursive: true });
    registerCleanup(async () => fs.rm(dir, { recursive: true, force: true }));

    const logs: string[] = [];
    let remote: InMemoryTransport | undefined;

    const run = runCli(['mcp', '--data-dir', dataDir, repoDir], {
      log: (line) => logs.push(line),
      mcpTransport: () => {
        const pair = InMemoryTransport.createLinkedPair();
        remote = pair[0];
        return pair[1];
      }
    });

    try {
      // runMcpServer indexes the target repo before serving — wait for the log.
      await waitFor(() => logs.some((line) => line.includes('indexed')), 20_000);
      expect(logs.some((line) => line.includes('indexed') && line.includes('status=ready'))).toBe(true);

      const repoName = path.basename(repoDir);
      // The running CLI answers real JSON-RPC tools/call over the linked transport.
      await rawInitialize(remote!);
      const { response, text } = await rawCallTool(remote!, 'codecompass_trace_call_chain', {
        repoId: repoName,
        symbolOrMethod: 'listOrders'
      });
      expect(response.result.isError).toBeUndefined();
      const hops = JSON.parse(text);
      expect(hops.map((hop: { method: string }) => hop.method)).toEqual([
        'listOrders',
        'findOrders',
        'findAll'
      ]);
      expect(logs.some((line) => line.includes('server ready on stdio'))).toBe(true);

      // Disconnect the client: runCli resolves with no HTTP server started.
      await remote!.close();
      const result = await run;
      expect(result.server).toBeNull();
      expect(result.cockpitUrl).toBeNull();
      expect(logs.some((line) => line.includes(`indexed "${repoName}"`))).toBe(true);
    } finally {
      await remote?.close().catch(() => {});
    }
  }, 30_000);
});

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Poll an async predicate until it returns true (used to drain background tasks). */
async function untilAsync(
  predicate: () => Promise<boolean>,
  timeoutMs = 20_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error('untilAsync timed out');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe('Issue 07 MCP contract correctness', () => {
  it('initialize carries non-empty instructions covering the ADR-0016 polling contract', async () => {
    const { deps } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      const init = await rawInitialize(clientTransport);
      const instructions = init.result.instructions as string;
      expect(typeof instructions).toBe('string');
      expect(instructions.length).toBeGreaterThan(200);
      // The async contract used to live only inside index_repo's description,
      // so a client that started with another tool could never learn it.
      expect(instructions).toContain('list_repos');
      expect(instructions).toContain('indexing');
      expect(instructions).toMatch(/index_repo/);
      expect(instructions).toBe(MCP_SERVER_INSTRUCTIONS);
    } finally {
      await server.close();
    }
  });

  it('every declared parameter type maps to a concrete zod type (no unknown fallback)', () => {
    // Fail-closed guard: adding a parameter of an unmapped type must throw at
    // schema-build time rather than silently validating as ZodUnknown, which is
    // how maxTokens ended up accepting "500" / {} / true / [1,2].
    const mapped = new Set(['string', 'number', 'boolean', 'array']);
    const unmapped: string[] = [];
    for (const tool of MCP_TOOLS) {
      for (const [key, spec] of Object.entries(tool.inputSchema.properties)) {
        if (!mapped.has(spec.type)) unmapped.push(`${tool.name}.${key}:${spec.type}`);
      }
    }
    expect(unmapped).toEqual([]);
  });

  it('rejects a non-numeric maxTokens at the schema layer instead of coercing it', async () => {
    const { deps } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      // The SDK surfaces input-validation failures as a tool result with
      // isError:true (McpError is caught and wrapped by the call handler), not
      // as a JSON-RPC `error` — so the discriminator is the validation message.
      const bad = await rawRequest(clientTransport, 'tools/call', {
        name: 'codecompass_get_subgraph_context',
        arguments: { repoId: 'nope', query: 'x', maxTokens: '500' }
      });
      const badText = bad.result?.content?.[0]?.text ?? '';
      expect(bad.result?.isError).toBe(true);
      expect(badText).toContain('Input validation error');

      const good = await rawRequest(clientTransport, 'tools/call', {
        name: 'codecompass_get_subgraph_context',
        arguments: { repoId: 'nope', query: 'x', maxTokens: 500 }
      });
      const goodText = good.result?.content?.[0]?.text ?? '';
      expect(goodText).not.toContain('Input validation error');
    } finally {
      await server.close();
    }
  });

  it('textResult masks credentials at the egress layer (all 17 tools share it)', () => {
    // Fixtures are assembled at runtime, never written as literals (the repo's
    // masking engine scans its own source, and static keys trip that scan).
    const awsKey = 'AKIA' + 'A'.repeat(16);
    const payload = {
      filePath: 'src/main/java/OwnerController.java',
      line: 42,
      // eslint-disable-next-line no-useless-concat
      env: 'password=' + 'hu' + 'nter2',
      credential: awsKey
    };

    const { content } = textResult(payload);
    const text = content[0].text;

    expect(text).not.toContain(awsKey);
    expect(text).not.toContain('hunter2');
    expect(text).toContain('src/main/java/OwnerController.java');
    expect(text).toContain('42');
    // Masking must not shred the payload into something unreadable.
    expect(() => JSON.parse(text)).not.toThrow();
  });
});

describe('Issue 12 MCP audit log (评估维 E-M12)', () => {
  /** Read every audit row written under a data dir, oldest file first. */
  async function readAuditRows(dataDir: string): Promise<Array<Record<string, unknown>>> {
    const logDir = path.join(dataDir, 'logs');
    const files = (await fs.readdir(logDir)).filter((file) => file.endsWith('.jsonl')).sort();
    const rows: Array<Record<string, unknown>> = [];
    for (const file of files) {
      const text = await fs.readFile(path.join(logDir, file), 'utf8');
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        rows.push(JSON.parse(line) as Record<string, unknown>);
      }
    }
    return rows;
  }

  it('records tool name, duration, sizes and result for every call, with masked args', async () => {
    const { deps, repo } = await setupIndexedRepo();
    const logger = new ServerLogger(deps.dataDir, 'info');
    const { server, clientTransport } = await startServerPair({ ...deps, logger });
    try {
      await rawInitialize(clientTransport);
      // Fixture assembled at runtime (the repo masks its own source: static
      // credential literals trip the masking scan).
      const secret = 'AKIA' + 'A'.repeat(16);
      await rawCallTool(clientTransport, 'codecompass_get_config_evidence', {
        repoId: repo.id,
        query: `password=${secret}`
      });

      const rows = await readAuditRows(deps.dataDir);
      const row = rows.find((entry) => entry.msg === 'tool_call');
      expect(row, JSON.stringify(rows)).toBeDefined();
      expect(row!.scope).toBe('mcp');
      expect(row!.tool).toBe('codecompass_get_config_evidence');
      expect(row!.ok).toBe(true);
      expect(typeof row!.durationMs).toBe('number');
      expect(row!.repoId).toBe(repo.id);
      expect(row!.resultBytes as number).toBeGreaterThan(0);
      // 入参/出参 are recorded, and the sink's sanitize masked the credential.
      expect(typeof row!.args).toBe('string');
      expect(String(row!.args)).toContain('repoId');
      expect(String(row!.args)).toContain('[REDACTED');
      expect(JSON.stringify(row)).not.toContain(secret);
      expect(JSON.stringify(row)).not.toContain('hunter2');
    } finally {
      await server.close();
    }
  });

  it('records failures with ok:false and the error message, then still surfaces the error', async () => {
    const { deps } = await setupIndexedRepo();
    const logger = new ServerLogger(deps.dataDir, 'info');
    const { server, clientTransport } = await startServerPair({ ...deps, logger });
    try {
      await rawInitialize(clientTransport);
      const bad = await rawRequest(clientTransport, 'tools/call', {
        name: 'codecompass_trace_call_chain',
        arguments: { repoId: 'no-such-repo', symbolOrMethod: 'nope' }
      });
      // Protocol behaviour unchanged: the failure still reaches the client.
      expect(bad.result?.isError ?? Boolean(bad.error)).toBeTruthy();

      const rows = await readAuditRows(deps.dataDir);
      const failed = rows.find((entry) => entry.msg === 'tool_call' && entry.ok === false);
      expect(failed, JSON.stringify(rows)).toBeDefined();
      expect(failed!.tool).toBe('codecompass_trace_call_chain');
      expect(typeof failed!.error).toBe('string');
      expect(failed!.resultBytes).toBe(0);
    } finally {
      await server.close();
    }
  });

  it('writes nothing when no logger is injected (unit tests stay hermetic)', async () => {
    const { deps } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      await rawCallTool(clientTransport, 'codecompass_list_repos', {});
      const logDir = path.join(deps.dataDir, 'logs');
      const exists = await fs
        .readdir(logDir)
        .then((files) => files.filter((file) => file.endsWith('.jsonl')).length)
        .catch(() => 0);
      expect(exists).toBe(0);
    } finally {
      await server.close();
    }
  });
});

/* ------------------------------------------------------------------ */
/* 票 01 — tool annotations                                            */
/* ------------------------------------------------------------------ */

describe('票 01 MCP tool annotations', () => {
  it('annotates 15 read-only tools, remove_repo destructive, index_repo non-idempotent', () => {
    for (const tool of MCP_TOOLS) {
      if (tool.name === 'codecompass_remove_repo') {
        expect(tool.annotations).toEqual({ destructiveHint: true });
      } else if (tool.name === 'codecompass_index_repo') {
        expect(tool.annotations).toEqual({ idempotentHint: false });
      } else {
        expect(tool.annotations).toEqual({ readOnlyHint: true });
      }
    }
  });

  it('ships annotations on the tools/list wire payload', async () => {
    const { deps } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const response = await rawRequest(clientTransport, 'tools/list', {});
      const tools = response.result.tools as Array<{
        name: string;
        annotations?: Record<string, unknown>;
      }>;
      const byName = new Map(tools.map((tool) => [tool.name, tool.annotations]));
      expect(byName.get('codecompass_list_repos')).toEqual({ readOnlyHint: true });
      expect(byName.get('codecompass_remove_repo')).toEqual({ destructiveHint: true });
      expect(byName.get('codecompass_index_repo')).toEqual({ idempotentHint: false });
    } finally {
      await server.close();
    }
  });
});

/* ------------------------------------------------------------------ */
/* 票 02 — isError error contract                                      */
/* ------------------------------------------------------------------ */

describe('票 02 isError error contract', () => {
  it('returns isError with a machine-readable payload for an unknown repoId', async () => {
    const { deps } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const { response, text } = await rawCallTool(clientTransport, 'codecompass_trace_call_chain', {
        repoId: 'no-such-repo',
        symbolOrMethod: 'listOrders'
      });
      expect(response.result.isError).toBe(true);
      const payload = JSON.parse(text) as { error: { code: string; message: string; hint?: string } };
      expect(payload.error.code).toBe('repo_not_found');
      expect(payload.error.message).toContain('no-such-repo');
      expect(payload.error.hint).toContain('codecompass_list_repos');
    } finally {
      await server.close();
    }
  });

  it('classifies a missing start symbol as symbol_not_found with a discovery hint', async () => {
    const { deps, repo } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const { response, text } = await rawCallTool(clientTransport, 'codecompass_trace_call_chain', {
        repoId: repo.id,
        symbolOrMethod: 'definitelyNotAMethodXYZ'
      });
      expect(response.result.isError).toBe(true);
      const payload = JSON.parse(text) as { error: { code: string; hint?: string } };
      expect(payload.error.code).toBe('symbol_not_found');
      expect(payload.error.hint).toContain('codecompass_scan');
    } finally {
      await server.close();
    }
  });

  it('classifies a bad argument as invalid_argument over the wire (bad maxTokens)', async () => {
    const { deps, repo } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const { response, text } = await rawCallTool(clientTransport, 'codecompass_get_subgraph_context', {
        repoId: repo.id,
        query: 'listOrders',
        maxTokens: -3
      });
      expect(response.result.isError).toBe(true);
      const payload = JSON.parse(text) as { error: { code: string; message: string } };
      expect(payload.error.code).toBe('invalid_argument');
      expect(payload.error.message).toContain('maxTokens');
    } finally {
      await server.close();
    }
  });

  it('errorResult keeps the R1 egress invariant and wraps exactly the structured fields', () => {
    const result = errorResult(
      new McpToolError('invalid_argument', 'repoId is required', 'Pass the repoId from codecompass_list_repos.')
    );
    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text) as {
      error: { code: string; message: string; hint: string };
    };
    expect(payload.error).toEqual({
      code: 'invalid_argument',
      message: 'repoId is required',
      hint: 'Pass the repoId from codecompass_list_repos.'
    });
  });
});

/* ------------------------------------------------------------------ */
/* 票 03 — index progress notifications                                */
/* ------------------------------------------------------------------ */

describe('票 03 index progress notifications', () => {
  it('forwards bus events for the target repo and detaches once indexing settles', async () => {
    const bus = new EventBus();
    const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
    let settle!: () => void;
    const indexing = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const extra: McpToolExtra = {
      _meta: { progressToken: 'tok-42' },
      sendNotification: async (notification) => {
        sent.push(notification as { method: string; params: Record<string, unknown> });
      }
    };

    forwardIndexProgress({ eventBus: bus } as McpDeps, extra, 'repo-1', indexing);

    // Forwarded: matching repo. Dropped: other repo, other event type.
    bus.emit({
      type: 'repoqa.index.progress',
      payload: { repoId: 'repo-1', percent: 42, phaseLabel: '解析源码', detail: 'fixture' }
    } as never);
    bus.emit({
      type: 'repoqa.index.progress',
      payload: { repoId: 'repo-other', percent: 99 }
    } as never);
    bus.emit({ type: 'repoqa.evolve.stage', payload: {} } as never);

    settle();
    // Flush the finally-callback microtasks before asserting.
    for (let i = 0; i < 5; i++) await Promise.resolve();

    const progress = sent.filter((n) => n.method === 'notifications/progress');
    expect(progress).toHaveLength(2);
    expect(progress[0].params).toEqual({
      progressToken: 'tok-42',
      progress: 42,
      total: 100,
      message: '解析源码 — fixture'
    });
    expect(progress[1].params).toMatchObject({ progressToken: 'tok-42', progress: 100 });

    // After settle the listener is detached: no further forwarding.
    bus.emit({
      type: 'repoqa.index.progress',
      payload: { repoId: 'repo-1', percent: 77 }
    } as never);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(sent).toHaveLength(2);
  });

  it('wires the settle notification through the real SDK stack under the caller token', async () => {
    const { deps: baseDeps } = await setupIndexedRepo();
    const deps = { ...baseDeps, eventBus: new EventBus() };
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const progress: Array<{ progressToken?: unknown; progress?: number }> = [];
      const inner = clientTransport.onmessage;
      clientTransport.onmessage = (message: unknown, extra: unknown) => {
        const msg = message as { method?: string; params?: { progressToken?: unknown; progress?: number } };
        if (msg?.method === 'notifications/progress') progress.push(msg.params ?? {});
        return (inner as (m: unknown, e: unknown) => void)?.(message, extra);
      };

      const dir2 = await fs.mkdtemp(path.join(os.tmpdir(), 'repoqa-mcp-progress-'));
      await makeSpringRepo(path.join(dir2, 'repo2'));
      registerCleanup(async () => fs.rm(dir2, { recursive: true, force: true }));

      const { response } = await rawCallTool(
        clientTransport,
        'codecompass_index_repo',
        { localPath: path.join(dir2, 'repo2') },
        { progressToken: 'tok-42' }
      );
      expect(response.result.isError).toBeUndefined();

      // Polling stays the authority; the additive channel settles with 100.
      await vi.waitFor(
        () => {
          expect(progress.some((p) => p.progressToken === 'tok-42' && p.progress === 100)).toBe(true);
        },
        { timeout: 15000 }
      );
    } finally {
      await server.close();
    }
  });

  it('sends nothing when the client did not ask for a progress token', async () => {
    const { deps: baseDeps, repo } = await setupIndexedRepo();
    const eventBus = new EventBus();
    const deps = { ...baseDeps, eventBus };
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const progress: Array<unknown> = [];
      const inner = clientTransport.onmessage;
      clientTransport.onmessage = (message: unknown, extra: unknown) => {
        if ((message as { method?: string })?.method === 'notifications/progress') progress.push(message);
        return (inner as (m: unknown, e: unknown) => void)?.(message, extra);
      };

      eventBus.emit({
        type: 'repoqa.index.progress',
        payload: { repoId: repo.id, percent: 50, phaseLabel: '解析源码' }
      } as never);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(progress).toEqual([]);
    } finally {
      await server.close();
    }
  });
});

describe('票 05 structuredContent + outputSchema (mcp-structured-output)', () => {
  /** zod-validate a structured payload against a tool's declared output shape. */
  function validates(name: string, structured: Record<string, unknown>): boolean {
    return z.object(MCP_OUTPUT_SCHEMAS[name]).safeParse(structured).success;
  }

  it('textResult derives the structured channel from the MASKED text (R1 parity)', () => {
    const secret = 'AKIA' + 'A'.repeat(16);
    const result = textResult({ note: `token=${secret}`, plain: 'hello' });
    expect(JSON.stringify(result.content)).not.toContain('AKIA');
    const structured = (result as { structuredContent?: Record<string, unknown> })
      .structuredContent;
    expect(structured).toBeDefined();
    expect(JSON.stringify(structured)).not.toContain('AKIA');
  });

  it('textResult wraps array payloads as { items } and keeps strings text-only', () => {
    const wrapped = textResult([{ a: 1 }]) as {
      structuredContent?: { items: unknown[] };
    };
    expect(wrapped.structuredContent).toEqual({ items: [{ a: 1 }] });
    const plain = textResult('plain string') as {
      content: Array<{ text: string }>;
      structuredContent?: unknown;
    };
    expect(plain.content[0].text).toBe('plain string');
    expect(plain.structuredContent).toBeUndefined();
  });

  it('MCP_OUTPUT_SCHEMAS covers all seventeen tools (ratchet: a missing entry silently ships unstructured)', () => {
    expect(Object.keys(MCP_OUTPUT_SCHEMAS).sort()).toEqual(MCP_TOOLS.map((tool) => tool.name).sort());
  });

  it('textResult keeps JSON validity through masking (quotes, backslashes, newlines, a secret)', () => {
    const secret = 'AKIA' + 'A'.repeat(16);
    const payload = {
      note: `token=${secret}`,
      tricky: 'say "hi" \\ and / break\nlines',
      中文: '中文值不受影响'
    };
    const result = textResult(payload) as {
      content: Array<{ text: string }>;
      structuredContent: Record<string, unknown>;
    };
    // Masking substitutions must never break the JSON envelope: the
    // structured channel IS the text, re-parsed — parity holds exactly.
    const reparsed = JSON.parse(result.content[0].text);
    expect(reparsed).toEqual(result.structuredContent);
    expect(JSON.stringify(result.structuredContent)).not.toContain('AKIA');
  });

  it('tools/list exposes outputSchema for every tool, rendered as an object JSON Schema', async () => {
    const { deps } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      const client = new Client({ name: 'repoqa-mcp-client', version: '0.0.1' });
      await client.connect(clientTransport);
      const tools = await client.listTools();
      expect(tools.tools).toHaveLength(MCP_TOOLS.length);
      for (const tool of tools.tools) {
        const outputSchema = tool.outputSchema as { type?: string } | undefined;
        expect(outputSchema, `${tool.name} is missing outputSchema`).toBeDefined();
        expect(outputSchema!.type).toBe('object');
      }
    } finally {
      await server.close();
    }
  });

  it('successful object payloads carry structuredContent that validates and matches the text channel', async () => {
    const { deps, repo } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const { text, structured } = await rawCallTool(clientTransport, 'codecompass_list_repos', {});
      expect(structured).toBeDefined();
      expect(validates('codecompass_list_repos', structured!)).toBe(true);
      // Same-source parity: the structured channel IS the masked text, re-parsed.
      expect(structured).toEqual(JSON.parse(text));
    } finally {
      await server.close();
    }
  });

  it('array payloads (trace_call_chain) wrap as { items } in the structured channel, text stays a bare array', async () => {
    const { deps, repo } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const { text, structured } = await rawCallTool(clientTransport, 'codecompass_trace_call_chain', {
        repoId: repo.id,
        symbolOrMethod: 'listOrders'
      });
      const hops = JSON.parse(text) as unknown[];
      expect(Array.isArray(hops)).toBe(true);
      expect(structured).toBeDefined();
      expect(structured!.items).toEqual(hops);
      expect(validates('codecompass_trace_call_chain', structured!)).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('error results (isError) never carry structuredContent', async () => {
    const { deps } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      const { response, structured } = await rawCallTool(clientTransport, 'codecompass_get_dashboard', {
        repoId: 'no-such-repo'
      });
      expect(response.result.isError).toBe(true);
      expect(structured).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it('the three tools without other wire coverage validate too (domain_radar / diagnose / refactor_plan)', async () => {
    const { deps, repo } = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(deps);
    try {
      await rawInitialize(clientTransport);
      // The SDK hard-validates every success against the declared outputSchema
      // (a mismatch throws before the result ships), so reaching a result at
      // all proves schema agreement; the parity check pins the same-source rule.
      const probes: Array<[string, Record<string, unknown>]> = [
        ['codecompass_domain_radar', { repoId: repo.id }],
        ['codecompass_diagnose', { repoId: repo.id, entrySymbol: 'listOrders' }],
        ['codecompass_refactor_plan', { repoId: repo.id, targetSymbol: 'listOrders', changeType: 'SIGNATURE_CHANGE' }]
      ];
      for (const [name, args] of probes) {
        const { text, structured } = await rawCallTool(clientTransport, name, args);
        expect(structured, `${name} returned no structuredContent`).toBeDefined();
        expect(validates(name, structured!)).toBe(true);
        expect(structured).toEqual(JSON.parse(text));
      }
    } finally {
      await server.close();
    }
  });
});

async function gitInitRepo(root: string): Promise<void> {
  await git(['init', '-q'], root);
  await git(['config', 'user.email', 'cc2@test.local'], root);
  await git(['config', 'user.name', 'CC2 Test'], root);
  await git(['add', '-A'], root);
  await git(['commit', '-q', '-m', 'initial'], root);
}

async function setupGitIndexedRepo(): Promise<TestHarness> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'repoqa-mcp-fresh-'));
  const repoDir = path.join(dir, 'repo');
  await makeSpringRepo(repoDir);
  await gitInitRepo(repoDir);
  return bootHarness(dir, repoDir);
}

async function waitForIndexSettled(harness: TestHarness, repoId: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const repo = harness.repoqa.getRepo(repoId);
    if (!repo || repo.status !== 'indexing') return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('CC-2 index freshness in MCP receipts', () => {
  it('object tools carry fresh top-level freshness in text and structuredContent', async () => {
    const harness = await setupGitIndexedRepo();
    const { server, clientTransport } = await startServerPair(harness.deps);
    try {
      await rawInitialize(clientTransport);
      const { text, structured } = await rawCallTool(
        clientTransport,
        'codecompass_get_dashboard',
        { repoId: harness.repo.id }
      );
      const parsed = JSON.parse(text);
      expect(parsed.freshness).toMatchObject({ state: 'fresh', reason: 'ok' });
      expect(parsed.freshness.indexedCommit).toBe(parsed.freshness.headCommit);
      expect(Number.isNaN(Date.parse(parsed.freshness.checkedAt))).toBe(false);
      expect(harness.repoqa.getRepo(harness.repo.id)!.indexedAt).toBeTruthy();
      expect(structured!.freshness).toEqual(parsed.freshness);
    } finally {
      await server.close();
    }
  });

  it('reports stale when HEAD advances past the indexed commit', async () => {
    const harness = await setupGitIndexedRepo();
    await fs.writeFile(path.join(harness.repo.localPath, 'README.md'), '# advanced\n');
    await git(['add', '-A'], harness.repo.localPath);
    await git(['commit', '-q', '-m', 'advance'], harness.repo.localPath);
    const { server, clientTransport } = await startServerPair(harness.deps);
    try {
      await rawInitialize(clientTransport);
      const { text } = await rawCallTool(clientTransport, 'codecompass_get_dashboard', {
        repoId: harness.repo.id
      });
      const freshness = JSON.parse(text).freshness;
      expect(freshness).toMatchObject({ state: 'stale', reason: 'commit_changed' });
      expect(freshness.headCommit).not.toBe(freshness.indexedCommit);
    } finally {
      await server.close();
    }
  });

  it('reports dirty for a modified working tree even when the SHA matches', async () => {
    const harness = await setupGitIndexedRepo();
    await fs.writeFile(path.join(harness.repo.localPath, 'README.md'), '# uncommitted\n');
    const { server, clientTransport } = await startServerPair(harness.deps);
    try {
      await rawInitialize(clientTransport);
      const { text } = await rawCallTool(clientTransport, 'codecompass_get_dashboard', {
        repoId: harness.repo.id
      });
      const freshness = JSON.parse(text).freshness;
      expect(freshness).toMatchObject({ state: 'dirty', reason: 'working_tree_dirty' });
      expect(freshness.headCommit).toContain('+dirty');
    } finally {
      await server.close();
    }
  });

  it('reports unknown/unversioned for a non-git indexed directory', async () => {
    const harness = await setupIndexedRepo();
    const { server, clientTransport } = await startServerPair(harness.deps);
    try {
      await rawInitialize(clientTransport);
      const { text } = await rawCallTool(clientTransport, 'codecompass_get_dashboard', {
        repoId: harness.repo.id
      });
      const freshness = JSON.parse(text).freshness;
      expect(freshness).toMatchObject({ state: 'unknown', reason: 'unversioned' });
      expect(freshness.indexedCommit).toBe('unversioned');
      expect(freshness.headCommit).toBeNull();
    } finally {
      await server.close();
    }
  });

  it('reports unknown/head_unavailable without failing the tool', async () => {
    const harness = await setupGitIndexedRepo();
    await fs.rm(path.join(harness.repo.localPath, '.git'), { recursive: true, force: true });
    const { server, clientTransport } = await startServerPair(harness.deps);
    try {
      await rawInitialize(clientTransport);
      const { text } = await rawCallTool(clientTransport, 'codecompass_get_dashboard', {
        repoId: harness.repo.id
      });
      const freshness = JSON.parse(text).freshness;
      expect(freshness).toMatchObject({ state: 'unknown', reason: 'head_unavailable' });
      expect(freshness.indexedCommit).toMatch(/^[0-9a-f]{40}$/);
      expect(freshness.headCommit).toBeNull();
    } finally {
      await server.close();
    }
  });

  it('keeps trace_call_chain text as a bare array and puts freshness in _meta', async () => {
    const harness = await setupGitIndexedRepo();
    const { server, clientTransport } = await startServerPair(harness.deps);
    try {
      await rawInitialize(clientTransport);
      const { response, text, structured } = await rawCallTool(
        clientTransport,
        'codecompass_trace_call_chain',
        { repoId: harness.repo.id, symbolOrMethod: 'listOrders' }
      );
      const parsed = JSON.parse(text);
      expect(Array.isArray(parsed)).toBe(true);
      expect(parsed[0].freshness).toBeUndefined();
      expect((structured as { freshness?: unknown }).freshness).toBeUndefined();
      expect(structured).toEqual({ items: parsed });
      const meta = (response.result as { _meta?: { freshness?: Record<string, unknown> } })._meta;
      expect(meta?.freshness).toMatchObject({ state: 'fresh', reason: 'ok' });
    } finally {
      await server.close();
    }
  });

  it('list_repos judges every repo independently and a failed HEAD read cannot poison others', async () => {
    const harness = await setupGitIndexedRepo();
    const secondDir = path.join(harness.dir, 'repo2');
    await makeSpringRepo(secondDir);
    await gitInitRepo(secondDir);
    const second = await harness.worker.indexRepo({ localPath: secondDir });
    expect(second.repo?.status).toBe('ready');
    await fs.rm(path.join(secondDir, '.git'), { recursive: true, force: true });

    const { server, clientTransport } = await startServerPair(harness.deps);
    try {
      await rawInitialize(clientTransport);
      const { text, structured } = await rawCallTool(clientTransport, 'codecompass_list_repos', {});
      const parsed = JSON.parse(text);
      expect(parsed.repos.map((row: { id: string }) => row.id).sort()).toEqual(
        [harness.repo.id, second.repo!.id].sort()
      );
      for (const row of parsed.repos) expect(row.freshness).toBeUndefined();
      expect(parsed.freshness[harness.repo.id]).toMatchObject({ state: 'fresh', reason: 'ok' });
      expect(parsed.freshness[second.repo!.id]).toMatchObject({
        state: 'unknown',
        reason: 'head_unavailable'
      });
      expect(structured!.freshness).toEqual(parsed.freshness);
    } finally {
      await server.close();
    }
  });

  it('index_repo reports index_not_ready and remove_repo reports not_indexed', async () => {
    const harness = await setupGitIndexedRepo();
    const secondDir = path.join(harness.dir, 'repo-indexing');
    await makeSpringRepo(secondDir);
    await gitInitRepo(secondDir);
    const { server, clientTransport } = await startServerPair(harness.deps);
    try {
      await rawInitialize(clientTransport);
      const { text: indexText } = await rawCallTool(clientTransport, 'codecompass_index_repo', {
        localPath: secondDir
      });
      const indexed = JSON.parse(indexText);
      expect(indexed.status).toBe('indexing');
      expect(indexed.freshness).toMatchObject({ state: 'unknown', reason: 'index_not_ready' });
      await waitForIndexSettled(harness, indexed.repoId);

      const { text: removeText } = await rawCallTool(clientTransport, 'codecompass_remove_repo', {
        repoId: harness.repo.id
      });
      const removed = JSON.parse(removeText);
      expect(removed.removed).toBe(true);
      expect(removed.freshness).toMatchObject({ state: 'unknown', reason: 'not_indexed' });
    } finally {
      await server.close();
    }
  });

  it('get_pr_impact compares only the exact indexed root and flags subdirectories', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'repoqa-mcp-pr-fresh-'));
    const repoDir = path.join(dir, 'repo');
    const { base, head } = await makePrFixtureRepo(repoDir);
    const harness = await bootHarness(dir, repoDir);
    const { server, clientTransport } = await startServerPair(harness.deps);
    try {
      await rawInitialize(clientTransport);
      const exact = await rawCallTool(clientTransport, 'codecompass_get_pr_impact', {
        repoPath: repoDir,
        base,
        head
      });
      expect(JSON.parse(exact.text).freshness).toMatchObject({ state: 'fresh', reason: 'ok' });

      const nested = await rawCallTool(clientTransport, 'codecompass_get_pr_impact', {
        repoPath: path.join(repoDir, 'src'),
        base,
        head
      });
      expect(JSON.parse(nested.text).freshness).toMatchObject({
        state: 'unknown',
        reason: 'repo_path_outside_index'
      });
    } finally {
      await server.close();
    }
  });

  it('URL-indexed repos compare against their localPath HEAD, not an upstream remote', async () => {
    const harness = await setupGitIndexedRepo();
    harness.repoqa.upsertByLocalPath({
      name: harness.repo.name,
      localPath: harness.repo.localPath,
      repoUrl: 'https://example.invalid/upstream.git'
    });
    const { server, clientTransport } = await startServerPair(harness.deps);
    try {
      await rawInitialize(clientTransport);
      const { text } = await rawCallTool(clientTransport, 'codecompass_get_dashboard', {
        repoId: harness.repo.id
      });
      expect(JSON.parse(text).freshness).toMatchObject({ state: 'fresh', reason: 'ok' });
    } finally {
      await server.close();
    }
  });
});
