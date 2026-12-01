# CodeCompass 产品介绍包

> 用途：项目介绍环节的统一定稿——一句话定位、60 秒口播、3 分钟演示、真实证据、工程事实与边界、追问速答。
> 适用对象：技术评审、工程团队、考虑接入 MCP 工具的 agent 开发者。不是销售话术，不承诺未决策功能。
> 事实口径：本文只从 CodeCompass 仓库自身文档、`gh` 实查的公开 CI / Release / npm 状态取证；不借用其他项目的数字或定位。

## 0. 先定口径：数字从哪里来

- **仓库里没有 `docs/STATUS.md` / `docs/EVIDENCE.md`。** 当前口径以 `HANDOFF.md` §1（v1.10.0 收口段）、`README.md`「工程质量与测试门禁」、`CHANGELOG.md [1.10.0]` 和 `gh` 实查的公开 CI / Release 记录为准；历史读数看 `docs/benchmark.md`、`docs/article-v1-precision-boundary.md`、`docs/reports/scan-precision-baseline-2026-09-16.md`，并明确标注为历史。
- **测试数有两个合法读数，不是矛盾**：`README.md` 的 1401 tests / 116 files 是收集总数；`HANDOFF.md` 的 931 / 444 / 26 是 v1.10.0 三包各自门禁数（相加正好 1401）。本机负载异常时个别超时类用例可能瞬时失败，README 已注明；权威基线以 CI 与 v1.10.0 收口门禁为准。
- **暂无统一数字口径的地方直接说没有**：真实仓库假阳性率（M1）、真实用户量/采用率、当前端到端延迟都没有一个可对外引作“当前值”的统一数字；不得把历史 top-10 快照连成趋势，也不得把合成 eval 冒充真实仓库精度。
- **公开仓库实查（2026-11-30）**：`gh issue list` / `gh search issues` / `gh pr list` 均返回空（0 issue、0 PR）。所以本文不写“近期已合并 PR 链路”，改写可复现的 CI / Release / npm 发布链路（见 §5）。

## 1. 用户问题先行：它到底解决谁的什么问题

给 coding agent 读大仓的人，最贵的往往不是 token，而是**不敢信**：同一个函数名在多个文件里出现，模型会凭名字相似“脑补”调用链；grep 只能匹配文本，不能告诉你跨语言、跨栈到底怎么连；断掉的地方常被静默补成一条看起来很像真的链路。

CodeCompass 处理的不是“让 AI 更懂架构”，而是一类更窄、可验证的工作：**“谁调用了这个符号”“改这里会波及哪些对外路由”“这条链路的证据在哪个 file:line”**。它把这类大规模确定性查找从 LLM 手里拿走，交给本地语法树引擎；架构判断、设计评审、补丁生成仍由人和宿主 agent 完成。

**和“又一个 Agent 框架 / 平台”的不同**：它不编排 Agent、不生成补丁、不接 APM/日志流、不内置 LLM 编排；对外只有 17 个 `codecompass_*` MCP 工具和 CLI（`ADR-0021` 冻结的产品面）。Web 工作台是维护者自己的 dogfooding 驾驶舱与演示面，不是并列的第二产品。立场一句话：**精确检索工具，不是理解工具**（`README.md`「为什么需要 CodeCompass」）。

## 2. 一句话定位

**CodeCompass 是一个本地优先、对源码只读的代码事实层：用确定性语法树把调用链、影响面和代码锚点算准，再通过 MCP / CLI 交给 coding agent。**

防御性说明：不说“生产级 SaaS”“通用智能平台”“比某个 IDE 更懂代码”；不承诺运行时排障、自动修复或真实用户规模。17 个工具里有 1 个已弃用（`codecompass_module_evolution`，由 `plan_evolution` 接替），对外按冻结口径说“17 个工具，含 1 个兼容用的已弃用工具”。

## 3. 60 秒口播（四段，照着念）

1. **问题**：agent 读大仓时有两个死结——上下文塞不下，更糟的是它会按函数名脑补调用关系；一条假的调用边比没有边更贵，因为agent会顺着它走很远。
2. **做法**：CodeCompass 在索引期用 TypeScript / Java / Go / Python 的语法树把真实调用关系定死，静态解析不到的位置显式标断点，绝不补全；每次结论都带可点击的 `file:line`，通过 17 个 MCP 工具和 CLI 交给 agent，引擎零 LLM、对源码只读。
3. **证据**：v1.10.0 当前口径是控制面 931 / web 444 / bridge 26、e2e 门禁 74/0、MCP 协议 conformance 7/7（`HANDOFF.md`、`CHANGELOG.md`）；最硬的一条是真实 CI / Release 链路：2026-11-02 的 CI run `41384600513` 五个 job 全绿，Release run `41346984672` success，npm `@codecompass/cli@1.10.0` 为 latest（可用 `gh run view` / `npm view` 复核）。
4. **边界**：这是单机可复现的工程参考实现，不是生产 SaaS、没有真实外部用户证据；只回答静态代码怎么连，不回答线上为什么慢；TS 别名、动态绑定、跨语言反向依赖都明确不在射程内。精度数字要按口径讲：合成 eval 与真实仓库 top-10 不是同一把尺，当前 M1 **暂无统一数字口径**。

收尾一句：**“我们不比谁更会猜，只比每条边能不能被点开、被复跑。”**

## 4. 3 分钟演示脚本

> 前提：Node >= 24、依赖已安装、已 `npm run build`；下列路径与符号名用你现场仓库的真实值替换，不要念占位符。本包撰写时未在本 worktree 执行演示命令（无 `node_modules`，纯文档任务）。

### 0:00–0:20 开场
打开 README 的定位段与 MCP 工具表。**先说问题，不要先亮测试数字**：本场只演示“调用链能不能被核实”和“哪里必须停”。

### 0:20–1:40 主场景：给一个陌生仓库，追出一条能交出去的调用链（有进有出）

- **进**：`npm start -- /path/to/your/repo`（或 `npm run dev` 后在空状态点「载入示例项目（一键）」）。示例项目是仓库内置的 11 文件 TS 小仓，v1.4.0 记录 ready=11 文件 / 32 符号、3 个 Top API、1 条导览（`HANDOFF.md` v1.4.0 段）。
  - **看什么**：索引完成后自动弹出的首条调用链；每一步都有 `file:line` 锚点。
  - **说什么**：“这些边来自语法树，不是模型猜的；锚点能点开原始代码。”
- **追**：在界面点开链路步骤条，或终端执行 `node bin/codecompass.js trace <你在界面看到的入口符号> /path/to/your/repo`。
  - **看什么**：上游谁调它、下游它调谁；遇到解析不到的地方看断链标记（`EXTERNAL` / `DYNAMIC` / `UNRESOLVED`）。
  - **说什么**：“断在这里就是断在这里，引擎不会替你接下一段。”
  - **失败 / 办不了**：符号名不存在或仓库未 ready 时，不要念“没有调用者”——先看 `list_repos` 状态 / 错误根因，如实说“本次没查到”。
- **出**：`node bin/codecompass.js export <符号名> /path/to/your/repo --output report.html`。
  - **看什么**：单文件自包含 HTML，断网也能打开；发布门会用真 Chromium 检查它能不能渲染（ADR-0023）。
  - **说什么**：“交付的是可随 PR 归档的工件，不是截图。浏览器门只验‘能不能用’，不验结论对不对。”
  - **转人**：要不要据此改代码、架构判断对不对，由人/宿主 agent 决定；引擎只读、补丁恒空（ADR-0006）。

### 1:40–2:40 对照场景：把同一套引擎用在它回答不了的问题上（划边界）

用 e2e fixture 的 Java Spring + TS axios 组合（`scripts/e2e/README.md` 断言 6/7；fixture 由门禁脚本在临时目录生成）。

- **正向能办**：看 TS 的 `axios`/`fetch` 调用点连进 Java 路由，再连到 Service / Repository。
  - **说什么**：“前端到后端这一跳是确定性匹配出来的，候选不唯一时停下并标记。”
- **反向办不了**：再用 `codecompass_reverse_deps` 查这条后端路由的调用者。
  - **看什么**：反向索引只覆盖同语言 caller，`scripts/e2e/README.md` 已知边界明确写了“桥接为正向，反向索引不含跨语言 caller”。
  - **说什么**：“这里空不一定是没人调，是跨语言反向不在当前能力内。别把工具边界讲成业务结论。”
  - **转人 / 失败**：要回答跨语言反向依赖，只能人工读代码或改引擎；这属于需要精度论证的新工作，不是现场能开关的开关。
- **再划一刀**：若现场问“线上为什么慢 / 这段日志是哪次调用造成的”，直接说办不了——不接 APM / 日志流（ADR-0011）。

### 2:40–3:00 证据与边界收尾
- 只报当前口径数字（§0、§6），然后主动说一条历史红点：真实仓库 M1 的 40% 是 v1.0 快照，后续 top-10 换人后 `HANDOFF.md` 记为三仓 100%，两者不可连成趋势；按 `HANDOFF.md` §4 最近一次复核（2026-10-19），V30-12 branch protection 检查名失配仍需维护者在 GitHub Settings 修。
- 收尾：“这是可复跑的工程参考实现，不是生产上线。”

## 5. 最硬的一条真实证据：CI → Release → npm 发布链路（单独成节）

**一句话**：不是“本地自测全绿”，而是公开仓库上可查的连续链路——v1.10.0 的提交触发 CI 全矩阵，Release workflow 产出带浏览器回执的工件，npm 包发布并可校验版本。

| 项目 | 实测记录 | 复现方式 |
| --- | --- | --- |
| 时间 / 版本 | 2026-11-01～11-02，tag `v1.10.0`，工作树对应 HEAD `7d4ede4`（docs 回写提交） | `git log --oneline -5` |
| CI | run `41384600513`，HEAD `7d4ede4f8b37843e91e295e11973942654cc838e`：Docker image build、Ubuntu/Windows/macOS Node 24、E2E gate 共 5 个 job 全 `success` | `gh run view 41384600513 --json jobs` |
| Release | run `41346984672` success（CHANGELOG 记 3m10s，含 Artifact browser gate）；资产含 `architecture-artifact.html`（3,581,847 B）、`browser-check.json`（2,637 B）、`e2e-result.json`（12,686 B） | `gh release view v1.10.0 --json assets` |
| npm | `@codecompass/cli@1.10.0`，dist-tag `latest`；CHANGELOG/HANDOFF 记 2026-11-02T03:34:35Z 发布与临时前缀安装校验 `codecompass --version` = 1.10.0 | `npm view @codecompass/cli dist-tags --json` |
| 门禁读数 | 控制面 931/931、web 444/444、bridge 26/26、e2e 74/0、conformance 7/7（self，schema_tools=17），假服务端反向违规仍被抓 | `HANDOFF.md` §1、`CHANGELOG.md [1.10.0]`、`python scripts/e2e/mcp_conformance.py` |

**测试条件与边界（必须一起讲）**：
- CI 矩阵是构建 + 门禁 + 多平台验证；它证明“这个提交能稳定构建、过既定断言并发出包”，**不证明**某个陌生仓库上的架构结论正确，也不证明有真实用户。
- 工件浏览器门只检查可渲染 / 可交互 / 无运行时错误 / 无外部依赖，正文语义正确性不在射程内（ADR-0023）。
- 测试数为 2026-11-02 基线；`HANDOFF.md` 如实记录控制面首轮有 2 例负载敏感瞬时失败、单跑复绿；2026-10-25 历史上有一次 Release v0.22.0 失败与 CI 取消（`gh run list`），不是当前状态。
- 本文查 `gh` 时仓库 0 issue、0 PR，因此**没有可讲的“真实 PR 合并链路”**；这是事实，不要借别的项目的 PR 数字补位。

## 6. 工程事实 → 用户价值（每行给出处）

| 工程事实 | 用人话讲成的价值 | 出处 |
| --- | --- | --- |
| `@lezer` CST 建调用图，同一份代码同一张图；零 LLM | 不用担心模型按名字猜边；今天查和明天查是同一条链 | `README.md` §1/§3、`ADR-0005` |
| 无起点即无链路，断点标 `EXTERNAL`/`DYNAMIC`/`UNRESOLVED` | 查不到就说查不到，不会拿假链路骗你往下走 | `README.md` v1.3.0 段、`docs/article-v1-precision-boundary.md` §2.5 |
| 物理锚点 `repoId + commit + file:line`，raw file 校验后才展示 | 每条结论能点开原代码，还能钉住当时的 commit | `CONTEXT.md` 术语表、`ADR-0010` |
| 15 个只读工具 + 2 个写工具；删索引 fail-closed，安装默认不自动批准破坏性工具 | agent 能查，但不能悄悄把索引删掉；出错会明确报 | `docs/mcp-tool-contract.md` §1–3、`README.md` 安装器段 |
| 源码只读；配置只索引 key；出库统一 `maskSensitiveText`（14-pattern） | 凭据不会随索引、导出或模型上下文流出本机 | `ADR-0001/0003`、`README.md` §6、`CONTEXT.md` 不变式词条 |
| 17 工具声明 `outputSchema`，成功结果带 `structuredContent`，文本通道逐字节不变 | 宿主可以按 schema 机器读结果，老客户端不用改 | `docs/mcp-tool-contract.md` §6、`CHANGELOG.md [1.10.0]` |
| conformance 探针 ⑦ 不引用本仓工具名，配假服务端反向验收 | 这套协议检查能拿去验别的 MCP 服务，不是自卖自夸 | `docs/mcp-tool-contract.md` §5、`CHANGELOG.md [1.10.0]` |
| TS/Node 调用点按相对 import 唯一匹配后端路由；候选不唯一就停 | 前后端“这一跳”能连起来，但不靠猜 | `README.md` §3、`scripts/e2e/README.md` 断言 6 |
| 单文件 HTML 导出 + 真 Chromium 工件门 | 拿到的是可断网打开、可随 PR 归档的工件 | `ADR-0023`、`HANDOFF.md` v1.7.0 段 |
| 双平台 CI + Release + npm latest 可查 | 从源码到你能装到的命令行工具，这条链是公开可复核的 | `gh run view 41384600513/41346984672`、`npm view` |
| `ADR-0021` 定稿：MCP/CLI 是对外面，Web 是维护者驾驶舱 | 介绍时不会把内部演示面说成第二个产品 | `docs/adr/0021-mcp-cli-is-the-only-public-surface.md` |

## 7. 诚实边界（主动讲，不要等人问）

- **不是生产 SaaS，也没有真实外部用户证据**：单机 Node 应用 + 本地 SQLite 索引；公开仓库 0 issue / 0 PR，定位是给工程团队的可复跑参考资产。控制面默认只监听 `127.0.0.1` 且无鉴权，要 LAN 暴露需显式配置并接受告警（`README.md` 已知限制 6）。
- **静态边界**：`eval` / `apply` / `call`、反射、DI 容器运行时组装、消息总线都不在射程内，链路显式停下；Go 隐式接口保持 `dynamic`；TS/JS 只解析相对路径 import，`@/foo` 别名与包名互引不报错但不参与消解（README 已知限制 1–3、`ADR-0018/0022`）。
- **跨语言是正向桥接**：TS/前端 → 后端路由可见；反向依赖索引不含跨语言 caller（`scripts/e2e/README.md` 已知边界）。空结果不等于“没人调用”。
- **检索不是语义检索**：没有 embedding / 向量库，关键词与子串匹配为主；问法越接近代码标识符越好（`README.md` 已知限制 4、`ADR-0002`）。
- **不接运行时**：不做线上定位、不读 APM / 日志流（`ADR-0011`）。
- **Web 是内部面**：演示截图和产品体验报告 Round1–5 是历史记录，当前复跑口径未确认；不要把驾驶舱说成对外承诺的产品（ADR-0021）。历史 PR 描述里出现、当前没有可复跑证据的能力一律讲“有实现 / 有历史记录，当前复跑口径未确认”。
- **精度红点与口径缺口**：真实仓库 M1（top-10 假阳性率）在 v1.0 文章里是 self 40%，`HANDOFF.md` 的后续快照记为三仓 100%，因 top-10 换人**暂无统一当前口径**，不能连成趋势；top-10 是按位置取前 10，不是随机样本，也不能外推全仓率（精度基线报告 §6、HANDOFF M1 口径注）。索引基线 26.3s / 438MB、97 题合成 eval 九桶 100% Recall@5 都是历史快照（`docs/article` §4、`docs/benchmark.md`），不是当前统一性能指标。
- **协议层如实边界**：`module_evolution` / `plan_evolution` 双形状因 SDK 限制退化为全字段 optional 单 schema；schema 类型从 contracts 手工重声明，漂移靠运行时红暴露（`CHANGELOG.md [1.10.0]` 如实边界、`docs/mcp-tool-contract.md` §6）。
- **待办的“红点”**：V30-12 branch protection 必过检查名失配（`HANDOFF.md` §4 最近复核 2026-10-19，需维护者在 GitHub Settings 修）；v1.1 的 MCP 探针重跑曾因 provider 402 deferred，属历史未达项。
- **环境约束**：Node >= 24 硬约束（`better-sqlite3` ABI）；换 Node 主版本需 `npm rebuild better-sqlite3`；C 盘满会把测试失败伪装成 ENOSPC（`README.md` 快速上手 / 质量门禁、`HANDOFF.md` §2.3）。

## 8. 六个追问速答

1. **和 Sourcegraph / Cursor / 通用 Agent 框架有什么不同？** 不比功能宽度。它只做“大规模确定性查找 + 可点击证据”：17 个 MCP 工具、零 LLM、源码只读、断链显式标记；架构判断和补丁仍归人和宿主 agent。产品面由 ADR-0021 冻结，Web 不是第二产品。
2. **有真实用户吗？** 没有可对外讲的真实用户或生产接入证据。公开仓库当前 0 issue / 0 PR（`gh` 2026-11-30 实查）；定位是工程参考资产与技术评审材料。不要把 dogfooding 说成客户采用。
3. **能生产用吗？** 目前不能按“生产服务”口径承诺：本地单进程、控制面无鉴权、只读静态分析，真实仓库精度没有统一当前数字，也没有 SLA 或外部系统接通证据。可以按“本地开发辅助 / CI 影响面参考”去试用，边界见 §7。
4. **怎么跑？** 最快：`npm run install:all && npm run build`，然后 `npm start -- /path/to/your/repo`；只想先看效果：`npm run dev` 后点「载入示例项目（一键）」，或 `node bin/codecompass.js trace <符号名> <repo路径>`。前置 Node >= 24，命令均来自 `README.md`「快速上手」，本文未在本 worktree 实跑。
5. **精度到底多少？40% 那个数字现在还算吗？** 40% 是 v1.0 的 self top-10 历史快照（`docs/article-v1-precision-boundary.md`）；后续 top-10 构成变了，`HANDOFF.md` 记三仓 100% 并明确不可连成趋势。**暂无统一当前口径**。97 题合成 eval 的 100% Recall@5 只证明“已知场景不退化”，不是陌生仓库准确率。
6. **MCP 工具都能用吗？隐私怎么保证？** 17 个是冻结契约，其中 `codecompass_module_evolution` 已弃用（保留兼容），新增工具必须过精度论证。源码永不写回；配置只留 key，所有出库文本过统一掩码尺，远程 LLM 问答默认关闭、需显式同意（README §6、ADR-0003）。

## 9. 自己跑一遍（只列仓库里确实存在的命令）

> 本次未执行：本 worktree 没有 `node_modules`，且这是纯文档任务。下面按仓库脚本原文列出，前置条件写清楚，不假装跑过。

```bash
# 前置：Node >= 24；首次需要安装依赖（会写本地 node_modules）
npm run install:all
npm run build                      # 生成 services/control-plane/dist，CLI/e2e 依赖它

# 快速体验（README「快速上手」）
npm run dev                        # http://localhost:5173，点「载入示例项目（一键）」
node bin/codecompass.js trace <符号名> /path/to/your/repo
node bin/codecompass.js doctor --json
node bin/codecompass.js diagnose "POST /api/owners" /path/to/your/repo   # 该路由不存在时会报错/标 SUSPECT

# 门禁（需已 build；e2e 还需本机 Python 3 与 git；建议先设 TMPDIR 到非系统盘）
npm run typecheck
npm test
npm run test:web
npm run test:bridge
npm run e2e                                    # python scripts/e2e/closeout_gate.py
python scripts/e2e/mcp_conformance.py          # 通用 MCP 协议套件（含探针 ⑦）

# 真实仓库精度读数（历史口径；需要三仓克隆/网络与已入档判定文件，不是“一键当前准确率”）
npm run precision
npm run precision -- --score self lazygit petclinic
```

不写进来：任何需要远程 LLM key、写真实系统、发版或提交的命令。若要 eyeball 真实模型回答，仓库里有 `CLOSEOUT_GATE_LIVE_LLM=1` 开关（`HANDOFF.md` §2.3），但那需要外部凭据，不属于本介绍包的可复跑范围。

## 10. 路线图口径（介绍下一步时怎么讲）

**只讲已决策的方向，不承诺新功能。** ADR-0021 的摇摆终止规则是唯一裁决口径：新想法只走两条通道——增强 MCP/CLI 或引擎精度，且说清降低哪类误报/提升哪类精度；或改维护者驾驶舱，且说清维护者日常怎么用；两条都答不上来就不做。

介绍时可用的说法：
- “下一步仍是精度工程和证据诚实：把已登记的边界逐条量测、复跑，再把结果与文档口径同步。”
- `CONTEXT.md`「Open Decisions」里的 remote sync backend、高级审批/guardrail 自动化、外部 Harness adapter 生态均为**非目标/未排期**，不要说成下个版本。
- `HANDOFF.md` 的开放项按“已实现 / 历史记录 / 未达项”分类讲：TS `paths` 与包名互引（L2/L3）、Go 隐式接口方法集推断需先过 ADR-0018 口径、MCP 探针重跑待 provider 额度恢复、V30-10 命名族迁移等下一次破坏性契约变更一并做、V30-12 需人工作 Setting 修改。

不要说：“下个版本要加自主规划 / 多租户 SaaS / 生产排障”。那既没有决策依据，也和产品面冻结相冲突。

---

### 事实源索引
- `README.md`：定位、特性、已知限制、快速上手、MCP 工具表、质量门禁、路线图。
- `CONTEXT.md`：术语表、口径红线、Open Decisions。
- `HANDOFF.md` §1/§2/§4：v1.10.0 门禁与发布结果、环境约束、开放项与红点。
- `CHANGELOG.md` [1.10.0]/[1.9.0]/[1.8.0]/v1.4.0 相关段：批次实现、实测、如实边界、发布结果。
- `docs/adr/0001–0024`，重点 `0002/0003/0005/0006/0011/0018/0021/0022/0023`。
- `docs/mcp-tool-contract.md` §1–6、`docs/benchmark.md`、`docs/article-v1-precision-boundary.md`、`docs/reports/scan-precision-baseline-2026-09-16.md`、`scripts/e2e/README.md`、`docs/reports/code-review-2026-11-02-v110.md`。
- `gh run view 41384600513` / `gh run view 41346984672` / `gh release view v1.10.0` / `gh issue list` / `gh pr list`、`npm view @codecompass/cli dist-tags --json`（2026-11-30 只读查询）。
