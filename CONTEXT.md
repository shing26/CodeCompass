# CodeCompass — Context

## Status
24 ADRs（0001–0024；最近：0018 孤儿桶语义收窄=只声称可调用符号、0019 MCP 审计日志记录入参出参、0020 Web 工作台重新产品化=双面体再平衡、**0021 定位定稿=MCP/CLI 唯一对外产品面，Web 为维护者 dogfooding 驾驶舱与演示面**、0022 TS/JS 模块路径消解语义、0023 工件浏览器验收边界=只回答「能不能用」，不冒充「对不对」、**0024 chat 进度契约=让服务端在干嘛可见，但不替用户做决定**）+ MCP 工具面 17 个（冻结不变）。**定位（唯一权威）**：对外只承诺 MCP 17 工具 + CLI；Web 是内部工具，不作对外承诺；新想法只走「降低误报/提升精度」或「维护者日常要用」两条通道，都答不上来=不做（ADR-0021）。当前版本 1.8.0（**chat 流式可感知批**：`progress`/`hint`/`heartbeat` 三事件 + ChatView 进度行/慢提示 + CLI REPL 进度 + 180s 模型超时；R5-05 销项；见 `.scratch/v1.8-chat-progress/spec.md`）。1.7.0 为**工件浏览器验收批**（真 Chromium 工件门 + 旁车回执 + release 接线；见 `.scratch/v1.7-artifact-browser-gate/spec.md`）。1.6.0 为 TS/JS 模块路径消解批（L1）；此前 1.4.0（**上手与可用性手术批**：示例项目一键载入 / 粘贴 TS 片段即出调用图 / 子图焦点模式（深度可调 + 点击换中心 + 聚合可展开）/ `codecompass trace` 终端调用树 / README 已知限制章节；见 `.scratch/v1.4-usable-tool/spec.md`）。1.3.0 为**让工具停止编造批**（红线修复：路由入口伪造调用链的兜底删除、EXTERNAL 语义、拓扑概览层；见 `docs/reports/产品体验报告-Round5.md`）。此前 1.2.0（**工作台产品化批**：反转 v0.31「Web 只减不增」——一级导航 5 项（chat/代码拓扑/变更审计/Diff 影响面/体检）+ 体检面（`GET /api/repos/:id/scan` HTTP twin、五桶、精度态势、检索命中原样查看）+ 导入 202+WS 流化（`POST /api/repos` **破坏性变更**：202 `{repo(taskId)}` 取代 200/201 同步 ready）+ 关库自保；**MCP 主轴与 17 工具冻结不动**，双轨制纪律（MCP 面精度论证 / Web 面 dogfooding 论证）见 **ADR-0020**；见 `.scratch/v1.2-workbench-revival/spec.md`）。此前 1.1.0 为**检索取证与证据诚实批**（`searchChunks` LIKE 转义真 bug → 4 道豁免题先红 + 9 桶检索棘轮（fail-closed 入 e2e）→ FTS5(trigram) 双路径（排序键 `file_path,line_start,id` 钉死、写路径收口 2 帮手、开库自愈兼老库升级）→ chunk 覆盖 TS/TSX/JS/PY 注释与 `.md` 结构化切分（self 73→3389，**豁免题转正 exempt=0**）→ `turnId` 决策链可整段取出（args 掩码前置）→ **真仓 top-10 假阳性冻结门**（frozen↔verdicts 账实一致、零 clone、不得外推）→ M1 口径修正（样本相关读数）；票 10 探针重跑 deferred 于 provider 402（触发线=额度恢复）；见 `.scratch/v1.1-retrieval-honesty/spec.md`）。此前 1.0.0（**v1.0 锚点**：17 工具 v1 契约冻结 + npm 首发 + M4=1 + M1 重判 40%；此前 0.31.0 为**精度优先批**：真实仓库假阳性率首次可度量——`scripts/precision/scan_precision.ts` 三样本一条命令复跑 + 逐条判定入档 + `--score` 复算 M1、`--edges` 边级归因、`--ratchet` 冻结基线棘轮；Go receiver 绑定三处主因修复（短声明不记类型、裸调用误继承 selfType、字段与跨文件类型未追踪），lazygit 孤儿 −13.1%、其 dynamic 调用边 −800；TS 适配器改 `jsx ts` 方言；M2 桶污染归零；README/benchmark/协作文档/CONTEXT 四处实现漂移收口；**MCP 工具面 17 个与契约零变化**，见 `.scratch/v031-precision/spec.md`）。**同批续批（2026-09-18/21）**：ADR-0018 桶语义三裁决落地（孤儿桶只声称可调用符号，lazygit 孤儿 2805 → 1807，普查守恒由 `census.candidatesBeforeRules` 真等式把守）、ADR-0019 MCP 审计日志（`registerPlain` 唯一收口点，脱敏/截断复用 sink）、语言注册表单表派生、错误码单一源 `packages/contracts/src/error-codes.ts`、TS 接收者定型（self 孤儿 283 → 236）、**评估维补齐批 12–16**（E-M12 审计 / E-M7 幂等 / E-M10 通用协议套件 / E-M4 token 对比 / E-M5 自愈率；外部评分 63/81 → 预期 73/81）、v0.31 整条线双轴评审 + P1 修复（见 `docs/reports/code-review-2026-09-21.md`）。此前 0.30.0 为**去极客化战役**（chrome 全中文化（工程通用语保留）、机器枚举走展示层映射、111 处任意值字号收两档、styles.css 销号、四张权威对照表+双哨同表（见 `.scratch/v030-degeekify/spec.md` 表 A-D），MCP/REST/契约值零变化）。此前 0.29.0 为安全+韧性收口批（出库掩码不变式、clone 瞬断退避、cockpitBaseUrl 深链单一权威、TimedFetch 注入、StatusStepper 复位、企业套件裁决销项——`.scratch/v029-resilience-hardening/`）。0.26.0（**门禁运行史 + 问答/演进口心智分离**——v0.26-B 三票落地 `gate_runs`/`gate_run_routes` 双表 + `POST gate/run`（服务器端跑 analyzeDiff+evaluateDiffPolicy 落库）+ `GET gate-runs` newest-first 回放（ADR-0017 语义=服务器端执行史非 CI 遥测），CiGateView 三段化 + 行内两层受波及树（route 节点跳 Inspector）；v0.26-A 四票确立「问现状/要方案」canonical 对子 + 底线「引擎只读，改动由你执行」常驻 + PlanCardView 重塑为方案摘要（CTA 桥到演进）+ 演进侧命名族归一（惯例/落位表/死代码清单/风险 Checklist）+ copy-guard 文件系统级文案回归哨；实拍接线 styles.css（chat 样式自 446473d 起漏挂从未生效）+ 补齐 8 个 CSS 变量别名；收口 review 加 `^-` git ref 选项注入双层守卫。MCP 契约零变化，REST 新增 gate 两面 additive；e2e 60、控制面 588、web 320、决策 `.scratch/v026-*/spec.md`）。此前 0.25.0 为 P0 工程结构批 + 原生目录选择器（http.ts/App.tsx 拆域、STA FolderBrowserDialog 根治导入手输），0.24.0 为 chat-merge（对话式智能体融入 Workbench；独立 chat_sessions/chat_messages 表），v0.22.0/v0.23.0 scan dogfooding 修复与信号提纯源自 `.scratch/scan-dogfooding-v021/` 与 `.scratch/scan-purify-v023/` 取证。

## Naming

- **CodeCompass**：产品 canonical 名（仓库、bin、CHANGELOG、MCP 工具前缀 `codecompass_`）。
- **RepoPulse**：曾用名，仅存于历史文档与 ADR 标题，等价于 CodeCompass。
- **RepoQA**：代码命名空间（`apps/repoqa-web`、`RepoQAClient`、`repoqa-*` 模块），非独立产品名。
- **MHW_***（Multi-Harness Workbench）：宿主工作台层的命名残留（环境变量 `MHW_CP_PORT`/`MHW_DATA_DIR` 与 `/tasks`、`/harnesses` 端点），指 Control Plane 承载的 harness 编排面。

## Glossary

| Term | Definition |
|------|------------|
| Harness | Autonomous coding / execution agent runtime. |
| Control Plane | Local Node/TypeScript service for routing, lifecycle, audit, and token accounting. |
| Orchestrator | Control Plane component decomposing intent into Tasks and assigning Workers. |
| Worker | Harness executing coding, shell/script, or browser tasks. |
| Task | Unit of work with resumable states and per-Task token accounting. |
| Session | User-scoped collaboration linking Harnesses to shared artifacts. |
| Workspace | Exportable/importable local organizational container. |
| Bridge | Adapter layer translating Harness-native protocols into a unified JSON-RPC/SSE protocol. |
| Sidebar Queue | Persistent left panel listing Tasks; primary management surface in v1. |
| Command Palette | Fast creation/dispatch entry point layered on top of templates and free-form input. |
| Canvas | Visual task-flow surface for monitoring and selection, not primary creation in v1. |

## CodeCompass Glossary

| Term | Definition |
|------|------------|
| CodeCompass（曾用名 RepoPulse） | 本地优先的只读代码事实层，**主轴 MCP**：导入仓库后生成 AST 符号、调用链、chunks，经 17 个 `codecompass_*` 工具向 coding agent 提供可点击代码证据。**唯一对外产品面 = MCP 工具 + CLI**（ADR-0021）；Web 界面是**维护者 dogfooding 驾驶舱与演示面**（内部工具，不构成对外承诺）。 |
| Repo Index | 某仓库在指定 commit 下的只读解析快照，包含元数据、symbols、chunks 与索引状态，不写回源码。 |
| AST Symbol | 静态解析出的可定位代码单元，如 class、method、route、field，必须带 file/line range。 |
| Call Edge | 静态解析出的调用关系；不等同于运行时链路，也不能推断接口动态绑定。 |
| Call Chain | 从入口 symbol 沿 Call Edge 得到的受深度限制的静态链路。 |
| Route Chain | HTTP 请求从 Controller 到 Service/Mapper 的静态调用路径。 |
| Anchor | 指向真实 file:line 的代码证据；只有 raw file 校验通过才能展示。 |
| Static Analysis Break | 调用图无法继续解析的位置；必须明确标记，禁止自动补全猜测。 |
| Reverse Deps（反向依赖） | 以某符号为目标的静态 Call Edge 反向查询，返回调用它的 caller 列表；正向桥接边不进入反向索引。 |
| Subgraph（子图） | 以 start 符号为中心的双向静态邻接提取（1-Hop Caller + 1~3 Hop Callee），用于 Graph RAG 上下文与子图视图。 |
| Module Scope（模块作用域） | 多模块仓库（Maven 多模块 / monorepo 工作区）中符号的物理所属模块；仅在仓库跨越多个模块时标注，用于消解同名符号歧义。 |
| Aggregate Node（聚合节点） | 画布规模控制下代表被收拢的深层节点/边的单个占位节点；它不是静态符号，不携带锚点。 |
| Chunk | 由 README、doc comment 等切分出的可检索文本单元；不默认等于 embedding。 |
| Sensitive Context Masking | 代码或配置进入 LLM 前对 password、token、AK/SK、私钥等内容的确定性脱敏。 |
| Evidence Plane | 用户行为、结果、反馈、错误与质量事件组成的本地只读事件层。 |
| Golden Dataset | 冻结 repo commit、固定问题与人工标注 ground truth 的回归集，是发布 gate 而非示例。 |
| Recall@K | 真实调用链/符号出现在返回 top-K 证据中的比例，K 必须固定。 |
| Quick Tour | 基于真实 symbols 生成的单个预填问题流程，目标是让用户一次看懂一个调用链。 |
| Onboarding Dashboard | 索引后生成的一屏仓库简报；当前是待验证功能，不是 Ready 的同义词。 |
| Composite Tool（复合工具） | 由多个确定性图谱查询组合成的 MCP 工具（`codecompass_diagnose`、`codecompass_refactor_plan`）；零 LLM、可单测可重放，叙述与补丁由 LLM 编排层生成（ADR-0005/0006）。 |
| Diagnose Chain（穿透链路） | 从入口符号（方法名或 "METHOD /route/path"）出发的分层链：FRONTEND_COMPONENT → HTTP_ROUTER → SERVICE → DATA_MAPPER；每层标 VERIFIED / BROKEN / SUSPECT，层级按语言可降级，缺层不硬凑。 |
| Blast Radius（爆炸半径） | 以目标符号为根的反向递归调用方聚合，含直接/间接计数、受影响对外路由、桥接受影响的前端组件与 HIGH/MEDIUM/LOW 风险评级。 |
| Deep-Link（驾驶舱深链） | 带 `?repo=&focus=&traceId=&mode=diff` 的工作台 URL，用于现场还原一条链路或差异视图；深链落在卡片流上（ADR-0007）；宿主由 `cockpitBaseUrl` 单一权威生成——展示面跟实际绑定面走，LAN 逃生（MHW_CP_HOST）时深链仍可达（v0.29/V27-22，取代旧硬编码 localhost）。 |
| HTML Artifact（诊断工件） | `codecompass export` 输出的单文件自包含 HTML：内联 mermaid 运行时、链路步骤与代码切片，断网可渲染、可随 PR 归档。 |
| Module Evolution（模块演进） | DEPRECATE（安全下线：模块聚类 + 固定点级联孤立死代码 + 清理 Checklist）与 EXTEND（功能扩展：挂载点 + 事务边界证据 + 解耦模式脚手架）两条确定性推演管线；脚手架是推荐写法而非补丁（ADR-0006）。 |
| Domain Radar（领域雷达） | 符号图的全景聚合：出入度 + 确定性 PageRank（阻尼 0.85、悬挂节点权重重分配、桥接边计入入度）+ 三栏输出；意图锚点 = 模糊匹配链 + doc-chunk 证据 + 图排名增益，零 embedding。 |
| Story Beats（分步演播） | 工件内把推演步骤转为 Prev/Next 步进卡片并与代码切片联动；仅落在自包含 HTML 工件端；Web 端不做（ADR-0009 定案，早前「推 v1.0」表述作废）。 |
| Live Trace Strip（实时演播带） | v0.11 在 Web 驾驶舱 Canvas 底部新增的实时 trace 步进条（Prev / 步骤 N/M / Next），步进时联动画布居中 + Inspector 切片高亮；区别于离线 Story Beats（ADR-0009 的工件端演播），它是 SSE 问答 `done.payload.trace` 的实时消费（见 Stage 4）。 |
| Brand Badge（品牌徽标） | 依依赖/配置关键词确定性贴标的技术栈 SVG 徽标（Spring/Redis/MySQL 等），是证据标注而非装饰。 |
| Async Tool Call（异步工具调用） | MCP 长操作的契约：同步部分只做校验与前置门禁（失败即抛、不落库），建行后立即返回 `indexing` 状态，实际工作后台执行，客户端经 `list_repos` 轮询至 `ready`/`error`（error 行带根因摘要）。见 ADR-0016。 |
| MatchedBy（锚点溯源） | Domain Radar 锚点的匹配来源标注：`identifier`（标识符模糊命中）、`doc-chunk`（文档证据桥接）——每个入选锚点必有其一，agent 可据此对措辞敏感的锚点降权。 |
| Candidate Scan（自荐扫描） | 第 15 个 MCP 工具：对已索引仓库输出五桶"该动哪里"候选清单——orphanedPublic（零静态调用者，声明反射误报边界）、hubs（PageRank 受影响热点）、oversized（≥150 行方法）、deepChains（最深入口链）、oversizedFiles（索引符号覆盖跨度 ≥600 行的文件级债务热点，v0.21.0 新增）。每桶 top-N + 总量 + 确定性 nextAction 引导后续工具；纯查询同步契约。定位红线：scan 只报确定性事实（零调用者是事实，不是"可安全删除"的判断），语义判断属于 agent。 |
| Architecture & Incident Copilot（排障副驾驶） | Web 端改造新增的排障对话模式：以文字描述 + 粘贴堆栈/日志为入口，独立 6 步 ReAct 预算（普通问答保持 3 步），产出穿透链 + 爆炸半径 + 配置证据的锚定式回答。v1 纯静态边界：不接 APM/日志流。 |
| Zero-Hallucination Contract（零幻觉合约） | 回答中每条调用链断言必须逐字来自本次会话工具返回的 Call Edge；每个 file:line 引用必须过 raw-file 物理校验；静态不可达边界强制标 BREAK/SUSPECT，禁止叙述性补全。叙述性总结与逻辑串联不要求逐句锚定。验收 = golden eval incident bucket 幻觉率 0%，进发布 gate。 |
| Outbound Masking Invariant（出库掩码不变式） | 任何字符串在离开本机或进入模型上下文之前必须过 `maskSensitiveText`（14-pattern 唯一权威尺）；覆盖 SSE/HTTP 响应、持久化文本列、MCP stdio 事件与 **LLM 请求侧**（ReAct 工具结果入 messages 前、copilot 工具摘要含 scan 压缩路径）。单一尺、无分级豁免——错误面与成功面对称适用（v0.29/V27-21：废除 3-pattern 弱尺、关死 scan raw 旁路、补齐 native tool loop 裸面）。 |
| Physical Anchor（物理锚点） | `repoId + commit + file:line-range + symbolId` 四元组，raw-file 校验通过才可展示；工作区有未提交修改时记为 `commit+dirty`。钉 commit 换取时空可回放性，防止文件改动后行号切片错位成幽灵锚点。用户文案说「精确定位」（v0.30 G5）。 |
| Stack Trace Parsing（堆栈解析） | 确定性正则解析器：从粘贴的堆栈/日志提取 `Class.method(File.java:123)`，反查符号表后串联 diagnose 穿透与波及面分析；零 LLM 参与。 |
| Intent→Artifact（意图工件模型） | ADR-0012 定义的交互模型：用户给一个意图，智能体单次产出高密度工件卡（定位节点 + 拓扑图谱 + 方案清单 + 风险 Checklist），不逐步反问；历史是工件流，按 (repoId, commit) 隔离；对工件卡的追问 = 新意图输入。用户文案说「方案卡 / 方案流」（v0.30 G5）。 |
| 问现状 / 要方案（心智分界） | v0.26 产品语言 canonical 对子：架构问答=问现状（结论皆代码事实），规范演进=要方案（落地建议+风险清单）；共享底线「引擎只读，改动由你执行」，两入口与产出物上常驻声明。「读侧/写侧」仅为内部分析语言，禁入用户可见文案。 |
| Plan Digest（方案摘要卡） | 问答答案流内对 done.payload.planCards 的重塑呈现：由「拆除计划+勾选框」更名而来，头部常驻「引擎只读，改动由你执行」，CTA 跳规范演进展开完整工件流；是两视图的桥，非问答自产方案的反例。 |
| Gate Run（门禁运行） | 服务器端一次门禁策略判定（analyzeDiff + evaluateDiffPolicy）的落库快照，按 (repoId, commit) 成流、策略选项随快照存储（回放不追改）；语义=工作台执行史而非 CI 遥测（ADR-0017）。影响树=单次运行内 路由→受影响符号 的两层展开，是运行明细的呈现形态，非独立图谱能力。 |
| Artifact Stream（工件流） | 会话历史的呈现形态：时间序高密度工件卡列表（ADR-0012），每张卡自带物理锚点与溯源元信息，非聊天气泡。用户文案说「方案流」（v0.30 G5）。 |
| Pattern Ingestion（代码惯例扫描） | 演进建议生成前对目标代码库既有惯例的确定性抽取（ADR-0014：惯例清单带物理锚点 + 覆盖率；近邻优先、全局多数兜底、披露强制；骨架由 LLM 消费惯例清单生成并标注 llm-generated）；契约按 ADR-0005 零 LLM（扫描轴 v1 清单待 Issue 24）。曾用名「惯例嗅探/模式嗅探」，v0.30 G5 起用户文案与词条名统一为「代码惯例扫描」；ADR 正文历史记录不改写。 |
| Engine-rendered Diagram（引擎渲染图） | 图谱几何一律由确定性引擎从 Call Edge 边表渲染（ADR-0013 白名单：traceToMermaid、配置拓扑、Tour 路线）；LLM 仅产出结构化图层指令（图型、focus、折叠层级、节点注释），永不直接产出连线。迁移期缺口与 eval 波及见 ADR-0013。 |
| Evolution Workbench（规范演进） | 矩阵三视图中唯一新建视图（ADR-0015）：自由文本意图入口，LLM 单次需求理解 + 引擎意图锚点落地目标，解析回显披露不反问；产出四段方案卡（惯例清单 / 方案清单 / 死代码清单 / 风险 Checklist）。曾用名「演进推演台」，v0.30 起与 UI tab 名「规范演进」对齐。 |
| Workbench Cards（工件卡持久流） | workbench_cards 表按 (repoId, commit) 流落地演进/排查终态卡（seq 单调、UNIQUE 幂等、删仓级联清理）；SSE 终态载荷披露服务端 cardId/seq，`GET /api/repos/:id/workbench-cards` 全量回放，前端切桶 hydrate 按 id 去重合并。 |
| Dual-Surface（双面体） | 产品形态解耦（0012–0015 grilling 收官）：无头感知底座（MCP Server，纯引擎工具、永不内置 LLM 编排，意图解析在宿主侧）与可视化决策面（Workbench）；两端消费同一份引擎输出（同锚点同结构），禁止任何一端另起叙述管线。MCP 感知面冻结为**现有 17 工具**（v0.31 校准：数量只减不增，精度增强不受限；演进类工具已随 Issue 25 补齐——旧词条写"冻结为现有 8 工具"是补齐前的历史状态）。**v1.2 再平衡（ADR-0020）**：Web 端由「只减不增的演示厅」改回「维护者日常 dogfooding 驾驶舱」（五面：chat/代码拓扑/变更审计/Diff 影响面/体检），新增的是读面、引擎零改动；双轨制纪律——MCP 面新增须精度论证，Web 面新增须 dogfooding 论证。 |
| 用户文案规范（User-Facing Copy） | v0.30 确立的界面语言承诺：用户可见文案以中文为准，工程通用语（HTTP 动词、语言名、API/Git/URL/Token/LLM/MCP、品牌）保留；机器枚举值（payload/SSE/MCP 契约）不改值、经展示层映射出人话徽章；服务端会渲染进 UI 的中文 label 与前端阶段标签双侧同步。退役旧词入共享黑名单（contracts 权威表），web/cp 双哨同表执法、改文案与改哨同 commit。四张对照表为战役工件（`.scratch/v030-degeekify/spec.md`）。 |
| 交付指标 M1–M5（Delivery Metrics） | 本仓 v0.31 spec §3 自定的交付度量：M1 真实仓库假阳性率、M2 桶污染率、M3 合成回归护栏、M4 发布可用性、M5 工程资产。**只在本仓内部使用**（验收判据 = M1<5% + M4=1 + M5≥3）。 |
| 评估维 E-M1–E-M12（Evaluation Dimensions） | 外部评分标准（`项目开发判断标准-三维度评分体系`，MCP 表 12 维，P0=3/P1=2/P2=1 权重，满分 81）的维度编号：E-M12 可观测与审计、E-M7 幂等与副作用边界、E-M4 上下文治理、E-M5 错误可读性、E-M2 工具契约定义、E-M10 可测试与可模拟 等。**与交付指标编号撞号但含义不同**（评估 E-M1 = 协议合规；交付 M1 = 真实仓库假阳性率）——文档中一律带 `E-` 前缀，禁止省略。 |

## Error Code Contract（v0.27-B R3）

HTTP 错误响应统一 `{error: string, code?: string}`（`code` 为稳定机器码，自 v0.27.0 起在五高频面强制）。前端唯一消费口 `apps/repoqa-web/src/client/errorCodes.ts`（`ERROR_COPY` 表 + `describeError`：有码→中文指引+原始错误保留，无码→原样透出）。新码先入本表再实现；文案禁入 copy-guard 七词黑名单。
**单一源（票 10，2026-09-19）**：码表落 `packages/contracts/src/error-codes.ts`（`ERROR_CODES` / `ErrorCode`）。执法三件：前端 copy 受 `Record<ErrorCode, string>` 编译执法；服务端 `code:` 字面量受 `error-code-guard.test.ts` 扫描哨执法；本表与代码双向对账受测试执法。**新码三处同动**：contracts `ERROR_CODES` → 前端 `ERROR_COPY` → 本表。

| 域 | code | 触发 |
|---|---|---|
| 通用 | `invalid_json` / `not_found` / `request_error` / `internal_error` | 坏 JSON 体 / 未知 /api 路径 / body-parser 4xx 保真 / 终端中间件兜底（堆栈只进日志） |
| 传输 | `network_timeout` | 前端 fetch 首字节预算超时（client/timeout.ts；非 HTTP 响应，客户端合成） |
| 仓库 | `repo_not_found` / `repo_path_required` / `repo_path_invalid` / `import_failed` / `repo_indexing_conflict` / `repo_removed_mid_index` | requireRepo 404 / 缺路径 / 路径不可读 / 导入炸 / indexing 中删改撞 / 索引中仓库被删 |
| clone | `clone_url_required` / `clone_url_invalid` / `clone_branch_invalid` / `clone_git_failed` | 地址缺 / 白名单拒 / 分支名非法 / git clone 炸 |
| 示例·片段（v1.4） | `sample_import_failed` / `snippet_required` / `snippet_too_large` / `snippet_parse_failed` | 示例项目物化/导入炸 / 片段为空 / 片段超 100KB / 片段解析失败 |
| 文件 | `file_path_required` / `path_escape` / `not_indexed` / `file_not_found` | file/raw 四面 |
| delta/gate | `git_refs_required` / `git_ref_invalid` / `git_command_failed` / `policy_option_invalid` | ref 缺 / `-` 注入守卫 / 票 14 执行失败（`{error, detail, code}`）/ maxAffectedRoutes 非法 |
| chat | `unsupported_media_type` / `chat_session_not_found` / `chat_session_busy` / `chat_repo_required` / `chat_title_required` / `chat_message_required` / `invalid_model` / `chat_run_failed` / `chat_llm_timeout` | 415 / 404 会话 / 删除时会话正在回答（409，不删行）/ 建会话缺 repo / 标题空 / 问题空 / 切模型失败 / 回答中途炸 / 单次模型调用超 180s（reason 经 maskSensitiveText 出库，SSE `error` 帧同形） |

## Open Decisions
- Post-v1: remote sync backend, advanced approval/guardrail automation, and
  the external Harness adapter ecosystem.
- **2026-10-19 状态**：以上三项均为**非目标/未排期**。其中 harness 生态对应仓内的
  `packages/bridge-adapters` 模拟桩与 `/api/tasks|harnesses|workspaces`（零 Web 消费方），
  已按 ADR-0021 **冻结并标注为非产品面**——不得据此做宣传或新编排；要复活须先过
  定位规则（ADR-0021 的两条通道）。
