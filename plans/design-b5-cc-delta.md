# 契约 — CodeCompass 差异影响结果列表不可点击（P2，冻结 v1.0）

## 基线
仓库 shing26/CodeCompass，base master `1dff958ea572388d53e126f0f3b7327ce4da10f4`（第四批合并后）。

审计事实：
- `apps/repoqa-web/src/components/ArchitectureDeltaView.tsx`：ScenarioGuide 第③步写「点击结果中的符号，定位受影响的调用方」；只有 mermaid 图接了 `onNavigate`。
- 新增路由、删除路由、断边、受影响 API 四个列表均为无 onClick 的 `<li>` 纯文本；`route.file` / `route.lineStart` / `edge.from` / `edge.to` / `api.routeSymbol` 已带文件与行号。
- 组件 props 已有 `onNavigate?: (file: string, line: number) => void`。

## Allowed paths
- `apps/repoqa-web/src/components/ArchitectureDeltaView.tsx`
- `apps/repoqa-web/src/components/ArchitectureDeltaView.test.tsx`（只扩展）
- `plans/design-b5-cc-delta.md`（契约原样 + 实施记录）

## Acceptance criteria
- **AC1 四个列表可跳转**：新增路由、删除路由、断边、受影响 API 的条目可点击，调用 `onNavigate(file, line)`；断边两端各给一个可点入口（from 与 to，标签能区分）；受影响 API 用 `api.routeSymbol.file/lineStart`。
- **AC2 键盘可达**：用 button/带 href 的 a 等原生可聚焦元素，Tab 可达、Enter/Space 可触发；有 hover/focus 可见指示；不嵌套交互元素。
- **AC3 缺失数据降级**：file 缺失/为空或 line 非法时该条目保持纯文本，不抛错、不调用 onNavigate。
- **AC4 不回归**：mermaid 图导航、布局、ScenarioGuide 其它行为不变；不新增依赖。
- **AC5 测试**：扩展 `ArchitectureDeltaView.test.tsx`，从渲染结果点击四个列表（含断边两端）断言 onNavigate 参数；旧实现上必须红（点击无回调，属行为缺失而非缺导出）。
- **AC6 门禁全绿**（仓库根，Node 24）：
  ```
  npm run install:all
  npm run typecheck
  npm run test:web
  npm run build
  ```
- **AC7 范围**：diff 只允许上述文件；无接口/路由/schema 改动。

## Forbidden
- 只改引导文案；用整行 div onClick 但不可聚焦；改既有断言换绿；新增依赖；合并、关闭 PR。

## 交付
独立 worktree，从 base 起分支；提交 push 并开 PR 到 master；自持 PR 到 CI 全绿；回报冻结 HEAD、CI、实测测试数、旧实现红证据、diff 清单。不合并、不关闭。

---

## 实施记录

### 改动摘要

- `ArchitectureDeltaView.tsx`
  - 新增 `navigationTarget(file, line)`：file 必须是非空字符串（拒绝纯空白），line 必须是正整数；非法目标返回 `null`。
  - 新增 `DeltaNavEntry`：目标有效且 `onNavigate` 存在时渲染原生 `<button type="button">`（Tab 可达、Enter/Space 原生触发、hover/focus-visible 有颜色+下划线+outline 指示）；否则渲染纯文本 `<span>`，不制造假交互。
  - 四个列表接入：新增路由（`delta-added-route`）、删除路由（`delta-removed-route`）、断边之 from（`delta-edge-from`）/ to（`delta-edge-to`，分别带「调用方」「被调用方」标签）、受影响 API（`delta-impact-route`，取 `api.routeSymbol.file/lineStart`）。
  - mermaid `onNavigate` 传递、ScenarioGuide 文案与其余布局未改。
- `ArchitectureDeltaView.test.tsx`：仅追加 `结果列表跳转 (C8)` describe（7 条测试），既有断言零改动。

### 旧实现红证据（AC5）

命令（将组件临时还原为 base `1dff958`，保留新测试）：

```
npx vitest run src/components/ArchitectureDeltaView.test.tsx --no-file-parallelism
```

结果：`Tests 6 failed | 8 passed (14)`，失败恰为新增的 6 条行为测试：

- navigates to the added route file and line on click (AC1)
- navigates to the removed route file and line on click (AC1)
- gives a broken edge two distinguishable navigable ends (AC1)
- navigates an impacted API through routeSymbol.file/lineStart (AC1)
- renders entries as native buttons activatable from the keyboard (AC2)
- degrades entries with empty file or invalid line to plain text (AC3)

旧实现下 `delta-*-route` / `delta-edge-*` 测试 id 不存在（点击无回调），属行为缺失而非缺导出；未改既有断言。

### 门禁（Node v24.15.0，仓库根）

| 命令 | 结果 |
| --- | --- |
| `npm run install:all` | 通过 |
| `npm run typecheck` | 通过（contracts / bridge-adapters / control-plane / repoqa-web） |
| `npm run test:web` | 通过：43 个测试文件、506 条测试全绿 |
| `npm run build` | 通过（四个 workspace 构建成功） |

说明：首次全量 `test:web` 因本 worktree 的 `es-toolkit` 安装文件缺失（缺 `isNull.mjs`，环境残留）导致 `Inspector.test.tsx` 套件加载失败；删除该包并重新 `npm install --prefix apps/repoqa-web` 后复跑全绿，未改任何源码/锁文件。

### 范围

diff 仅涉及契约允许的两个组件文件与本文档；无接口/路由/schema/依赖变更。
