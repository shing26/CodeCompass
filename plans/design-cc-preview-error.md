# 契约 — CodeCompass 导入弹窗「预览失败」错误语义统一（C5，冻结 v1.0）

## 基线
仓库 shing26/CodeCompass，base = master `d196e258`（2026-12-06 核实）。
事实（冻结前已在 base 上逐条核实）：
- `apps/repoqa-web/src/components/ImportRepoModal.tsx:452-458`：`import-preview-error` 渲染为 `<p data-testid="import-preview-error" className="mb-2 text-xs text-warning">`，**没有 `role`**，用警告色。
- 同弹窗另两处错误：`:461` `import-local-error` 与 `:568` `import-remote-error` 都是 `role="alert"` + `text-danger`——同一弹窗里错误有两种语义。
- 现有测试 `ImportRepoModal.test.tsx`：「surfaces a preview failure…」只断言文本；另有「C3: clone-retry guidance stays a warning hint without role="alert"」断言**重试提示**保持 warning 且无 role——那是提示不是错误，本次不动。
- CI（Node 24）：`npm run install:all` → `typecheck` → `test` → `test:web` → `test:bridge` → `build`。

## Allowed paths
- `apps/repoqa-web/src/components/ImportRepoModal.tsx`
- `apps/repoqa-web/src/components/ImportRepoModal.test.tsx`
- `plans/design-cc-preview-error.md`（契约原样 + 实施记录；目录不存在则新建）

## Acceptance criteria
- **AC1 语义统一**：`import-preview-error` 改为 `text-danger` + `role="alert"`；文案内容、出现条件、提交按钮仍可用（预览失败不阻塞本地导入）这些行为不变。
- **AC2 测试**：在现有测试「surfaces a preview failure…」里**追加**断言（`role="alert"`、`text-danger`），或新增一条；不得删改既有断言。PR 中写明新断言在旧实现上会红（`text-warning`、无 role）。
- **AC3 提示不动**：clone-retry 提示仍是 `text-warning` 且无 `role`；该测试一字不改。
- **AC4 门禁全绿**（仓库根）：
  ```
  npm run install:all
  npm run typecheck
  npm run test:web
  npm run build
  ```
- **AC5 范围**：`git diff --name-only d196e258...HEAD` 只允许三个 Allowed 文件；不改 package.json / 测试配置 / 其它组件。

## Forbidden
- 改其它错误/提示的语义；改测试配置或跳过测试；新增依赖；合并、关闭 PR。

## 实施记录

- 起始 SHA：`d196e258ddd2f76362de4f8658dd4b033005518d`（master），`git status --short` 起始为空。
- 分支：`shing26/cc-preview-error`（独立 worktree）。
- **AC1**：`ImportRepoModal.tsx` 中 `import-preview-error` 由 `className="mb-2 text-xs text-warning"`（无 role）改为 `role="alert"` + `className="mb-2 text-xs text-danger"`；文案、出现条件、提交按钮行为不变。
- **AC2**：在既有测试「surfaces a preview failure without blocking the local import flow」末尾**追加**两条断言：`toHaveAttribute('role', 'alert')` 与 `toHaveClass('text-danger')`；既有断言一字未删改。
- **AC3**：clone-retry 提示及其测试（`C3: clone-retry guidance stays a warning hint without role="alert"`）未改动。
- **AC4 门禁结果**（仓库根，Node v24.15.0）：
  - `npm run install:all` → EXIT=0
  - `npm run typecheck` → EXIT=0
  - `npm run test:web` → EXIT=0（Test Files 43 passed，Tests 491 passed）
  - `npm run build` → EXIT=0（✓ built）
- **AC5 范围**：`git diff --name-only d196e258...HEAD` = 3 个 Allowed 文件，另无改动。
- 环境备注：首次 `install:all` 在 Windows 上对 `monaco-editor` 出现一次 `TAR_ENTRY_ERROR`（漏解出 `inlineCompletionContextKeys.js`），导致首次 `build` 失败；重装该包（同版本 0.52.2）后 build 通过。属安装产物问题，不影响代码变更；`npm install` 顺带改写的 3 个 `package-lock.json` 版本串（0.6.0→1.10.0 的既有漂移）已还原，保持范围洁净。
