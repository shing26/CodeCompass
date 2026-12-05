# 契约 — CodeCompass 导入弹窗状态面（C3，冻结 v1.0）

## 基线
仓库 shing26/CodeCompass，base = origin/master `75fe2e7`（C2 已合入，2026-12-05 核实）。
事实（冻结前已在 base 上核实）：
- `apps/repoqa-web/src/components/ImportRepoModal.tsx:625-628` 示例载入失败为 `.catch(() => setSampleBusy(false))`，无任何错误提示。
- 错误段落 `:456`（localError）、`:559`（remoteError）只有 `text-danger`，无 `role="alert"`；文件内没有任何 `role="alert"`。
- 提示（非错误）用 `text-warning`：`:405`（选目录提示）、`:451`、`:571`（克隆重试提示）——与错误语义混在视觉层，需要显式区分。
- 弹窗面板 `:277` 为 `w-[26rem] rounded-lg border border-line bg-surface p-4 shadow-neon`，外层 `:265` 为 `fixed inset-0 flex items-center justify-center`；面板无 max-height/overflow，短视口下底部按钮出界。
- 已有 `ImportRepoModal.test.tsx` 17 条用例（含 Esc、示例载入成功、各失败路径）。

## Allowed paths
- `apps/repoqa-web/src/components/ImportRepoModal.tsx`
- `apps/repoqa-web/src/components/ImportRepoModal.test.tsx`（只追加测试，不改既有断言）
- `plans/design-c3-import-modal.md`（契约原样 + 实施记录）

## Acceptance criteria
- **AC1 示例失败可见可重试**：新增 `sampleError` 状态；示例载入失败时在示例区显示错误文案（danger 语义，`role="alert"`），按钮恢复可点，弹窗不关闭；再次点击可重试。
- **AC2 错误可被读屏感知且语义统一**：localError / remoteError / sampleError 的渲染容器都带 `role="alert"`；真正的失败统一 danger 视觉；纯提示（如选目录、克隆重试指引）保留 warning 视觉且**不**加 `role="alert"`。
- **AC3 短视口可达**：面板加 `max-height: calc(100vh - 2rem)` 级别的上限与纵向滚动（Tailwind 类，如 `max-h-[calc(100vh-2rem)] overflow-y-auto`），600px 高视口下「载入示例」与提交按钮都能滚动到达；宽度仍为 26rem，桌面观感不变。
- **AC4 测试**：追加测试至少覆盖：示例失败显示错误且按钮可再次点击（旧实现会红）；三个错误容器有 `role="alert"`；面板具备 max-height/overflow 类。断言必须能在旧实现下失败（PR 里写论证）。
- **AC5 不回归**：现有 17 条测试全绿；克隆/导入/预览/索引行为与文案不变；不新增依赖。

## Verification commands（实现方亲自跑，Verifier 重跑）
```
cd apps/repoqa-web
npm ci            # 需要时；lockfile 不得变
npm run test
npm run typecheck
npm run build
```
环境：本机 Node 26 会让 jsdom/localStorage 测试失败，请用 Node 24（nvm 切换或与 CI 一致）。

## Forbidden
- 改后端/API/协议；新增依赖；改 vite/tailwind 配置；改其它组件。
- 改或弱化既有 17 条测试；删测试；关 lint/typecheck 让命令变绿。
- 合并、关闭 PR。

---

## 实施记录（Implementer，2026-12-05）

### 分支与基线
- 工作树：`D:\orca\workspaces\CodeCompass\design-c3`（独立 worktree）
- 分支：`shing26/design-c3`
- base：`origin/master 75fe2e7`
- 契约冻结提交：`ff0e498 docs(design-c3): freeze import modal state-surface contract`

### 改动面（仅 Allowed paths）
1. `apps/repoqa-web/src/components/ImportRepoModal.tsx`
   - 新增 `sampleError` 状态；示例载入 `.catch` 复位按钮并用 `describeError` 写入错误文案；错误容器 `role="alert"` + `text-danger`；重试点击前清空旧错误；`reset()` 清空 `sampleError`。
   - `localError` / `remoteError` 容器加 `role="alert"`（保留 `text-danger`），并加测试 id。
   - 面板加 `max-h-[calc(100vh-2rem)] overflow-y-auto`，宽度仍 `w-[26rem]`；面板加测试 id。
   - 纯提示（选目录 `folderHint`、克隆重试 `cloneRetry`）保持 `text-warning` 且未加 `role="alert"`。按契约事实清单，`:451 previewError` 归类为提示，保留 `text-warning`，未加 `role="alert"`。
2. `apps/repoqa-web/src/components/ImportRepoModal.test.tsx`
   - 仅在文件末尾追加 5 条 C3 用例，既有 16 条用例与断言未改动。
3. `plans/design-c3-import-modal.md`（本文件：契约原样 + 实施记录）。

### AC 对应
- AC1：示例失败显示 `import-sample-error`（`role="alert"`、`text-danger`），按钮恢复可点，`onClose` 不调用；二次点击重新调用 `onLoadSample`。
- AC2：`import-local-error` / `import-remote-error` / `import-sample-error` 均 `role="alert"` + `text-danger`；`import-clone-retry` 仍 `text-warning` 且无 `role`。
- AC3：面板类含 `max-h-[calc(100vh-2rem)]`、`overflow-y-auto`，宽度仍 `w-[26rem]`。
- AC4：见下节“旧实现会红”实测。
- AC5：既有用例全绿（数量核对见下）；无新增依赖、无配置改动、无后端改动。

### 契约与基线的一处事实偏差（如实记录）
契约“基线”写 `ImportRepoModal.test.tsx` 有 **17** 条用例；在 base `75fe2e7` 上实际为 **16** 条 `it(`（`git show HEAD:... | grep -c "  it("` = 16）。本次未删除、未改动任何既有用例；追加 5 条后该文件为 21 条。AC5 的“既有用例全绿”按实际的 16 条执行并全绿。

### Verification commands（Node v24.15.0，均在 `apps/repoqa-web` 执行）
- `npm ci`：exit 0（458 packages）；`git status` 确认 lockfile 未变。
- `npm run test`：exit 0，43 files / 491 tests 全绿。
- `npx vitest run src/components/ImportRepoModal.test.tsx`：exit 0，21 tests 全绿。
- `npm run typecheck`：exit 0。
- `npm run build`：首次与 typecheck 并行执行时 esbuild worker 报 `write EPIPE`（环境资源竞争，非代码错误）；单独重跑 exit 0，`✓ built in 1m 12s`。

### AC4“旧实现会红”实测
将 `ImportRepoModal.tsx` 临时替换为 base `75fe2e7` 版本后，只跑 `ImportRepoModal.test.tsx`：
- 4 条新用例失败（示例失败可见/可重试、local `role=alert`、remote `role=alert`、面板 max-height/overflow）；
- 17 条通过（既有 16 条 + clone-retry 提示守卫；该守卫是“保持 warning/不加 alert”的负向保护，旧实现天然通过属预期）；
- 结果：`4 failed | 17 passed (21)`，exit 1。
随后已从备份恢复实现文件，并复跑该文件 21/21 全绿。

