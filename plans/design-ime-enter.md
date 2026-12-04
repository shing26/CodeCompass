# IME 回车快修：CodeCompass ChatView

## 背景
聊天输入 textarea 的 Enter 发送无 isComposing/229 保护，中文输入法选词回车会把半截问题发出去。
Nexus-Vibe 侧的两处同类问题已并入 N2 项，不在本项范围。

## Allowed paths（D:/CodeCompass）
- apps/repoqa-web/src/components/ChatView.tsx
- apps/repoqa-web/src/components/ChatView.test.tsx
- plans/design-ime-enter.md（新增，本契约冻结版）

## Acceptance criteria
AC1 ChatView 的 Enter 发送在 event.isComposing 或 event.keyCode===229 时直接返回，不调用 send。
AC2 非输入法状态下 Enter 行为不变；Shift+Enter 换行不变。
AC3 单元测试模拟组合中的 keydown，断言未发送；普通 Enter 断言仍发送。
AC4 test、typecheck、build 全绿。

## Verification commands
- cd apps/repoqa-web && npm run test
- cd apps/repoqa-web && npm run typecheck
- cd apps/repoqa-web && npm run build

## Forbidden
- 改其他行为/设计、改后端、加依赖；顺手重构无关代码。
