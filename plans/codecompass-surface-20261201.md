# CodeCompass 真正产品面 · 冻结契约

- task-id: `codecompass-surface-20261201`
- 仓库：`shing26/CodeCompass`（基线 HEAD `7d4ede4`，master）
- 定位裁决：ADR-0021 走 **C** —— Web 工作台 = MCP/CLI 事实层的「证据面」，不新增业务语义、不成为第二个对外承诺面。

## 1. 目标

把 Web 工作台里已经存在、但被埋住的确定性证据提升为第一等对象：`file:line` 可点击跳源码、断点状态可解释、commit 可锚定、MCP/CLI 等价调用可复制。不改引擎、不改 API 语义、不新增承诺面。

## 2. Allowed paths（只允许改这些）

| 路径 | 允许的改动 |
|---|---|
| `apps/repoqa-web/src/components/Canvas.tsx` | 链路证据条改造 |
| `apps/repoqa-web/src/components/Inspector.tsx` | 证据面板（反向依赖 file:line、commit 锚定、MCP/CLI 命令复制） |
| `apps/repoqa-web/src/components/RepoOverview.tsx` | 索引 pending 态补真实字段 |
| `apps/repoqa-web/src/components/*.test.tsx` | **仅新增**测试用例；不得改、删、弱化任何既有断言 |
| `apps/repoqa-web/src/types.ts` | **仅新增**可选字段/类型；不得改既有字段含义 |
| `apps/repoqa-web/src/client/RepoQAClient.ts` | **仅新增**只读方法或纯展示辅助；不得改既有方法签名与行为 |
| `apps/repoqa-web/src/App.tsx` | 仅接线（传参/回调） |
| `docs/adr/0021-mcp-cli-is-the-only-public-surface.md` | 仅新增「证据面」定位条款（见 §3.5），不得删除既有裁决 |
| `plans/codecompass-surface-20261201.md` | 本契约（原样保留） |
| `plans/screenshots/*.png` | 运行时截图 |

## 3. 验收标准（逐条可判定）

### 3.1 链路证据条（Canvas）
1. `data-testid="trace-strip"` 内，当前跳必须同时渲染：符号名、**相对路径**、**起止行号**（形如 `src/a/B.java:120-138`；单行时只显示一个行号）。
2. 该证据元素是可点击的（`<button>` 或带 `role="button"` 且键盘可聚焦），点击调用 `onNavigate(file, line, lineEnd, symbol)`——复用既有 Inspector 通道，**不得新增后端接口**。
3. 状态徽标只用真实枚举 `VERIFIED | EXTERNAL | SUSPECT | BROKEN`，且每类有一行可读解释（EXTERNAL=分析边界不是缺陷；SUSPECT=名字不唯一、import 钉不住；BROKEN=解析失败）。
4. 步骤条容器带 `aria-live="polite"`，切换跳数时播报「第 N/M 跳：<symbol> <状态>」。
5. `data-testid="trace-step-label"`、`trace-step-prev`、`trace-step-next` 三个既有 testid **保留且语义不变**（既有测试依赖它们）。

### 3.2 证据面板（Inspector）
1. 反向依赖每一行显示 `file:line`（`ReverseCaller.file` + `ReverseCaller.line`），点击调用 `onOpenFile(file, line, undefined, method)`。
2. 面板显示 commit 锚定：读 `Repo.commit`，三态如实呈现 —— 40 位 hash 显示前 7 位；`hash+dirty` 显示 hash 前 7 位 + 「有未提交改动」；`unversioned` 显示「未纳入版本控制」。**不得编造**，字段缺失显示「未记录」。
3. 面板提供「复制等价调用」：生成文本 `codecompass trace <symbol> <localPath> --json` 与对应 MCP 工具名 `codecompass_trace`，点击写入剪贴板。**只生成文本，绝不执行**。
4. `data-testid` 新增：`evidence-commit`、`evidence-mcp-command`、`reverse-deps-caller`（既有）行内新增可点锚点。

### 3.3 索引真实态（RepoOverview）
1. `repo-overview-pending` 在 `status === 'indexing'` 时显示真实 `localPath` 与 `indexParsed/indexTotal`（有值时）。
2. `status` 为失败态时显示 `repo.error` 原文（已有则保留）。
3. 非 ready 态下若 `fileCount`/`symbolCount` 有值，如实显示；为 0 或缺失时**不显示**，不得写「0 个文件」这类误导文案。

### 3.4 回归不变量
- 既有前端单测断言零改动、全绿。
- `services/control-plane` 全部单测零改动、全绿。
- 断点判定算法（`engine/repoqa-callchain.ts`）零改动。

### 3.5 ADR-0021 修订（仅新增）
在 `docs/adr/0021-mcp-cli-is-the-only-public-surface.md` 追加一节 `## 修订（2026-12-01）：Web 工作台 = 证据面`，内容要点：
- 唯一对外承诺面仍是 MCP 工具面 + CLI，本节不改变该裁决。
- Web 工作台定位从「dogfooding 驾驶舱」扩展为「**证据面** + dogfooding 驾驶舱」：它是 MCP/CLI 事实层的可视化证据呈现。
- 证据面的三条边界：不新增业务语义；不产生新的对外承诺；所有展示数据必须可回溯到引擎的确定性结果或既有接口字段，缺失一律显示「未记录」。
- 明确「不是并列的第二产品」原句保留不变。

## 4. Verification commands（Verifier 亲自重跑，实现方自评不算证据）

```bash
npm run install:all
npm run typecheck
npm run test:web
npm run test
npm run build
```

额外人工核验：
- `git diff --stat` 只出现 §2 的路径。
- 既有 `*.test.tsx` 文件在 `git diff --numstat` 中删除行数必须为 0。
- 断点状态枚举在 diff 中未被改名。

## 5. 运行时验收

1. 真实启动（control-plane + web dev），导入示例仓库（`POST /api/repos/sample`）或本机真实仓库。
2. 截图（存 `plans/screenshots/`）：`1280-trace-strip.png`、`390-trace-strip.png`、`1280-evidence-panel.png`、`390-evidence-panel.png`、`overview-before-1280.png`。
3. 1280 与 390 宽下：无横向溢出（`documentElement.scrollWidth - clientWidth === 0`）、console 0 error；**§2 Allowed paths 内**本次涉及的可点元素高度 ≥44px。
   - 口径修订（2026-12-01，owner 裁定）：本条原文为「所有可点元素高度 ≥44px」，与 §2「只允许改 `Canvas.tsx` / `Inspector.tsx` / `RepoOverview.tsx` 等三个组件」自相矛盾——全站 <44px 元素大量位于 TopBar / Sidebar / `components/overview/*` / SubgraphPanel / MermaidDiagram / AskDock，这些路径 §2 明确不允许改。裁定为**收窄到 §2 范围**：本次涉及的可点元素必须达标；§2 之外既有的 <44px 元素**只记录、不计入**，另立独立票处理。
4. 截图为真实运行界面，**不得用 mock 或设计稿**。

## 6. Forbidden（任一发生即验收失败）

- 改 `services/control-plane/**` 任何文件（业务逻辑、路由、引擎）。
- 改 `packages/**`。
- 改 17 个 `codecompass_*` MCP 工具的签名、数量或描述。
- 改断点判定算法或状态枚举名。
- 改/删/弱化任何既有测试断言；跳过测试不记录。
- 关 lint / typecheck / 降级 strict 消警。
- 改 CI 配置（`.github/**`）。
- 新增生产依赖（`dependencies`）。
- 改 README / CHANGELOG / CONTEXT / HANDOFF / 版本号五处。
- 实现方自宣通过。
- 未经 owner 书面签收合并。

## 7. 证据绑定

交付时必须给出：`git rev-parse HEAD` + `git status --short` + 上面 Verification 的原始输出。

## 实现说明

（本节为实现方追加，以上冻结条款未改动。）

### 落点

- `Canvas.tsx`：`trace-step-bar`（`aria-live="polite"` + sr-only「第 N/M 跳：<symbol> <状态>」播报）、`trace-step-evidence`（符号名 + 相对路径 + 起止行号，点击复用 `onNavigate`）、四种状态徽标与 `trace-step-status-note` 一行解释；既有 `trace-step-label` / `trace-step-prev` / `trace-step-next` 语义不变。
- `Inspector.tsx`：`EvidencePanel`（`evidence-commit` 三态、`evidence-mcp-command` 只复制不执行）、反向依赖行新增 `reverse-deps-caller-anchor`（显示 `ReverseCaller.file:line`，点击 `onOpenFile(file, line, undefined, method)`）；既有 `reverse-deps-caller` 行为保留。
- `RepoOverview.tsx`：pending 态显示 `localPath`、`indexParsed/indexTotal`，非 0 的 `fileCount`/`symbolCount` 如实显示，错误原文保留。
- `App.tsx`：仅向 Inspector 透传 `repo={currentRepo}`。
- ADR-0021：仅追加 §3.5 要求的修订节。

### 偏离契约之处（主动申报）

1. **MCP 工具名**：契约 §3.2.3 写 `codecompass_trace`，但仓库真实工具名是 `codecompass_trace_call_chain`（17 个冻结工具之一，不存在 `codecompass_trace`）。按「不得编造、所有展示可回溯」的边界，面板显示真实工具名；`codecompass_trace` 仍是它的子串。若 owner 坚持契约字面值，需先裁决是否允许展示一个不存在的工具名。
2. **反向依赖点击行号**：契约 §3.2.1 要求点击传 `ReverseCaller.line`，但既有测试（不得改动）断言既有 `reverse-deps-caller` 点击传 `callLine`。因此既有按钮保持原行为，新增的 `file:line` 锚点按契约传 `line`——两个语义都可见、都可点。
3. **44px 触达高度**：Canvas / Inspector / RepoOverview 内所有本次涉及的可点元素已 `min-h-[44px]`；运行时探针仍有 26 个 <44px 的可点元素，全部位于 §2 不允许修改的路径（TopBar、Sidebar、`components/overview/*`、SubgraphPanel、MermaidDiagram、AskDock）。要全站达标必须扩大 Allowed paths。
4. **截图启动方式**：使用 `npm run build` 产物由 control-plane 单进程静态托管（`http://127.0.0.1:43111`）真实运行，未使用 vite dev；截图与探针均为真实界面。
5. **Lockfile**：`npm run install:all` 会把四份 lockfile 的版本戳从 0.6.0 刷成 1.10.0（仓库既有漂移）。已把三份子项目 lockfile 还原；根 `package-lock.json` 在开工前就是 dirty，未纳入本次提交。Verifier 重跑 install:all 后同样会看到该漂移。

