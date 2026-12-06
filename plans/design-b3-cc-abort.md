# 契约 — CodeCompass 聊天「停止」后端不取消（P1，冻结 v1.0）

## 基线
仓库 shing26/CodeCompass，base master `2396a96b55d3540e433f13d405dcf5c9b30f5575`（2026-12-06）。

审计事实：
- `services/control-plane/src/chat/routes.ts:132-135`：`res.on('close', ...)` 只置 `closed=true` 与 cleanup，不取消 agent。
- `:258-269`：`const turn = await agent.runSerialized(...)` 之后无条件 `chat.store.addMessage(sessionId, 'assistant', turn.answer, ...)`。
- `services/control-plane/src/chat/agent.ts:160-169`：`runSerialized` / `run` 无 AbortSignal，无法中断。
- 前端 `apps/repoqa-web/src/components/ChatView.tsx:553-560` 只 `controller.abort()` 断 fetch。

## Allowed paths
- `services/control-plane/src/chat/routes.ts`
- `services/control-plane/src/chat/agent.ts`
- `services/control-plane/src/chat/store.ts`（仅当需要「已停止」标记；不得改其它语义）
- `services/control-plane/src/chat/**/*.test.ts`（只新增/扩展本轮测试）
- `apps/repoqa-web/src/components/ChatView.tsx`（仅当需要调整停止态提示）
- `plans/design-b3-cc-abort.md`（契约原样 + 实施记录）

## Acceptance criteria（取消语义，冻结）
- **AC1 真取消**：客户端断开（SSE close）时，服务端必须通过 AbortSignal 取消该轮 agent 执行；在 LLM/工具步骤之间检查 signal，已发出的工具调用可完成但结果丢弃，不再进入后续步骤。
- **AC2 不落已停回答**：被取消的轮次**不得**把 assistant 消息写入 `chat_messages`；已产生的部分内容只保留在客户端，不落库。
- **AC3 队列释放**：取消后该 session 的串行队列立即放行，下一条消息马上执行；其它 session 不受影响；未取消的轮次行为与今天一致。
- **AC4 测试**：新增/扩展 control-plane 测试：
  1. 运行中中止 → `store.addMessage` 未被调用（或仅标记 stopped，不写正文——按你实现的冻结语义，只能取一种并在 plans 写明）；
  2. 中止后同一 session 的下一条 run 能立即开始（队列未卡）；
  3. 正常完成路径仍落库；
  4. 该测试在 base 实现上必须红（base 无取消、仍落库）。
- **AC5 门禁全绿**（仓库根，Node 24）：`npm run install:all`、`npm run typecheck`、`npm run test:web`、`npm run build`；无新依赖。
- **AC6 范围**：不改对外 API 形状（除非明确新增取消端点并写进 plans；默认不改）、不改其它路由/存储语义；diff 只允许上述文件。

## Forbidden
- 用「前端不再显示」冒充取消；跳过落库却仍让 agent 继续跑；改既有断言换绿；新增依赖；合并、关闭 PR。

## 交付
- 独立 worktree，分支从 base 起；提交并 push，开 PR 到 master；盯 CI 至全绿。
- 回报：冻结 HEAD、CI、四门禁原始输出、取消语义最终选择（不落库 or 标记 stopped）、旧实现红证据、diff 清单。不合并、不关闭 PR。

---

## 实施记录

- 起始 SHA：`2396a96b55d3540e433f13d405dcf5c9b30f5575`（master），`git status --short` 起始为空。
- 分支：`shing26/b3-cc-abort`（独立 worktree）。
- 改动文件（4 个，全部在 Allowed paths 内；`store.ts` 与前端 `ChatView.tsx` 未改——见下方「语义选择」与「前端」）：
  - `services/control-plane/src/chat/agent.ts`
  - `services/control-plane/src/chat/routes.ts`
  - `services/control-plane/src/chat/chat.test.ts`（仅新增）
  - `services/control-plane/src/chat/routes.test.ts`（仅新增）

### 取消语义最终选择：**不落库**（不标记 stopped）

被取消的轮次不写任何 assistant 行；用户消息仍按原逻辑在 run 之前落库（R2-01 顺序不变）。
理由：AC2 要求「已产生的部分内容只保留在客户端，不落库」，且「标记 stopped」需要给 `chat_messages`
增加新语义/新字段，超出最小必要改动。前端已有 `stopped` 本地态与「已停止——以上是中断前收到的部分内容」
提示（R5-05），因此不需要后端落一条 stopped 行。

### 实现

**agent.ts（AC1 / AC3）**
- `RunOptions` 新增 `signal?: AbortSignal`。
- 新增 `ChatTurnAbortedError`（`name='ChatTurnAbortedError'`）与 `throwIfAborted(signal)`。
- `run()` 在以下边界检查 signal：入口、`while` 每步开头（LLM 调用前）、每个工具调用前、
  synthesis 轮前、retry 轮前、写入 history 前。已被调用方发出的工具调用允许跑完；其结果被丢弃，
  且下一处检查即抛出，不再进入后续步骤；取消的轮次也不写 `agent_turn` 日志、不污染 history。
- `runSerialized()` 用 `abortable(runPromise, signal)` 把本轮与 signal 竞速：abort 一到，
  返回的 promise 立即拒绝、`inFlight` 立即放行，下一轮不必等不可中断的在飞 LLM 调用完成；
  被脱手的 run 仍会在下一个检查点自行终止。未传 signal 时行为与 base 完全一致。

**routes.ts（AC1 / AC2）**
- 每次请求创建 `turnAbort = new AbortController()`；`res.on('close')`（客户端 abort / 关页）
  与 `send()` 写失败都调用 `turnAbort.abort()`。
- `agent.runSerialized(..., { signal: turnAbort.signal })`。
- `catch` 首先判别取消：`turnAbort.signal.aborted || err instanceof ChatTurnAbortedError` →
  只 `res.end()`，**不** `store.addMessage`、**不**发 error 帧、**不**落「回答未完」兜底。
- 正常路径（含供应商失败路径）与今天一致：正常完成仍落库（AC4.3 覆盖）。

**前端**：`ChatView.tsx` 无需改动。它在停止时 `controller.abort()` 断 SSE，并已保留已收到的
部分内容、显示「已停止」提示；服务端现已随连接关闭真正取消，满足 AC2 的「部分内容只在客户端」。

**store.ts**：无需改动（选择不落库）。

### 测试（AC4）

`routes.test.ts`（新增 describe `C6 chat turn cancellation`，自带内存库/agents，不依赖文件内其它 describe 的初始化顺序）：
1. `client abort cancels the turn: signal reaches the agent and nothing is persisted (AC1/AC2)`
   —— 客户端 `AbortController.abort()` 后：agent 收到的 `opts.signal` 是已 abort 的 AbortSignal；
   `chat_messages` 只有 user 行、没有 assistant 行。
2. `a normally completed turn still persists the assistant message (AC4.3)` —— 正常完成仍落库。

`chat.test.ts`（新增 describe `C6 ReActAgent cancellation`）：
3. `aborting mid-turn rejects at the next step boundary and never mutates history (AC1/AC2)`
   —— 在不可中断的 LLM 调用期间 abort，放行该调用后本轮以 `ChatTurnAbortedError` 拒绝，
   只发生过 1 次 LLM 调用；下一轮的上下文不含被取消回答。
4. `abort releases the per-session queue so the next turn starts immediately (AC3)`
   —— 第一轮卡在 LLM 调用时 abort，排队中的第二轮在 500ms 内完成（不再是 TIMEOUT）。

### 旧实现红证据（base `2396a96` 的 routes.ts / agent.ts）

做法：把 base 的两个源文件临时还原（本实现的文件先备份到临时目录），只跑新增测试，随后恢复本实现。

```
# routes.test.ts -t "C6 chat turn cancellation"（base）
FAIL  src/chat/routes.test.ts > C6 chat turn cancellation > client abort cancels the turn...
AssertionError: expected undefined to be an instance of AbortSignal
 Tests  1 failed | 1 passed | 7 skipped

# chat.test.ts -t "C6 ReActAgent cancellation"（base）
FAIL  ... > aborting mid-turn rejects at the next step boundary...
      （base 无 signal：runSerialized 照常 resolve，rejects 断言失败）
FAIL  ... > abort releases the per-session queue...
AssertionError: expected 'TIMEOUT' to be 'second'
 Tests  2 failed | 22 skipped
```

即：base 上取消测试红（无 AbortSignal、取消后仍跑完并落库、队列被在飞调用卡住）。

### 门禁原始输出（仓库根，Node v24.15.0）

- `npm run install:all` → `INSTALL_EXIT=0`
- `npm run typecheck` → 四个子包 `tsc --noEmit` 全过，`TYPECHECK_EXIT=0`
- `npm run test:web` → `Test Files 43 passed (43)`，`Tests 494 passed (494)`，`TESTWEB_EXIT=0`
- `npm run build` → `✓ built in 2m 2s`，`BUILD_EXIT=0`
- 额外：control-plane 全量测试（契约 AC4 所在包）
  - `npx vitest run --pool=forks --minWorkers=1 --maxWorkers=1` → `Test Files 73 passed (73)`，
    `Tests 948 passed (948)`，`EXIT=0`

环境备注：本机可用物理内存仅约 2.5 GB，默认 `npm run test` 的 `--maxWorkers=2` 曾让 3 个
vitest worker 因 `JavaScript heap out of memory`/`Worker exited unexpectedly` 崩溃（非断言失败）；
改为单 worker 后 948/948 全绿。CI runner 内存充足，按默认并发运行不受影响。安装顺带改写的 3 个
`package-lock.json` 已还原，保持范围洁净。

### AC6 范围

`git diff --name-only 2396a96...` = 上述 4 个源/测试文件 + 本 plans 文件；无新依赖、无对外 API 变更、
无新增取消端点、未改其它路由/存储语义。
