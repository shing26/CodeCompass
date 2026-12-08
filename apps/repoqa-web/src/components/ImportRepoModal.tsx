import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Repo, RepoPreview } from '../types';
import { describeError } from '../client/errorCodes';

interface ImportRepoModalProps {
  /** Issue 19: standalone import dialog (was inline in TopBar). */
  open: boolean;
  onClose: () => void;
  /** v1.2 票 03（V29-1）：202 语义——resolve 出的是 `indexing` 行（非 ready），
   * 索引进度由 Modal 的 catalog 收口 effect 接管；超限拒绝也变成行上的异步
   * error（`suggestedSubdirs` 从行数据读，不再是同步返回值）。 */
  onImportLocal: (name: string, localPath: string) => Promise<Repo | void>;
  /** Round 2 B4: read-only preview of what a local import will index. */
  onPreviewLocal: (localPath: string) => Promise<RepoPreview>;
  /** Resolves with the newly created repo once the server-side clone landed
   * (202); indexing continues in the background until the catalog says ready. */
  onCloneRemote: (url: string, branch?: string) => Promise<Repo>;
  /** Full catalog so the modal can watch the cloned repo leave `indexing`. */
  repos: Repo[];
  /** v0.25.0 批次 1：原生目录选择器（Node 侧拉起系统对话框回传绝对路径）。
   * 未提供时（旧测试/降级）隐藏按钮。 */
  onPickFolder?: (
    signal?: AbortSignal
  ) => Promise<{ supported: boolean; canceled?: boolean; path?: string }>;
  /** v1.2 票 03 — 最近一次克隆瞬断重试（WS `repoqa.import.clone-retry`），
   * 克隆阶段显示「网络瞬断，重试中」。null/undefined = 无。 */
  cloneRetry?: { attempt: number; backoffMs: number } | null;
  /** v1.4 票 01 — 一键载入内置示例项目（免路径）。未提供时隐藏入口。 */
  onLoadSample?: () => Promise<unknown> | void;
}

type Tab = 'local' | 'remote';
type RemotePhase = 'idle' | 'cloning' | 'indexing';
type LocalPhase = 'idle' | 'indexing';

/**
 * v1.2.x（Round5 实测修）— 目录选择的前端等待预算：15s → 60s。
 *
 * 15s 是「防请求挂起」的预算，但人要看清窗口、定位到目标盘、再翻两层目录，
 * 15s 远远不够；超时降级的初衷是防挂起，不是防人慢。60s 与服务端 dialog.ts 的
 * 子进程预算同量级，两端一致才不会出现「前端已判超时、服务端还在等」的错位。
 */
const DIALOG_PICK_TIMEOUT_MS = 60_000;

/**
 * Issue 19: repository ingestion hub — local path import and GitHub remote
 * clone, side by side. The local tab takes a manual absolute path plus a
 * native folder picker (v0.25.0 批次 1: GET /api/dialog/folder raises the OS
 * dialog so the real absolute path lands in the form — browsers cannot read
 * one; hidden on non-Windows hosts, 60s 超时降级手输并**真正中止**请求); the
 * remote tab clones through POST /api/repos/clone with a cloning → indexing
 * two-phase loading and auto-closes when the repo is indexed.
 */
export function ImportRepoModal({
  open,
  onClose,
  onImportLocal,
  onPreviewLocal,
  onCloneRemote,
  repos,
  onPickFolder,
  cloneRetry,
  onLoadSample
}: ImportRepoModalProps) {
  const [tab, setTab] = useState<Tab>('local');
  const [sampleBusy, setSampleBusy] = useState(false);
  /** C3 — 示例载入失败必须可见且可重试；此前 catch 只复位 busy，界面毫无反馈。 */
  const [sampleError, setSampleError] = useState<string | null>(null);
  // 批次 1 验收：非 Windows 平台隐藏浏览按钮（服务端 supported:false 仍是
  // 最终防线——UA 判断只用于展示层平滑，不作为能力真值）。
  const isWindowsHost =
    typeof navigator !== 'undefined' && /Win/i.test(navigator.platform || navigator.userAgent || '');
  const [name, setName] = useState('');
  const [localPath, setLocalPath] = useState('');
  const [localBusy, setLocalBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  /** v1.2 票 03 — 本地上传的 202 后台索引阶段（ready/error 由 catalog 收口）。 */
  const [localPhase, setLocalPhase] = useState<LocalPhase>('idle');
  const [localImportingRepoId, setLocalImportingRepoId] = useState<string | null>(null);
  /** v0.5.1 (D1): importable subdirs offered after an over-limit reject. */
  const [suggestedSubdirs, setSuggestedSubdirs] = useState<string[]>([]);
  const [preview, setPreview] = useState<RepoPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [folderHint, setFolderHint] = useState<string | null>(null);
  const [url, setUrl] = useState('');
  const [branch, setBranch] = useState('');
  const [remotePhase, setRemotePhase] = useState<RemotePhase>('idle');
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [clonedRepoId, setClonedRepoId] = useState<string | null>(null);
  const previewTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previewSeq = useRef(0);

  // Bug-11: standard dialog behavior — Escape closes, and the listener lives
  // only while the dialog is mounted (never leaks to other components).
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        reset();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(
    () => () => {
      if (previewTimer.current) clearTimeout(previewTimer.current);
      previewSeq.current += 1;
    },
    []
  );

  const runPreview = (rawPath: string) => {
    if (previewTimer.current) clearTimeout(previewTimer.current);
    const path = rawPath.trim();
    const seq = ++previewSeq.current;
    if (!path) {
      setPreview(null);
      setPreviewLoading(false);
      setPreviewError(null);
      return;
    }
    setPreview(null);
    setPreviewError(null);
    setPreviewLoading(true);
    previewTimer.current = setTimeout(async () => {
      try {
        const result = await onPreviewLocal(path);
        if (seq !== previewSeq.current) return;
        setPreview(result);
      } catch (error) {
        if (seq !== previewSeq.current) return;
        // v1.2.x（R4-4）：英文方法名错误经 describeError 翻成人话。
        setPreviewError(describeError(error));
      } finally {
        if (seq === previewSeq.current) setPreviewLoading(false);
      }
    }, 350);
  };

  const reset = () => {
    if (previewTimer.current) clearTimeout(previewTimer.current);
    previewSeq.current += 1;
    setTab('local');
    setName('');
    setLocalPath('');
    setLocalBusy(false);
    setLocalError(null);
    setSampleError(null);
    setLocalPhase('idle');
    setLocalImportingRepoId(null);
    setSuggestedSubdirs([]);
    setPreview(null);
    setPreviewLoading(false);
    setPreviewError(null);
    setFolderHint(null);
    setUrl('');
    setBranch('');
    setRemotePhase('idle');
    setRemoteError(null);
    setClonedRepoId(null);
  };

  // Remote indexing phase: auto-close as soon as the cloned repo reaches
  // `ready` in the catalog; surface `error` instead of hanging forever.
  useEffect(() => {
    if (remotePhase !== 'indexing' || !clonedRepoId) return;
    const cloned = repos.find((r) => r.id === clonedRepoId);
    if (!cloned) return;
    if (cloned.status === 'ready') {
      reset();
      onClose();
    } else if (cloned.status === 'error') {
      setRemotePhase('idle');
      setRemoteError(cloned.error ?? '索引失败，请重试');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repos, remotePhase, clonedRepoId]);

  // v1.2 票 03（V29-1）— 本地导入的 202 收口（与 clone 同款）：catalog 行
  // ready → 自动关；error → 原地给错误 + 行上的重试建议（suggestedSubdirs）。
  // 关闭 Modal 不取消索引——行继续走 WS + 轮询，列表里会出现。
  useEffect(() => {
    if (localPhase !== 'indexing' || !localImportingRepoId) return;
    const row = repos.find((r) => r.id === localImportingRepoId);
    if (!row) return;
    if (row.status === 'ready') {
      reset();
      onClose();
    } else if (row.status === 'error') {
      setLocalPhase('idle');
      setLocalError(row.error ?? '索引失败，请重试');
      setSuggestedSubdirs(row.suggestedSubdirs ?? []);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repos, localPhase, localImportingRepoId]);

  const importLocal = async (nameArg: string, pathArg: string) => {
    setLocalBusy(true);
    setLocalError(null);
    setSuggestedSubdirs([]);
    try {
      const repo = await onImportLocal(nameArg, pathArg);
      // v1.2 票 03（V29-1）：202 语义——拿到 indexing 行即进入后台索引阶段，
      // ready/error 由上方的 catalog 收口 effect 接管（同 clone 流程）。
      if (repo) {
        setLocalImportingRepoId(repo.id);
        setLocalPhase('indexing');
      }
    } catch (err) {
      // v1.2.x（R4-4）：英文方法名错误经 describeError 翻成人话。
      setLocalError(describeError(err));
    } finally {
      setLocalBusy(false);
    }
  };

  const submitLocal = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !localPath.trim() || localBusy) return;
    void importLocal(name.trim(), localPath.trim());
  };

  /** One-click re-import of a suggested subdirectory (joined onto the path). */
  const applySuggestion = (dir: string) => {
    if (localBusy) return;
    const joined = `${localPath.trim().replace(/[\\/]+$/, '')}/${dir}`;
    setLocalPath(joined);
    runPreview(joined);
    void importLocal(name.trim() || dir, joined);
  };

  const submitRemote = async (e: FormEvent) => {
    e.preventDefault();
    if (!url.trim() || remotePhase === 'cloning' || remotePhase === 'indexing') {
      return;
    }
    setRemoteError(null);
    setRemotePhase('cloning');
    try {
      const repo = await onCloneRemote(url.trim(), branch.trim() || undefined);
      setClonedRepoId(repo.id);
      setRemotePhase('indexing');
    } catch (err) {
      setRemotePhase('idle');
      setRemoteError(err instanceof Error ? err.message : String(err));
    }
  };

  // B10-E: 进度只认「本次本地导入」在 catalog 里的那一行（localImportingRepoId），
  // 不再接受外部传入的「任意 indexing 仓库」——并发导入两个仓库时，列表里先出现
  // 的那个 indexing 行不代表本次导入，展示它的计数就是假进度。行还没出现时
  // localImportingRepo 为 null，界面回落「正在启动导入…」，不借用别的行。
  const localImportingRepo = localImportingRepoId
    ? repos.find((r) => r.id === localImportingRepoId) ?? null
    : null;

  // Browsers expose only relative paths for a picked folder, so the picker
  // best-effort fills the display name and asks for the absolute path.
  const remoteRepo = clonedRepoId
    ? repos.find((r) => r.id === clonedRepoId) ?? null
    : null;
  const remoteBusy = remotePhase === 'cloning' || remotePhase === 'indexing';

  return (
    <div
      data-testid="import-dialog"
      className="fixed inset-0 z-50 flex items-center justify-center bg-scrim/40"
      role="dialog"
      aria-modal="true"
      aria-label="导入或克隆仓库"
      onClick={() => {
        if (!localBusy && !remoteBusy) {
          reset();
          onClose();
        }
      }}
    >
      <div
        data-testid="import-dialog-panel"
        className="max-h-[calc(100vh-2rem)] w-[26rem] overflow-y-auto rounded-lg border border-line bg-surface p-4 shadow-neon"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="mb-3 text-sm font-semibold text-ink">
          导入或克隆仓库
        </h2>
        <div
          role="tablist"
          aria-label="导入源"
          className="mb-3 grid grid-cols-2 gap-1 rounded-md border border-line bg-subtle p-1"
        >
          <button
            type="button"
            role="tab"
            data-testid="import-tab-local"
            aria-selected={tab === 'local'}
            onClick={() => setTab('local')}
            className={`h-8 rounded-md text-sm font-medium ${
              tab === 'local'
                ? 'bg-surface text-ink shadow-sm'
                : 'text-muted hover:text-ink'
            }`}
          >
            本地路径
          </button>
          <button
            type="button"
            role="tab"
            data-testid="import-tab-remote"
            aria-selected={tab === 'remote'}
            onClick={() => setTab('remote')}
            className={`h-8 rounded-md text-sm font-medium ${
              tab === 'remote'
                ? 'bg-surface text-ink shadow-sm'
                : 'text-muted hover:text-ink'
            }`}
          >
            GitHub 仓库
          </button>
        </div>

        {tab === 'local' ? (
          <form onSubmit={submitLocal}>
            <label className="mb-2 block text-xs font-medium text-muted">
              仓库名称（列表里的显示名，可自定义）
              <input
                data-testid="import-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="petclinic"
                className="mt-1 w-full rounded-md border border-line px-2 py-1.5 text-sm text-ink outline-none focus:border-accent"
              />
            </label>
            <label className="mb-1 block text-xs font-medium text-muted">
              本地仓库的完整路径（必须填写绝对路径，如 C:\projects\petclinic 或 D:\Code\my-repo）
              <input
                data-testid="import-path"
                value={localPath}
                onChange={(e) => {
                  setLocalPath(e.target.value);
                  runPreview(e.target.value);
                }}
                placeholder="C:/projects/spring-petclinic"
                className="mt-1 w-full rounded-md border border-line px-2 py-1.5 text-sm text-ink outline-none focus:border-accent"
              />
            </label>
            <p className="mb-2 text-xs text-muted">
              注意：填写的是<strong className="text-ink">本机磁盘上已有的仓库文件夹</strong>，不是压缩包或 URL；
              路径不存在或不是仓库根目录会导致导入失败。支持 Java / TS / Python / Go 仓库。
            </p>
            {onPickFolder && isWindowsHost && (
              <button
                type="button"
                data-testid="import-browse"
                onClick={() => {
                  setFolderHint('正在打开系统目录选择对话框…');
                  // Round5 实测修：预算 15s → 60s（与服务端 dialog.ts 的 60s
                  // 子进程预算同量级）。15s 对「看见窗口、定位、翻目录」不够用，
                  // 而超时降级的初衷是防挂起，不是防人慢。
                  // 另一处同批修：超时后**真的中止**请求。修前 Promise.race 只是
                  // 忽略结果，对话框还开着，用户随后选完路径也不会生效——比超时报错
                  // 本身更迷惑（界面早说超时、窗口还在、人也选完了）。
                  const timedOut = new Promise<'timeout'>((resolve) =>
                    setTimeout(() => resolve('timeout'), DIALOG_PICK_TIMEOUT_MS)
                  );
                  const controller = new AbortController();
                  const onTimeout = setTimeout(() => controller.abort(), DIALOG_PICK_TIMEOUT_MS);
                  void Promise.race([onPickFolder(controller.signal), timedOut])
                    .then((result) => {
                      if (result === 'timeout') {
                        setFolderHint(
                          '目录选择超时（对话框可能在别的窗口后面，或没成功弹出）。' +
                            '可以点「浏览文件夹…」重试，或直接把完整路径粘进下面的输入框——' +
                            '正斜杠反斜杠都认。'
                        );
                        return;
                      }
                      if (!result.supported) {
                        setFolderHint(
                          '当前平台不支持系统目录选择（PowerShell 不可用）。请把完整路径粘进下面的输入框。'
                        );
                        return;
                      }
                      if (result.canceled || !result.path) {
                        setFolderHint(null);
                        return;
                      }
                      const picked = result.path.replace(/[\\/]+$/, '');
                      setLocalPath(picked);
                      if (!name.trim()) setName(picked.split(/[\\/]/).pop() ?? '');
                      setFolderHint(null);
                      runPreview(picked);
                    })
                    .catch((err) => {
                      // 超时触发的 abort 不是错误——此时界面已显示降级指引；
                      // 其余失败才落错误文案（describeError 把「Failed to fetch」
                      // 之类的传输层失败翻成「服务没在跑」，见 client/errorCodes.ts）。
                      if (controller.signal.aborted) return;
                      setFolderHint(`目录选择失败：${describeError(err)}`);
                    })
                    .finally(() => clearTimeout(onTimeout));
                }}
                className="mb-2 rounded-md border border-line bg-surface px-2 py-1 text-xs text-muted hover:border-accent/40 hover:text-accent"
              >
                📁 浏览文件夹…（调用系统对话框自动填入路径）
              </button>
            )}
            {folderHint && (
              <p data-testid="import-folder-hint" className="mb-2 text-xs text-warning">
                {folderHint}
              </p>
            )}
            {previewLoading && (
              <p
                data-testid="import-preview-loading"
                className="mb-2 text-xs text-muted"
              >
                正在扫描目录…
              </p>
            )}
            {preview && !previewLoading && (
              <div
                data-testid="import-preview"
                className="mb-2 rounded-md border border-line bg-subtle px-2 py-1.5 text-xs text-muted"
              >
                {/* v1.4 票 03 — 导入前明确显示真正会被读取的绝对路径；相对输入
                    按服务所在目录解析这一事实写出来，而不是让用户猜。 */}
                {preview.resolvedPath && (
                  <div className="mb-1 break-all" data-testid="import-preview-resolved">
                    将导入：<span className="font-mono text-ink">{preview.resolvedPath}</span>
                    {preview.wasRelative ? '（相对路径按服务所在目录解析）' : ''}
                  </div>
                )}
                将索引 <span className="font-semibold text-ink">{preview.fileCount}</span> 个文件
                {preview.javaFileCount > 0
                  ? `（含 ${preview.javaFileCount} 个 Java 文件${
                      preview.xmlFileCount > 0
                        ? `、${preview.xmlFileCount} 个 XML 资源`
                        : ''
                    }）`
                  : ''}
                ，跳过{' '}
                <span className="font-semibold text-ink">
                  {preview.skippedDirCount}
                </span>{' '}
                个目录
                {preview.skippedDirs.length > 0
                  ? `：${preview.skippedDirs.slice(0, 6).join(', ')}${preview.skippedDirs.length > 6 ? ' 等' : ''}`
                  : ''}
              </div>
            )}
            {previewError && (
              <p
                data-testid="import-preview-error"
                role="alert"
                className="mb-2 text-xs text-danger"
              >
                {previewError}
              </p>
            )}
            {localError && (
              <p data-testid="import-local-error" role="alert" className="mb-2 text-xs text-danger">
                {localError}
              </p>
            )}
            {suggestedSubdirs.length > 0 && (
              <div
                data-testid="import-suggested-subdirs"
                className="mb-2 rounded-md border border-line bg-subtle px-2 py-1.5 text-xs text-muted"
              >
                <p className="mb-1">建议改为导入以下子目录：</p>
                <div className="flex flex-wrap gap-1.5">
                  {suggestedSubdirs.map((dir) => (
                    <button
                      key={dir}
                      type="button"
                      data-testid="import-suggested-subdir"
                      onClick={() => applySuggestion(dir)}
                      disabled={localBusy}
                      className="rounded border border-line bg-surface px-1.5 py-0.5 font-mono text-xs text-accent hover:border-accent/50 disabled:opacity-50"
                    >
                      {dir}/
                    </button>
                  ))}
                </div>
              </div>
            )}
            {(localBusy || localPhase === 'indexing') &&
              (localImportingRepo ? (
                <div
                  data-testid="import-progress"
                  className="mb-2 flex items-center gap-2 rounded-md border border-accent-soft bg-accent-soft/40 px-2 py-1.5 text-xs text-accent"
                >
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent" />
                  {localImportingRepo.indexTotal && localImportingRepo.indexTotal > 0
                    ? `正在解析代码结构…（${localImportingRepo.indexParsed ?? 0}/${localImportingRepo.indexTotal}）`
                    : localImportingRepo.fileCount > 0
                    ? `正在解析代码结构…（${localImportingRepo.fileCount} 个文件）`
                    : '正在扫描仓库…（索引中）'}
                </div>
              ) : (
                <p
                  data-testid="import-progress"
                  className="mb-2 text-xs text-muted"
                >
                  正在启动导入…
                </p>
              ))}
            {localPhase === 'indexing' && (
              <p data-testid="import-background-hint" className="mb-2 text-xs text-muted">
                索引在后台继续——可直接关闭窗口，完成后仓库会出现在左侧列表。
              </p>
            )}
            {localPhase === 'idle' && localError && localImportingRepoId && (
              <button
                type="button"
                data-testid="import-retry"
                onClick={() => void importLocal(name.trim(), localPath.trim())}
                disabled={localBusy}
                className="mb-2 h-7 rounded-md border border-line bg-subtle px-2 text-xs text-muted hover:border-accent hover:text-accent disabled:opacity-50"
              >
                重试
              </button>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  reset();
                  onClose();
                }}
                className="h-8 rounded-md px-3 text-sm text-muted hover:bg-subtle"
              >
                {localPhase === 'indexing' ? '后台继续' : '取消'}
              </button>
              <button
                type="submit"
                data-testid="import-submit"
                disabled={localBusy || localPhase === 'indexing' || !name.trim() || !localPath.trim()}
                className="h-8 rounded-md bg-accent px-3 text-sm font-medium text-on-accent hover:bg-accent/90 disabled:opacity-50"
              >
                {localBusy ? '导入中…' : '导入'}
              </button>
            </div>
          </form>
        ) : (
          <form onSubmit={submitRemote}>
            <label className="mb-2 block text-xs font-medium text-muted">
              Git 地址
              <input
                data-testid="import-url"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://github.com/org/petclinic.git"
                className="mt-1 w-full rounded-md border border-line px-2 py-1.5 text-sm text-ink outline-none focus:border-accent"
              />
            </label>
            <label className="mb-3 block text-xs font-medium text-muted">
              Branch（可选）
              <input
                data-testid="import-branch"
                value={branch}
                onChange={(e) => setBranch(e.target.value)}
                placeholder="main"
                className="mt-1 w-full rounded-md border border-line px-2 py-1.5 text-sm text-ink outline-none focus:border-accent"
              />
            </label>
            {remoteError && (
              <p data-testid="import-remote-error" role="alert" className="mb-2 text-xs text-danger">
                {remoteError}
              </p>
            )}
            {remotePhase === 'cloning' && (
              <div
                data-testid="import-clone-progress"
                className="mb-2 flex items-center gap-2 rounded-md border border-accent-soft bg-accent-soft/40 px-2 py-1.5 text-xs text-accent"
              >
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent" />
                正在克隆仓库…
              </div>
            )}
            {remotePhase === 'cloning' && cloneRetry && (
              // v1.2 票 03 — V29-1 后半：克隆瞬断重试的可感知化（WS 帧驱动）。
              <p data-testid="import-clone-retry" className="mb-2 text-xs text-warning">
                网络瞬断，正在自动重试（第 {cloneRetry.attempt} 次，约{' '}
                {Math.round(cloneRetry.backoffMs / 1000)} 秒后）
              </p>
            )}
            {remotePhase === 'indexing' && (
              <div
                data-testid="import-clone-progress"
                className="mb-2 flex items-center gap-2 rounded-md border border-accent-soft bg-accent-soft/40 px-2 py-1.5 text-xs text-accent"
              >
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent" />
                正在索引并分析…
                {remoteRepo && remoteRepo.indexTotal && remoteRepo.indexTotal > 0
                  ? `（${remoteRepo.indexParsed ?? 0}/${remoteRepo.indexTotal}）`
                  : remoteRepo && remoteRepo.fileCount > 0
                    ? `（${remoteRepo.fileCount} 个文件）`
                    : ''}
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  reset();
                  onClose();
                }}
                className="h-8 rounded-md px-3 text-sm text-muted hover:bg-subtle"
              >
                取消
              </button>
              <button
                type="submit"
                data-testid="import-clone-submit"
                disabled={remoteBusy || !url.trim()}
                className="h-8 rounded-md bg-accent px-3 text-sm font-medium text-on-accent hover:bg-accent/90 disabled:opacity-50"
              >
                {remotePhase === 'cloning'
                  ? '克隆中…'
                  : remotePhase === 'indexing'
                    ? '索引中…'
                    : '克隆并导入'}
              </button>
            </div>
          </form>
        )}

        {/* v1.4 票 01 — 免路径的示例入口：不填任何东西也能先看到产品在干什么。 */}
        {onLoadSample && (
          <div className="mt-3 border-t border-line pt-3">
            <button
              type="button"
              data-testid="import-sample"
              disabled={sampleBusy}
              onClick={() => {
                setSampleError(null);
                setSampleBusy(true);
                void Promise.resolve(onLoadSample())
                  .then(() => onClose())
                  .catch((err) => {
                    // C3 — 失败不再静默：复位按钮并给出可读、可重试的错误。
                    setSampleBusy(false);
                    setSampleError(describeError(err));
                  });
              }}
              className="w-full rounded-md border border-line px-3 py-2 text-sm text-muted hover:border-accent hover:text-ink disabled:opacity-50"
            >
              {sampleBusy ? '正在准备示例项目…' : '没有现成的仓库？先载入示例项目'}
            </button>
            {sampleError && (
              <p
                data-testid="import-sample-error"
                role="alert"
                className="mt-2 text-xs text-danger"
              >
                {sampleError}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
