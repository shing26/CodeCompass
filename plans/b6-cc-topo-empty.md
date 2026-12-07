# B6-CC 契约（冻结 v1.0，2026-12-07）

- 仓库：shing26/CodeCompass（本地 D:/CodeCompass）
- base：`35076c3022b6ecb2994c67d546fee7ebb16dc775`
- 任务：无 Top API 的仓库进入拓扑视图后，调用链区不再永久停在骨架屏

## 背景与证据（base 实测）

- `apps/repoqa-web/src/context/ChatRuntimeContext.tsx:157-171`：自动追踪只在
  `dashboard.topApis?.[0]` 存在时触发，且用 `autoTracedRepoRef` 守卫一次；
  `topApis` 为空时什么都不发生。
- `:251-261`：`canvasTraceEmpty` 只从「最近一条已完成 assistant 消息 break=true
  且零锚点」推导；没有消息时恒为 false。
- `apps/repoqa-web/src/components/Canvas.tsx:305`：
  `flowAnchors.length === 0 && !traceEmpty` 渲染 `FlowSkeleton` → 无 Top API 的
  仓库永久骨架屏。
- `Canvas.test.tsx:127-146`：已覆盖「解析中骨架」「解析完零锚点出 flow-empty」
  两态，没有覆盖「根本没有可自动追踪的 Top API」。

## Allowed paths（只允许这些文件）

- `apps/repoqa-web/src/context/ChatRuntimeContext.tsx`
- `apps/repoqa-web/src/components/Canvas.tsx`
- `apps/repoqa-web/src/App.tsx`（仅当需要把新的空态原因传给 Canvas）
- `apps/repoqa-web/src/App.test.tsx`
- `apps/repoqa-web/src/components/Canvas.test.tsx`
- `plans/b6-cc-topo-empty.md`

需要其它文件时停止并回报。

## Acceptance criteria

1. **无 Top API 不再永久骨架**：仪表盘加载完成、`dashboard.topApis` 为空且当前
   为拓扑视图时，调用链区必须显示确定性的空态（`data-testid="flow-empty"`），
   不得显示 `flow-skeleton`。
2. **空态口径准确**：无 Top API 时的文案必须说明「该仓库没有可自动展开的
   Top API / 可手动选择符号发起追踪」，不得复用「这条链路没有解析到任何静态
   调用边」这句（那是已发起追踪后的结论，二者不得混淆）。
3. **有 Top API 行为不变**：`topApis` 非空时每个仓库仍只自动追踪首条一次；
   追踪进行中仍显示骨架；解析完成零锚点仍显示原「没有解析到任何静态调用边」文案。
4. **手动追踪不受影响**：无 Top API 的仓库，用户从符号树/对话发起追踪时，
   追踪进行中仍显示骨架，完成后按结果出卡片或原零锚点文案。
5. **不加请求、不造数据**：不得为此新增网络调用、伪造 anchors 或把空态伪装成有链路。
6. **测试**：`App.test.tsx` 新增用例——client 的 dashboard 与 radar 均
   `topApis: []`，选库后落在拓扑视图，断言 `flow-empty` 存在、`flow-skeleton`
   不存在、文案点明「Top API」；`Canvas.test.tsx` 覆盖两种空态原因互不串文案。
   既有自动追踪用例保持全绿。不得删改弱化既有断言。
7. **行为级红**：只回退 `ChatRuntimeContext.tsx`（及新增 prop 接线）到 base，
   保留测试，新用例必须因 `flow-skeleton` 仍在 / `flow-empty` 缺失而失败；
   不得靠类型错误制造红。恢复后全绿。
8. **门禁**：见下全部通过。

## Verification commands（实现方与 Verifier 都亲自跑）

```
npm run install:all
npm run typecheck
npm run test:web
npm run build
```

## Forbidden

- 用定时器/固定延时隐藏骨架屏；把「加载中」直接当「空」。
- 为无 Top API 的仓库伪造一条调用链；新增 API 调用。
- 删除/弱化既有测试、跳过测试、关闭 typecheck/lint、引新依赖。

## 交付

PR（base 为上述 SHA），报告：HEAD、diff 文件清单、测试计数、行为级红原始输出
与恢复结果、门禁每条结果、PR 链接。实现方拥有 PR 到可合并为止，不合并。

---

## 实施记录

### 改动摘要

- `ChatRuntimeContext.tsx`
  - 新增 `canvasNoTopApi`（context 值）：`!dashboardLoading && dashboard` 且
    `dashboard.topApis` 为空、且本次进入拓扑视图尚未发起过任何链路
    （`messages.length === 0`）时为 true。
  - 判据只做状态推导：没有新增请求、没有伪造 anchors。一旦用户手动发起追踪
    （消息流非空），该值为 false，行为交回原有「骨架 → 结果 / 零锚点文案」路径。
  - 有 Top API 时恒为 false，自动追踪逻辑（`autoTracedRepoRef` 一次守卫）未改。
- `App.tsx`：消费 `canvasNoTopApi` 并作为 `noTopApi` 传给 `<Canvas>`。
- `Canvas.tsx`
  - 新增 `noTopApi?: boolean` prop（默认 false）。
  - 零锚点渲染分支拆成三种、互斥：
    - `traceEmpty` → 原 `flow-empty`（`data-empty-reason="empty-trace"`，文案不变）；
    - `!traceEmpty && noTopApi` → 新 `flow-empty`（`data-empty-reason="no-top-api"`）；
    - `!traceEmpty && !noTopApi` → 原 `FlowSkeleton`。
  - 新空态文案：说明「这个仓库没有可自动展开的 Top API」+「可在左侧符号树选择
    符号，或从上方概览的枢纽符号手动发起追踪」，不复用「没有解析到任何静态调用边」。
- 测试（只增不改既有断言）
  - `App.test.tsx` 新增 `B6-CC no-Top-API topology empty state` 2 条：
    1. dashboard / radar 均 `topApis: []`，选库落拓扑视图后 `flow-empty`
       (`no-top-api`) 存在、`flow-skeleton` 不存在、文案含「Top API」，
       且未调用 `queryRepo`；
    2. 从枢纽符号手动发起追踪：进行中仍显示骨架；完成后零锚点回到原
       `empty-trace` 文案。
  - `Canvas.test.tsx` 新增 `Canvas no-Top-API empty state (B6-CC)` 3 条：
    无 Top API 空态出现且不复用零锚点文案；`traceEmpty` 优先且不复用 Top API
    文案；两种原因都不成立时仍是骨架。
  - 新增 `controlledStream()` 测试替身（保持 in-flight 直到测试显式 `finish()`）。

### 行为级红证据（AC7）

回退 `ChatRuntimeContext.tsx` 与 `App.tsx`（新增 prop 接线）到 base，保留测试：

```
npx vitest run src/App.test.tsx -t "B6-CC no-Top-API"
```

结果：`Tests 2 failed | 53 skipped (55)`，两条新用例均因 `flow-skeleton` 仍在 /
`flow-empty` 缺失而失败：

```
FAIL src/App.test.tsx > B6-CC no-Top-API topology empty state > shows flow-empty (not flow-skeleton) after the dashboard loads with no top API
Error: expect(element).not.toBeInTheDocument()
expected document not to contain element, found <div
  class="mx-auto mb-4 flex max-w-md items-center gap-2"
  data-testid="flow-skeleton"
> ... </div> instead
 ❯ src/App.test.tsx:560:55

FAIL src/App.test.tsx > B6-CC no-Top-API topology empty state > keeps the skeleton while a manual trace is still resolving, then shows the original zero-anchor copy
TestingLibraryElementError: Unable to find an element by: [data-testid="flow-empty"]
 ❯ src/App.test.tsx:575
```

恢复 `git apply` 后重跑：全绿（见下）。

### 门禁读数（实现方亲跑）

- `npm run install:all`：通过（npm install 4 个包；顺带同步的 lockfile 版本号
  变更已回退，未纳入 diff）。
- `npm run typecheck`：通过（contracts / bridge-adapters / control-plane / web 全绿，无输出错误）。
- `npm run test:web`：43 个测试文件、511 条测试全部通过（本次新增 5 条：App 2、Canvas 3）。
- `npm run build`：通过（`✓ built in 1m 18s`，仅既有 chunk 体积警告）。
