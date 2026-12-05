# B2 CodeCompass 暗色 on-accent / scrim 语义层

## 背景
cyber 主题把 accent 换成亮青 #22d3ee，19 处 text-white 压 accent/success/danger 后对比度只剩 1.81/1.92/2.77:1；同时 7 处遮罩用 bg-ink/40，cyber 的 ink 是浅色 #e2e8f0，遮罩变成 rgba(226,232,240,.4) 灰雾，比弹窗表面还亮，层级反转。根因是缺 on-accent 与 scrim 两个语义角色。

## Allowed paths（D:/CodeCompass）
- apps/repoqa-web/src/index.css（每主题新增 --color-on-accent / --color-on-success / --color-on-danger / --color-scrim）
- apps/repoqa-web/tailwind.config.js（暴露 on-accent / on-success / on-danger / scrim）
- apps/repoqa-web/src/**（仅限：把 text-white 压 accent/success/danger 的地方改为对应 on-* 类；把 bg-ink/xx 遮罩改为 scrim 类）
- apps/repoqa-web/src/**/*.test.tsx（新增守卫测试）
- plans/design-b2-on-accent-scrim.md（新增，本契约冻结版）

线级边界：src 下只允许上述两类替换行 + token 定义 + 测试；其它任何改动行记越界，PR 须逐文件说明。

## Acceptance criteria
AC1 clean 与 cyber 两主题下，主 CTA（chat-send、import-submit、open-import）对比度 ≥ 4.5:1（大字 ≥ 3:1），实测数值随 PR 贴出。
AC2 cyber 下遮罩不再是浅灰雾：scrim 随主题变化，弹窗表面亮度高于遮罩合成色（不再反转）；clean 下遮罩观感不加重。
AC3 19 处 text-white 与 7 处 bg-ink/xx 全部替换；grep 不再命中（白名单须逐条说明）。
AC4 disabled 态对比度不劣于 3:1。
AC5 新增守卫测试（禁止 text-white 直接压 accent/success/danger 背景），或说明为何不适合加。
AC6 test / typecheck / build 全绿；不改交互、不改令牌值以外的配色体系。

## Verification commands
- cd apps/repoqa-web && npm run test
- cd apps/repoqa-web && npm run typecheck
- cd apps/repoqa-web && npm run build
- 对比度实测：data-theme=clean|cyber 下取主 CTA 与遮罩的 computed color/backgroundColor，计算并贴数值

## 契约偏差（2026-12-05，owner 批准）

- AC4 原写「disabled 态对比度不劣于 3:1」。
- 实测：仓库既有全局 `disabled:opacity-50` 使禁用态合成对比度为 clean 2.15、cyber accent 3.39、danger 2.51。
- 判定：WCAG AA 1.4.3 对不可用控件不设对比度要求；disabled 呈现为仓库全局约定，不在本项范围。
- 边界：本项按 token pairing 记（全部 ≥3:1），不改 disabled 呈现；将来若统一调整 disabled，另行立项。
