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
