# 契约 — CodeCompass Inspector 缓存串仓（P1，冻结 v1.0）

## 基线
仓库 shing26/CodeCompass，base = master `7b9df4b`（2026-12-06 核实）。
事实：
- `apps/repoqa-web/src/hooks/useInspector.ts:49`：`const FILE_CACHE = new Map<string, string>();` 模块级、跨仓库、跨索引存活。
- `:96` / `:132` / `:152`：命中与写入只用 `file` 作键；`:104` / `:137` / `:157` 写入。
- 文件末尾有「Clear when the repo changes」effect，但只清 stack/index，**不清 FILE_CACHE**。
- `openFile` 的 `client.getFileRaw(...).then(...)` 没有仓库切换守卫——切仓后旧响应仍会 `show`。
- `useInspect` 由 `apps/repoqa-web/src/context/InspectorContext.tsx:37` 调用；`RepoContext.tsx:461` 调用 `client.reindexRepo(repo.id)`。

## Allowed paths
- `apps/repoqa-web/src/hooks/useInspector.ts`
- `apps/repoqa-web/src/hooks/useInspector.test.ts`
- `apps/repoqa-web/src/context/RepoContext.tsx`（只允许在 reindex 成功后加缓存失效调用）
- `plans/design-cc-inspector-cache.md`（契约原样 + 实施记录）

## Acceptance criteria
- **AC1 跨仓隔离**：缓存键包含仓库身份（如 `${repoId}\u0000${file}`），或在仓库切换时清空；切到 B 仓后点同相对路径文件必须请求 B 仓并显示 B 仓内容。
- **AC2 in-flight 守卫**：请求发出时的 repoId 与响应到达时的 repoId 不同，则该响应不得渲染（不覆盖当前文件/正文）。
- **AC3 重建索引失效**：`reindexRepo` 成功后清掉该仓库的缓存（从 RepoContext 调用导出的失效函数即可），重建后打开同一文件拿到新内容。
- **AC4 测试**：`useInspector.test.ts` 新增测试——两个 repo 同一相对路径，先开 A 再开 B，断言第二次调用了 `getFileRaw` 且渲染 B 文本；该测试在旧实现上必须红（旧实现直接返回 A 的缓存）。
- **AC5 门禁全绿**（仓库根，Node 24）：
  ```
  npm run install:all
  npm run typecheck
  npm run test:web
  npm run build
  ```
- **AC6 范围**：`git diff --name-only 7b9df4b...HEAD` 只允许 3 个代码文件 + plans；前进/后退、glow、symbolName、navSeq 行为不变。

## Forbidden
- 改 client 接口、其它组件；关缓存却改坏 back/forward；新增依赖；合并、关闭 PR。

---

## 实施记录

### 基线冻结
- base：`7b9df4b010dd692f00188caa628c69b27321b4ae`（master）。
- 实现分支：`shing26/cc-inspector-cache`，独立 worktree。
- 实现前 `git rev-parse HEAD` = `7b9df4b...`，`git status --short` 空。

### 改法（AC1–AC3）

1. **AC1 跨仓隔离** — `useInspector.ts`：`FILE_CACHE` 键改为
   ``fileCacheKey(repoId, file) = `${repoId}\u0000${file}` ``。`openFile` / `goBack` /
   `goForward` 统一走新的 `loadEntry()`，三处读写同一键，不再有裸 `file` 键。
2. **AC2 in-flight 守卫** — 新增 `repoIdRef`（每次渲染写入最新 repoId）。`loadEntry`
   捕获发起请求时的 `requestRepoId`；`then` 与 `catch` 都先比较
   `repoIdRef.current !== requestRepoId` 再落状态，切仓后旧响应不渲染、不写缓存。
3. **AC3 重建索引失效** — 导出 `invalidateInspectorCache(repoId)`，按
   `${repoId}\u0000` 前缀只删该仓库的条目；`RepoContext.tsx` 的 `confirmReindex`
   在 `await client.reindexRepo(repo.id)` 成功后立刻调用。
4. **行为保持** — `goBack`/`goForward` 仍不置 loading、不改错误面；`openFile` 仍是
   先缓存后请求并置 loading；glow / symbolName / navSeq / stack 逻辑未动。

### AC4 测试
`useInspector.test.ts` 新增：
- `does not reuse repo A cache for the same relative path in repo B (P1)` —— 两个 repo
  打开同一相对路径，先 A 后 B，断言 `getFileRaw` 第二次调用带 repo B 且渲染 B 文本。
- `drops an in-flight response when the repo changes before it lands (P1)` —— 响应在切仓后
  到达，断言不覆盖当前 file/text。
- `invalidates one repo cache after reindex so the next open refetches (P1)` —— 调
  `invalidateInspectorCache` 后同一文件重新请求。

**旧实现必须红的证据**：把 base `7b9df4b` 的 `useInspector.ts` 原样复制为临时模块，
用与 AC4 同一场景跑（临时文件已删除，未进入提交）：

```
FAIL src/hooks/oldimpl-red.tmp.test.ts > old implementation (base 7b9df4b) > does not reuse repo A cache for the same relative path in repo B (P1)
AssertionError: expected 'text from repo A' to be 'text from repo B' // Object.is equality

Expected: "text from repo B"
Received: "text from repo A"
```

即：base 以裸 `file` 命中缓存，直接返回 A 仓正文，第二次 `getFileRaw` 根本没发生。

### 门禁（仓库根，Node v24.15.0 / npm 11.12.1，HEAD `dde9c15`）

```
$ npm run install:all      # exit 0
$ npm run typecheck        # exit 0
$ npm run test:web         # exit 0 — 43 test files / 494 tests passed
$ npm run build            # exit 0
```

四条命令均 exit 0；完整原样输出贴在 PR 描述里。跑完后 `git status --short` 为空
（install 对三个 lockfile 的 version 字段同步已还原，不进入 diff）。

### diff 清单（`git diff --name-only 7b9df4b...HEAD`）
```
apps/repoqa-web/src/context/RepoContext.tsx
apps/repoqa-web/src/hooks/useInspector.test.ts
apps/repoqa-web/src/hooks/useInspector.ts
plans/design-cc-inspector-cache.md
```

### 交付
- PR：https://github.com/shing26/CodeCompass/pull/14
- 代码+测试提交：`dde9c1586220901ca31bd4be9fbceb110bc91437`
- 四条门禁在 `dde9c15` 上全绿（输出见 PR 描述）；其后的提交只回填本记录，不改代码。
- 冻结 HEAD 以分支 `shing26/cc-inspector-cache` 顶端为准（回报用）。
