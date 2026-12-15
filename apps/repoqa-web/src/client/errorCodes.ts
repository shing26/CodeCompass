/**
 * v0.27-B R3 — 错误码契约（前端面，销 V27-12）。
 *
 * 后端五高频面（chat / gate run / import·reindex / file-raw / delta）与 R1
 * 中间件、R2 传输层共用一张稳定 code 表。权威单一源 =
 * `packages/contracts/src/error-codes.ts`（票 10，外部评审 C4）；CONTEXT.md
 * 「Error Code Contract」节与它双向对账（受测试执法）。
 * 本模块负责：①`ApiError`——承载后端 `{error, code}`；②`describeError`——
 * 把 code 映射成人能照做的中文指引。规则：有码给「指引（原始错误：…）」，
 * 无码原样透出（保持既有行为，零新文案风险）。
 * 文案守门：所有 hint 必过 copy-guard 七词黑名单（errorCodes.test.ts 内置自查，
 * 词表按哨同款拆分构造防自燃）。
 * 新码流程（三步均被强制）：入 contracts `ERROR_CODES` → 本表补 copy
 * （`Record<ErrorCode, string>` 漏键即编译错）→ CONTEXT.md 表补行（对账测试）。
 */
import type { ErrorCode } from '../../../../packages/contracts/src/index';

export class ApiError extends Error {
  readonly code: string | undefined;
  readonly status: number | undefined;
  constructor(message: string, code?: string, status?: number) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** code → 人类化指引（不含原始错误，由 describeError 追加）。键集被
 * `Record<ErrorCode, string>` 钉死：契约里的每个码都必须有文案，漏键编译红。 */
export const ERROR_COPY: Record<ErrorCode, string> = {
  // —— 通用（R1 中间件 / 404 兜底 / 坏 JSON）
  not_found: '这个接口不存在（前后端版本可能不一致），刷新页面重试',
  invalid_json: '请求数据没有通过校验，请重试',
  request_error: '请求被服务端拒绝（参数不合法或体积超限）',
  internal_error: '服务内部错误，稍后重试；持续出现请查看服务日志',
  network_timeout: '本地服务没有响应——可能未启动或已挂起，确认 CodeCompass 运行中后重试',
  // —— 仓库目录 / 生命周期
  repo_not_found: '找不到这个仓库（可能已被删除），请重新选择仓库',
  repo_path_required: '先填写本地路径',
  repo_path_invalid: '这个路径不存在或不可读',
  import_failed: '导入失败：路径不可索引或索引引擎报错',
  repo_indexing_conflict: '该仓库正在索引中，等它完成后再操作',
  repo_removed_mid_index: '这个仓库在索引过程中被移除了',
  clone_url_required: '先填写 Git 仓库地址',
  clone_url_invalid: '这个 Git 地址不被允许（协议或主机不合法）',
  clone_branch_invalid: '分支名不合法',
  clone_git_failed: '克隆失败：检查网络与远端地址后重试',
  // —— v1.4 票 01/02：示例项目与片段分析
  sample_import_failed: '示例项目载入失败：检查数据目录是否可写后重试',
  snippet_required: '先在左侧粘贴一段代码，再点「解析片段」',
  snippet_too_large: '片段太大了（超过 100KB），请截取要分析的那一段',
  snippet_parse_failed: '这段代码解析失败：确认是 TS/JS 源码后重试',
  // —— 文件预览面
  file_path_required: '缺少文件路径参数',
  path_escape: '这个文件在仓库范围之外，不提供预览',
  not_indexed: '这个文件没有被索引',
  file_not_found: '文件不存在（可能已被移动或删除）',
  // —— delta / gate 面（票 14 契约家族）
  git_refs_required: '填写 base 与 head 两个 Git 引用后再运行',
  git_ref_invalid: 'Git 引用不能以「-」开头（会被 git 当作命令选项）',
  git_command_failed: 'Git 分析失败，展开「原始 git 输出」查看原因',
  policy_option_invalid: '门禁策略参数不合法（需为非负整数）',
  // —— chat 面
  unsupported_media_type: '请求格式没有被接受，刷新页面后重试',
  chat_session_not_found: '这个会话已经不在了（可能刚被清理），点「新会话」重新开始即可',
  // B9-E — 删除撞上在途回答：服务端拒绝且不删任何行。
  chat_session_busy: '这个会话正在回答中，稍后再删除',
  chat_repo_required: '先选择一个仓库，再开始对话',
  chat_title_required: '会话标题不能为空',
  chat_message_required: '先输入问题再发送',
  invalid_model: '模型切换失败：该名称不存在',
  // v1.2.x（Round4 R4-9）— 修前文案指引「点重新生成」，但界面上并不存在该按钮
  // （恢复动作只有重新提问 + 模型切换）——指向顶栏模型胶囊与模型设置。
  chat_run_failed:
    '回答中途出错（引擎或模型侧），可重新提问；若怀疑模型配置（如额度、网络），用顶栏模型胶囊热切换或到「模型设置」检查后重试',
  // v1.8（ADR-0024）— 180s 硬超时：让用户能区分「慢」与「死」，并给出下一步。
  chat_llm_timeout:
    '模型这次响应超过 180 秒未完成，本轮已中止——可重新提问；若经常发生，用顶栏模型胶囊切换档位或检查模型服务后重试'
};

/**
 * v1.2.x（Round4 R4-4）— 客户端方法抛错的英文前缀 → 人话。
 * client 各方法统一以 `${name} failed: ${status}` 形式 throw，用户不该看到
 * 英文方法名。映射不全时原样透传（安全降级）。
 */
const CLIENT_ERROR_PREFIX: ReadonlyArray<readonly [RegExp, string]> = [
  [/^importRepo failed/, '导入失败'],
  [/^previewRepo failed/, '预检失败（路径不可读或不是仓库目录？）'],
  [/^reindexRepo failed/, '重新索引失败'],
  [/^searchChunks failed/, '检索失败'],
  [/^getScan failed/, '体检扫描失败'],
  [/^getDashboard failed/, '仪表盘加载失败'],
  [/^getTours failed/, '导览加载失败'],
  [/^listSymbols failed/, '符号加载失败'],
  [/^switchModel failed/, '模型切换失败'],
  [/^modelInfo failed/, '模型信息读取失败'],
  [/^deleteRepo failed/, '删除索引失败'],
  [/^cloneRepo failed/, '克隆失败'],
  [/^findRepoByLocalPath failed/, '查找仓库失败'],
  [/^getFileRaw failed/, '源码读取失败']
];

/**
 * v1.2.x（Round5 跟进）— **传输层**失败：请求连响应都没拿到，`fetch` 自身 reject。
 *
 * 这一类此前完全漏网：`CLIENT_ERROR_PREFIX` 映射的是 `${name} failed: ${status}`
 * （服务端给了状态码）的形态，而连接被拒时根本没有状态码，浏览器抛的是各家的
 * 原文（Chrome `Failed to fetch` / Firefox `NetworkError…` / Safari `Load failed`），
 * 原样透传到界面上——用户看到「目录选择失败：Failed to fetch」，既不知道是哪个
 * 服务，也不知道该做什么。
 *
 * 与 `network_timeout` 分开是有意的：超时=服务在跑但挂起（去重启它），连接被拒
 * =服务没在跑（去启动它）。补救动作不同，文案就得分开。
 */
const TRANSPORT_ERROR: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /^(Failed to fetch|NetworkError when attempting to fetch resource\.|Load failed|Network request failed|The Internet connection appears to be offline\.?)$/i,
    '连不上本地服务（CodeCompass 多半没在运行）——在仓库根目录执行 npm start；地址不对时检查启动端口'
  ]
];

/** 把任意 error（Error/字符串/后端 ApiError/超时）翻成用户可执行的文案。 */
export function describeError(err: unknown): string {
  const e = err as { code?: unknown; message?: unknown } | null | undefined;
  const code = typeof e?.code === 'string' ? e.code : undefined;
  const message =
    err instanceof Error ? err.message : typeof e?.message === 'string' ? e.message : String(err);
  // 服务端可能返回任意 string（守卫测试保证它 ∈ 契约）；查 copy 前收窄。
  const hint = code ? ERROR_COPY[code as ErrorCode] : undefined;
  if (hint) return `${hint}（原始错误：${message}）`;
  // 传输层先判：它没有 `${name} failed:` 前缀，走下面的循环只会原样透传。
  for (const [pattern, human] of TRANSPORT_ERROR) {
    if (pattern.test(message.trim())) {
      return `${human}（原始错误：${message.trim()}）`;
    }
  }
  for (const [pattern, human] of CLIENT_ERROR_PREFIX) {
    if (pattern.test(message)) {
      // 剥掉英文前缀后接中文；细节（如 404/path）保留在后半段。
      const rest = message.replace(pattern, '').replace(/^:\s*/, '');
      return rest ? `${human}：${rest}` : human;
    }
  }
  return message;
}
