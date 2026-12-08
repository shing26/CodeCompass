# 契约 — 第九批复核 #3 会话生命周期 + #4 导入进度（冻结 v1.0）

## 基线

- 仓库：`shing26/CodeCompass`
- base：`origin/master` = `4678d9ba859ff977c416c1ad5b5ba4f4f12bf0b1`（2026-12-08 核实时与本地 worktree HEAD 一致）
- 实现位置：独立 worktree `D:/orca/workspaces/CodeCompass/a3-codecompass`（分支 `shing26/a3-codecompass`），开始实现前 `git status --short` 为空。
- 需求来源：`audit3-codecompass.md` 第 3、4 条（用户 2026-12-08 明确要求修复）。

事实（base 上已核实）：

- `services/control-plane/src/chat/routes.ts:91-112` 只有 sessions 的 GET/POST/PATCH，无 DELETE。
- `services/control-plane/src/chat/store.ts:90-144` 无删除方法；`addMessage` 不校验 session 是否仍存在。
- `services/control-plane/src/chat/store.ts:21-33` 的 `chat_sessions` / `chat_messages` 无外键。
- `services/control-plane/src/ingest/repoqa-repos.ts:635-646` 的 `deleteRepo` 事务不含 `chat_*`；该函数也被 MCP `codecompass_remove_repo` 调用，且 CLI 非 chat 路径不会初始化 chat 表——级联必须容忍表不存在。
- `apps/repoqa-web/src/components/ChatView.tsx:375-380` 只刷新列表；`:595-601` 轮次 `finally` 不刷新；`activeSession.title`（`:691`）不会随服务端改名更新。
- `apps/repoqa-web/src/App.tsx:203` 以 `repos.find(r => r.status === 'indexing')` 传 `importingRepo`；`ImportRepoModal.tsx:489-500` 直接渲染它，而 `:83`/`:192-204` 已有 `localImportingRepoId` 精确身份。

## Allowed paths

- `services/control-plane/src/chat/store.ts`
- `services/control-plane/src/chat/routes.ts`
- `services/control-plane/src/chat/routes.test.ts`
- `services/control-plane/src/chat/chat.test.ts`
- `services/control-plane/src/ingest/repoqa-repos.ts`
- `services/control-plane/src/ingest/repoqa-repos.test.ts`
- `apps/repoqa-web/src/client/RepoQAClient.ts`
- `apps/repoqa-web/src/client/RepoQAClient.test.ts`
- `apps/repoqa-web/src/components/ChatView.tsx`
- `apps/repoqa-web/src/components/ChatView.test.tsx`
- `apps/repoqa-web/src/components/ImportRepoModal.tsx`
- `apps/repoqa-web/src/components/ImportRepoModal.test.tsx`
- `apps/repoqa-web/src/components/TopBar.tsx`
- `apps/repoqa-web/src/components/TopBar.test.tsx`
- `apps/repoqa-web/src/App.tsx`
- `plans/audit3-cc-chat-lifecycle.md`

## Acceptance criteria

- **AC1 删除会话（后端）**：新增 `DELETE /api/chat/sessions/:id` → 200 `{ ok: true }`，同一事务删除该会话的 `chat_messages` 与 `chat_sessions` 行；未知会话 → 404 `{ code: 'chat_session_not_found' }`。删除后到达的轮次写入不得留下孤儿消息（`ChatStore.addMessage` 校验会话仍存在）。
- **AC2 删仓库级联**：`RepoQARepos.deleteRepo` 在 chat 表存在时删除该 repo 的 `chat_messages` / `chat_sessions`；chat 表不存在时（CLI/MCP 非 chat 场景）不得抛错、不得改变既有级联行为。
- **AC3 删除会话（前端）**：会话侧栏每一行有删除入口；点击进入应用内二次确认（非原生 dialog），确认后调用 `DELETE`、从列表移除；删除的是当前会话时清空消息并回到「新会话 · <repo>」态；失败经 `describeError` 显示在既有错误条。运行中的当前会话删除按钮禁用（先停止）。
- **AC4 标题刷新**：一轮结束（成功/停止/失败）后刷新会话列表，列表与头部标题显示服务端首条消息改名后的标题，无需切会话或刷新页面。
- **AC5 导入进度精确化**：`ImportRepoModal` 的本地上传进度只取 `repos` 中 `id === localImportingRepoId` 的行；不存在时显示既有「正在启动导入…」。另一仓库（或任意第一个 `indexing` 仓库）不得提供计数。`ImportRepoModal` / `TopBar` / `App` 中不再存在「任意 indexing 仓库」这条数据通路。
- **AC6 测试**（新增，不弱化既有断言）：
  - 后端：DELETE 成功（消息一并删除）、未知会话 404、删除后迟到 `addMessage` 不落行；`deleteRepo` 在 chat 表存在时清空、在 chat 表不存在时可用。
  - 前端：删除入口 + 二次确认 + 删除当前会话回到新会话态；首轮结束后标题刷新；导入进度在「另一 indexing 仓库排在前面」时仍显示目标仓库计数。
  - AC5 回归测试在 base 实现上必须红（旧实现取第一个 indexing 仓库）。
- **AC7 门禁全绿**（仓库根，Node 24）：
  ```
  npm run install:all
  npm run typecheck
  npm run test --prefix services/control-plane
  npm run test:web
  npm run build
  ```
- **AC8 范围**：只改 Allowed paths；既有 API 形状不变（仅新增 DELETE）；不新增依赖、不改数据库 schema、不动 #1/#2 已修复代码。

## Forbidden

- 新增依赖、改 `package-lock.json`（install 产生的 version 字段漂移必须还原）。
- 改 chat 消息/标题的既有接口语义；改无关组件或样式体系。
- 修改/删除既有测试断言来换绿；跳过失败测试。
- 提交、推送、合并、开 PR（用户未要求）。
- 跨 worktree / 主 checkout 操作。

## 验证约定

- 证据绑定：base SHA `4678d9b…` + 实现后 `git status --short` + `git diff` 清单 + 各门禁命令输出。
- 裁决：由全新会话的 `verifier` subagent 独立重跑 AC7 命令并核对 diff；实现方自评不构成证据。

---

## 实施记录（实现方，待 Verifier 独立裁决）

### 改动

**AC1 后端删除会话**
- `services/control-plane/src/chat/store.ts`：新增 `deleteSession(id)`（事务内先删 `chat_messages` 再删 `chat_sessions`，返回是否命中）；`addMessage` 开头校验会话仍存在，删除后迟到的轮次写入被丢弃（表无 FK，防孤儿）。
- `services/control-plane/src/chat/routes.ts`：新增 `DELETE /api/chat/sessions/:id`，未知会话 404 `chat_session_not_found`，成功前先 `chat.agents.delete(sessionId)` 再删库，返回 `{ ok: true }`。

**AC2 删仓库级联**
- `services/control-plane/src/ingest/repoqa-repos.ts`：新增 `tableExists(name)` 探测；`deleteRepo` 事务在 chat 表存在时先删该仓 `chat_messages`（子查询会话 id）再删 `chat_sessions`。表不存在（CLI/MCP 纯索引）时跳过，既有级联不变。

**AC3 / AC4 前端会话生命周期**
- `apps/repoqa-web/src/client/RepoQAClient.ts`：新增 `ChatMergeClient.deleteSession(id)`（DELETE + ApiError 透传 `code/status`）。
- `apps/repoqa-web/src/components/ChatView.tsx`：
  - 侧栏每行新增删除按钮 + 应用内二次确认（`chat-delete-confirm` / `chat-delete-confirm-yes` / `chat-delete-cancel`）；当前会话回答中禁用删除。
  - 删除成功后移除列表行；删的是当前会话则清空消息、头部回到「新会话 · <repo>」。
  - `refreshSessions` 同步更新 `activeSession`；`runTurn` 的 `finally` 调用 `refreshSessions()`（覆盖成功/停止/失败三条收口）。

**AC5 导入进度精确化**
- `apps/repoqa-web/src/components/ImportRepoModal.tsx`：删除 `importingRepo` prop；新增 `localImportingRepo = repos.find(r => r.id === localImportingRepoId)`，进度块只读该行，未进 catalog 时回落「正在启动导入…」。
- `apps/repoqa-web/src/components/TopBar.tsx` / `App.tsx`：移除 `importingRepo` 的透传与「任意第一个 indexing 仓库」选择逻辑。

### 测试

- 后端：`routes.test.ts` 新增 DELETE 成功（含 agents 清理）/未知会话 404；`chat.test.ts` 新增 `deleteSession` 事务与迟到 `addMessage` 孤儿守卫；`repoqa-repos.test.ts` 新增 chat 表存在时级联、chat 表不存在时 `deleteRepo` 不抛错。
- 前端：`ChatView.test.tsx` 新增 5 条（确认前不删、取消保留、删当前会话回新会话态、首轮结束标题刷新、删除失败进错误条）；`RepoQAClient.test.ts` 新增 2 条（DELETE URL/方法、404 code 透传）；`ImportRepoModal.test.tsx` 新增 1 条并发索引目标匹配；`TopBar.test.tsx` 的 Bug-12 用例改为「202 行进 catalog 后按目标行显示计数」，原有 bootstrap 用例保留。

### AC6「旧实现必须红」证据（#4）

临时探针（已删除，不进入改动集）：把 base `4678d9b:apps/repoqa-web/src/components/ImportRepoModal.tsx` 复制为 `ImportRepoModal.base-probe.tsx`（仅改导出名），用同一并发场景渲染 `repos=[other, target]` + `importingRepo=other`：

```
$ npx vitest run src/components/ImportRepoModal.base-probe.test.tsx
✓ src/components/ImportRepoModal.base-probe.test.tsx (1 test)
  ✓ base implementation probe (#4) > shows the other indexing repo counts even though the local target is another repo (red)
```

断言内容为进度文本 `正在解析代码结构…（900/1000）`——即旧实现确实渲染了另一个仓库的计数；新实现由 `ImportRepoModal.test.tsx` 的 `concurrent indexing: ...` 用例钉住目标仓库的 `45/120`。

### 门禁（仓库根，Node v24.15.0 / npm 11.12.1，HEAD `4678d9b` + 未提交工作树）

```
$ npm run install:all                        # exit 0（随后 git checkout -- 三个 package-lock.json 还原 install 元数据漂移）
$ npm run typecheck                          # exit 0
$ npm run test --prefix services/control-plane   # exit 0 — 73 files / 954 tests passed
$ npm run test:web                           # exit 0 — 43 files / 529 tests passed
$ npm run build                              # exit 0
```

### 证据绑定

- base：`4678d9ba859ff977c416c1ad5b5ba4f4f12bf0b1`
- HEAD：`4678d9b`（未提交，按用户未要求提交）
- `git diff | git hash-object --stdin`：`2ae996b02dd97763cfb0591238a885dafd527490`
- `git status --short`：15 个 M（Allowed paths 内）+ `?? plans/audit3-cc-chat-lifecycle.md`
- 未改动 lockfile；探针文件已删除。

---

## Verifier 独立裁决（2026-12-08，全新会话 subagent）

- 结论：**PASS**（AC1–AC8 全部覆盖，门禁全部 exit 0）。
- 独立重算 `git diff | git hash-object --stdin` = `2ae996b02dd97763cfb0591238a885dafd527490`，与实施记录一致。
- 门禁（Verifier 亲自重跑）：install:all 0 / typecheck 0 / control-plane 954 passed / web 529 passed / build 0；install 产生的三个 lockfile 改动已按授权命令还原，`git diff --stat -- '*package-lock.json'` 为空。
- 范围：`git diff --name-only` 恰为契约 15 个文件，全部在 Allowed paths；无依赖/schema 变更。
- 问题：P0/P1/P2 无。P3 观察项 4 条（均不构成契约失败）：
  1. `chat/chat.test.ts:762` 的既有超时抖动（Windows 冷启动 `repl.js` >5s；本次 diff 未触碰，全量门禁通过）。
  2. 删除成功后 `refreshSessions` 与删除前在途 `listSessions` 的理论瞬时竞态（下一次刷新纠正）。
  3. 并发双 DELETE 的第二个请求可能仍返回 200（`getSession` 与 `deleteSession` 非原子，可接受）。
  4. 导入失败重试期间进度区读同一目标旧行计数（仍只认本次目标 id，未违反 AC5）。
- 最终 `git status --short`：15 个 M + `?? plans/audit3-cc-chat-lifecycle.md`；HEAD 仍为 `4678d9b`。

---

## 合并 master 的范围调整（2026-12-08，PR #24 先行）

开 PR #23 后 `origin/master` 前进了 4 个提交（`4625dd4` 合并 PR #24 / B9-E）。核对确认 PR #24 已等价落地 #3：`DELETE /api/chat/sessions/:id`（含在途轮次 409 `chat_session_busy`）、`deleteSession` 事务、`deleteRepo` 级联 chat 表、`ChatView` 删除确认 + 标题刷新 + 列表同步；并用 `activeTurns` 跟踪在途轮次，比本分支的 `addMessage` 存在性守卫更完整。

合并 `origin/master` 的裁决：**#3 涉及文件一律采用 master 版本**（routes/store/store.test/routes.test/chat.test/RepoQAClient(.test)/ChatView(.test)/repoqa-repos(.test)），本分支最终相对 master 的增量只剩 **#4（5 个文件）+ 本契约文件**。上文 #3 实施记录保留为过程记录，不再对应本 PR 的最终 diff。

合并后重跑门禁（Node v24.15.0）：
- `npm run typecheck` — exit 0
- `npm run test --prefix services/control-plane` — exit 0，74 files / 957 tests
- `npm run test:web` — exit 0，43 files / 529 tests
- `npm run build` — exit 0
- 最终 `git diff --stat origin/master`：`App.tsx`、`ImportRepoModal.tsx`、`ImportRepoModal.test.tsx`、`TopBar.tsx`、`TopBar.test.tsx`、本文件，共 6 个文件。



