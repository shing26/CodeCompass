# C2 CodeCompass 聊天失败恢复路径

## 背景
ChatView.tsx 在发请求之前就 setInput('')（base 实测：setInput 在请求发送前执行），失败时用户输入已经丢了，唯一恢复方式是重打一遍；错误渲染成 composer 上方一条独立红条，与失败那轮无关联、不自动消失；全组件无重试入口；busy 时 textarea 被 disabled，与代码里「textarea 保持可用」的注释相反。

## Allowed paths（D:/CodeCompass）
- apps/repoqa-web/src/components/ChatView.tsx
- apps/repoqa-web/src/components/ChatView.test.tsx
- plans/design-c2-chat-failure-recovery.md（新增，本契约冻结版）

## Acceptance criteria
AC1 发送失败（非用户主动停止）时输入内容不丢：失败后 composer 保留原输入，或失败条目带原文并支持一键回填；回填不得覆盖用户已经重新输入的新内容。
AC2 失败与该轮消息关联：失败的那条 assistant 条目显示失败状态 + 重试入口，不再只有脱离语境的顶部红条；错误仍对读屏可感知。
AC3 重试用同一条目替换（不重复插入 user 气泡）；重试成功后失败标记清除。
AC4 busy 时 textarea 保持可编辑（与现有注释意图一致），发送按钮在 busy 时禁用即可。
AC5 用户主动停止（abort）仍显示「已停止」语义，不得被渲染成失败错误。
AC6 npm run test / typecheck / build 全绿；新增测试覆盖失败与主动停止两条路径。

## Verification commands
- cd apps/repoqa-web && npm run test
- cd apps/repoqa-web && npm run typecheck
- cd apps/repoqa-web && npm run build

## Forbidden
- 改后端/接口、改 useChat 的发送签名、加依赖、换组件库、动 Allowed paths 以外文件；顺手重构无关代码。
