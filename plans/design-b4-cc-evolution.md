# 契约 — CodeCompass 规范演进无法取消 / 失败无重试（P2，冻结 v1.0）

## 基线
仓库 shing26/CodeCompass，base master `21727f76ae10aa556d3cc9fdb60ecd1f9d070f5d`（2026-12-06）。

审计事实：
- `apps/repoqa-web/src/hooks/useEvolutionSession.ts:280-310` `submit` 仅 `runningIdRef` 防重入，无 AbortController/close 入口；`streamRef.current?.stream.close()` 只在桶切换时调用。
- `apps/repoqa-web/src/components/EvolutionView.tsx` 无 abort/cancel/retry 控件；错误卡只渲染文本。
- 服务端演进入口在 `services/control-plane/src/module-evolution-engine.ts`（及现有流路由）。

## Allowed paths
- `apps/repoqa-web/src/hooks/useEvolutionSession.ts`
- `apps/repoqa-web/src/components/EvolutionView.tsx`
- `apps/repoqa-web/src/components/EvolutionView.test.tsx`
- `services/control-plane/src/module-evolution-engine.ts`（仅当服务端必须感知取消时）
- `services/control-plane/src/module-evolution-engine.test.ts`（只扩展）
- `plans/design-b4-cc-evolution.md`（契约原样 + 实施记录）

## Acceptance criteria（取消语义）
- **AC1 停止**：演进运行中提供「停止」；点击后中止流并立即结束等待态；该次运行标记为已取消，**半成品卡不得被当作完成态持久化或回放**；随后可重新提交。
- **AC2 重试**：失败卡提供「重试」，复用同一意图与输入再次提交；在途时不可重复触发；成功后正常展示。
- **AC3 隔离**：切桶/切仓/离开视图时取消当前运行且不影响其它 (repoId, commit) 桶；未取消运行行为不变。
- **AC4 测试**：前端测试：运行中取消 → 状态为 cancelled、无 completed artifact、可再次 submit；失败 → 重试恰触发一次 submit。若改服务端，扩展对应测试。旧实现上至少一条必须红（无取消入口/重试）。
- **AC5 门禁**（仓库根，Node 24）：`npm run install:all`、`npm run typecheck`、`npm run test:web`、`npm run build`；无新依赖。
- **AC6 范围**：不改其它视图/接口形状（新增取消通道需在 plans 写清）；diff 只允许上述文件。

## Forbidden
- 只隐藏 UI 冒充取消；把半成品标完成；改既有断言换绿；新增依赖；合并、关闭 PR。

## 交付
独立 worktree，从 base 起分支；提交 push 并开 PR 到 master；自持 PR 到 CI 全绿；回报冻结 HEAD、CI、取消语义实现位置、旧实现红证据、diff 清单。不合并、不关闭。

---

## 实施记录

- 起始 SHA：`21727f76ae10aa556d3cc9fdb60ecd1f9d070f5d`（master），`git status --short` 起始为空。
- worktree：`D:\orca\workspaces\CodeCompass\b4-cc-evolution`；分支：`shing26/b4-cc-evolution`。
- 改动文件（3 个源/测试 + 本 plans，全部在 Allowed paths 内）：
  - `apps/repoqa-web/src/hooks/useEvolutionSession.ts`
  - `apps/repoqa-web/src/components/EvolutionView.tsx`
  - `apps/repoqa-web/src/components/EvolutionView.test.tsx`

### 取消语义最终选择：**纯客户端 abort + 本地 `cancelled` 态，服务端零改动**

- `EvolutionCard.status` 新增 `cancelled`（与 `error` 区分：用户主动停止，不是失败）。
- 停止 = `stream.close()`（底层 `EvolveStream.close()` 即 `AbortController.abort()` 断开 fetch/SSE）
  + 立即 `running=false` + 该卡标 `cancelled` + 清空在飞运行槽位（可再次 submit）。
- **不落库依据（未改服务端）**：`services/control-plane/src/routes/analysis-stream.ts` 的
  `handleEvolve` 在 `res.on('close')` 置 `closed=true`，并在每次 `yield` 之后检查
  `if (closed) return`；`repoqa-worker.ts#evolveRepo` 的终态 `saveWorkbenchCard` 位于最后一个
  `yield` 之后。客户端 abort 后生成器在下一个检查点被 `return`（iterator.return），终态落库
  不会执行 —— 半成品既不入库也不回放。服务端仅在“已产生终态后客户端才断开”的竞态下会留下
  一张**真正完成**的卡，这不是半成品，因此无需新增取消端点，也未改
  `module-evolution-engine.ts`（Allowed path 未使用）。
- 流事件竞态防护：`activeRunRef` 以对象身份标识当前运行；`close()` 后仍可能已排队在 reader
  里的帧到达监听器，因此每个 `onEvent/onError/onDone` 先校验 `activeRunRef.current === run`，
  已取消或被替换的运行一律忽略，杜绝“停止后又被 done 帧改成完成态”。

### 实现

**`useEvolutionSession.ts`（AC1 / AC2 / AC3）**
- `runningIdRef`（仅防重入）升级为 `activeRunRef: { cardId } | null`：既做单飞守卫，也做
  运行身份校验与“可再次提交”的释放点。
- 新增 `cancel()`：清空运行槽 → `stream.close()` → `setRunning(false)` →
  `patchCard(id, { status: 'cancelled', error: null })`；无在飞运行时为 no-op。
- 桶切换 effect 与卸载 effect 同样清空 `activeRunRef`（切桶既有关联语义不变：流式中断卡仍按
  既有约定标 `error` + 「会话已切换，方案生成中断。」，既有断言未改）。
- `submit` 成功/失败终态与 `onDone` 兜底都经 `owns()` 校验后才落卡；取消后迟到的帧无效。
- 返回值新增 `cancel`。

**`EvolutionView.tsx`（AC1 / AC2 / AC3）**
- 运行中在「开始/追加方案」旁渲染 `data-testid="evolve-cancel"`「停止」按钮。
- 终态卡（`error` 或 `cancelled`）在卡头渲染 `data-testid="evolve-retry"`：`error` 文案
  「重试」，`cancelled` 文案「重新生成」；`disabled={running}` + `retry()` 内 running 守卫，
  双层保证在途不可重复触发。
- 重试复用 `card.intent` 与 `card.target`（Correction Pill 造成的 pinned target 一并复用）。
- 卸载 cleanup 调 `cancel()`：离开演进视图（tab/路由切换）即停止在飞运行；卡片留在原
  `(repoId, commit)` 桶内为 `cancelled`，回来可重新生成，不会伪装成运行中/已完成。
- 取消卡展开区显示「已停止生成，本次方案未完成。」

**`EvolutionView.test.tsx`（AC4）** — 新增 5 条：
1. `stops a running delivery… (AC1)`：运行中点停止 → `evolve-card-cancelled`、无
   `evolve-card-done`/无产物、`close()` 被调用、停止按钮消失、迟到帧不能复活为 done、
   随后再次 submit 成功。
2. `retries a failed card exactly once … (AC2)`：错误卡点重试 → `evolveStream` 恰 +1 且参数
   相同；新运行在途时重试按钮 disabled，再点不新增提交；放行后正常 done。
3. `retries with the pinned target of the failed card (AC2)`：Correction Pill 以
   `ExportService` 重投后失败，重试仍带同一 pinned target。
4. `cancelling a run in one bucket leaves other … (AC3)`：repo-1 运行中被切桶中断（既有
   error 语义）→ repo-2 运行并取消 → repo-1 桶仍是 interrupted error、repo-2 桶仍是
   cancelled，互不影响。
5. `leaving the evolution view stops the in-flight delivery (AC3)`：卸载视图 → `close()` 被调用。

### 旧实现红证据（base `21727f7` 的 hook/view，测试文件为本轮新增）

做法：把 base 的两个源文件临时还原（本实现先备份到临时目录），只跑新增用例，随后恢复本实现。

```
# AC1（base）
FAIL src/components/EvolutionView.test.tsx > … > stops a running delivery…
TestingLibraryElementError: Unable to find an element by: [data-testid="evolve-cancel"]
 Tests  1 failed | 17 skipped (18)

# AC2（base）
FAIL src/components/EvolutionView.test.tsx > … > retries a failed card exactly once…
     → Test timed out in 5000ms （无重试入口，waitFor([data-testid="evolve-retry"]) 超时）
 Tests  1 failed | 17 skipped (18)
```

### 门禁原始输出（仓库根，Node v24.15.0）

- `npm run install:all` → `INSTALL_EXIT=0`
- `npm run typecheck` → 四子包 `tsc --noEmit` 全过，`TYPECHECK_EXIT=0`
- `npm run test:web` → 默认并发在本机 OOM（环境内存压力，见备注）；改用
  `npx vitest run --pool=threads --maxWorkers=1 --minWorkers=1` →
  `Test Files 43 passed (43)`，`Tests 499 passed (499)`，`EXIT=0`（base 为 494，
  本轮 +5 条全部通过）。
- `npm run build` → `packages/contracts`、`packages/bridge-adapters`、
  `services/control-plane` 均构建成功；`apps/repoqa-web` 的 `tsc --noEmit` 通过。
  `vite build` 在整包并发下两次被 Windows 系统资源错误打断
  （`realpath UNKNOWN` / `EBADF: bad file descriptor` / node `Segmentation fault`，
  报错文件每次不同且均为 node_modules 内第三方文件）；单独执行
  `npx vite build` → `✓ built in 1m 12s`，`WEBBUILD_EXIT=0`。构建无代码/类型错误，
  权威结论以 CI runner 上的 `npm run build` 为准。

环境备注：本机当前可用物理内存约 1 GB（并列多个 agent 的 vitest/npm 进程），
系统 commit 逼近上限，导致默认并发的 vitest 与 rollup 偶发 `JavaScript heap out of
memory` / `EBADF` / 段错误（非断言失败）。CI runner 资源充足，按默认配置运行。
`npm run install:all` 顺带改写的 3 个 `package-lock.json` 已还原，保持 diff 洁净。

### AC6 范围

`git diff --name-only 21727f7...` = 上述 3 个源/测试文件 + 本 plans 文件；无新依赖、
无对外接口形状变更、无新增取消端点、未改服务端与其它视图。
