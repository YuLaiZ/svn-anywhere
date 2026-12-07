/**
 * 文件锁面板控制器：目录直属文件的锁状态查看与加锁、解锁、夺锁、强制解锁
 * （宿主侧业务决策）。
 *
 * - 目录入口列出直属文件（`svn info --xml --depth files`），远端锁只在选中
 *   文件后按其真实 URL 查询（不逐文件联网预取，不用目录 URL 拼接文件名）；
 *   查询之前不判定归属。文件入口直接读取该文件的本地令牌与远端锁。
 * - 每次锁写入经 beginRecordedWrite 登记（kind 'lock'，固定意图记目标相对
 *   路径、文件 URL、动作与 force），再经 executeReviewedWrite 派发与回读
 *   结算：命令退出码 0 为成功；失败后重读远端锁与本地令牌，两者都与派发
 *   前相同按未生效结算（记录移除、限制解除），否则保持写入限制。服务端
 *   明确拒绝或认证失败不经回读，直接按未生效结算。
 * - 夺锁与强制解锁先弹宿主模态确认（展示完整路径与原持有人），确认后重读
 *   远端锁，令牌与确认时一致才派发；不一致提示锁已变化并回到重新读取后的
 *   状态。普通加锁与解锁不经确认。
 * - 面板关闭即丢弃会话，重开从磁盘与远端现状读取；同目标重入复用面板并
 *   重读，新目标切换会话。
 */
import * as vscode from 'vscode';
import { statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import {
  buildLockArgs,
  classifyLockFailure,
  readDirectoryFiles,
  readLocalLock,
  readRemoteLock,
  writeNodeLock,
  type LocalLockResult,
  type LockAction,
  type RemoteLockResult,
} from '../../../core/fileLock';
import type { RunOptions, RunResult } from '../../../core/svnCli';
import { authScopeOfUrl } from '../../../core/svnCli';
import { classifyAuthFailure, extractSvnErrorCodes, SvnError } from '../../../core/errors';
import { getOperationRegistry } from '../../../core/operations';
import { beginRecordedWrite, executeReviewedWrite } from '../../commands/reviewedWrite';
import { resolveWorkingCopyTarget, type WcTarget } from '../../commands/target';
import { readSvnPath, readTimeoutMs } from '../../config';
import { format, strings } from '../../i18n';
import { decodingRunOptions, logCommand, logExitCode, showOutput } from '../../output';
import { credentialProvider } from '../../auth';
import { confirmModal } from '../../ui/confirm';
import { createPanel, type PanelHandle } from '../host';
import { createLocksPanelGates } from '../gates';
import type { Intent } from '../protocol';
import {
  buildLockPanelState,
  busyOf,
  classifyRemoteResult,
  entryOfDirectoryItem,
  LOCK_COMMENT_FIELD_ID,
  lockFailureDetail,
  selectedEntryOf,
  type LockFileEntry,
  type LockPhase,
  type LockSession,
} from '../lockModel';

const PANEL_ID = 'locks';
const t = strings.lockPanel;

let panelContext: vscode.ExtensionContext | undefined;
let handle: PanelHandle | undefined;
let session: LockSession | undefined;
let formRevision = 0;

/** activate 时注入宿主上下文（照属性面板的写法）。 */
export function setLockPanelContext(context: vscode.ExtensionContext): void {
  panelContext = context;
}

/** 编程打开入口：给定的副本目标直接进入面板（供其他模块注入使用）。 */
export async function openLocksPanel(target: WcTarget): Promise<void> {
  if (!panelContext) {
    throw new Error('文件锁面板尚未初始化');
  }
  let isDir: boolean;
  try {
    isDir = statSync(target.targetPath).isDirectory();
  } catch {
    void vscode.window.showInformationMessage(t.targetMissing);
    return;
  }
  const targetRelPath = relative(target.wcRoot, target.targetPath).split(sep).join('/') || '.';
  await openSession(target.wcRoot, target.targetPath, targetRelPath, isDir ? 'dir' : 'file');
}

/** 「文件锁」命令入口：解析目标后打开面板（目录走列表，文件走详情）。 */
export async function commandShowLocks(uri?: vscode.Uri): Promise<void> {
  const target = await resolveWorkingCopyTarget(uri, strings.command.showLocks, 'lock');
  if (!target || !panelContext) {
    return;
  }
  await openLocksPanel(target);
}

/** 测试辅助：重置模块级面板状态（真实宿主不需要）。 */
export function resetLockPanelForTest(): void {
  handle = undefined;
  session = undefined;
  panelContext = undefined;
  formRevision = 0;
}

/* ------------------------------ 面板会话 ------------------------------ */

/**
 * svn 运行选项：以副本根为工作目录；fileUrl 可提供时按其认证作用域注入
 * 凭据补录（http/https/svn），补录重试的命令行回显到 lock 频道。command
 * 提供时以 logCommand 回显命令行并让退出码与它配对。
 */
function runOptions(cwd: string, fileUrl?: string, command?: { svnPath: string; args: string[] }): RunOptions {
  const svnPath = readSvnPath();
  const scope = fileUrl !== undefined ? authScopeOfUrl(fileUrl) : undefined;
  const options: RunOptions = {
    cwd,
    timeoutMs: readTimeoutMs(),
    onExit: command
      ? logCommand(command.svnPath, command.args, cwd, 'lock')
      : (code: number) => logExitCode(code, 'lock'),
    ...decodingRunOptions('lock'),
  };
  if (scope !== undefined) {
    options.authScope = scope;
    options.getCredentials = credentialProvider(scope);
    options.onCredentialRetry = (args) => logCommand(svnPath, args, undefined, 'lock');
  }
  return options;
}

function pushRender(): void {
  if (!session || !handle) {
    return;
  }
  handle.update({ ...buildLockPanelState(session), formRevision }, handle.sessionId);
}

/** 以流程启动时捕获的局部会话/面板推帧：面板销毁后 update 空转吞掉。 */
function pushRenderFor(s: LockSession, panel: PanelHandle): void {
  panel.update({ ...buildLockPanelState(s), formRevision }, panel.sessionId);
}

/** 异常的呈现文本（进程级失败是 SvnError，message 即命令行说明）。 */
function thrownMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 读取抛出（svn 路径无效、超时等进程级失败）时与命令级失败同形返回，交给
 * 调用方已有的失败分支统一处理。
 */
function readFailed(err: unknown): { status: 'error'; message: string } {
  return { status: 'error', message: thrownMessage(err) };
}

async function openSession(
  wcRoot: string,
  targetAbsPath: string,
  targetRelPath: string,
  entryKind: 'file' | 'dir',
): Promise<void> {
  if (!panelContext) {
    return;
  }
  const sameTarget = session?.wcRoot === wcRoot && session?.targetAbsPath === targetAbsPath;
  if (handle && sameTarget && session) {
    handle.reveal();
    // 同目标重入：非忙碌时重读刷新；忙碌时只 reveal。
    if (!busyOf(session)) {
      await loadSession(handle.sessionId);
    }
    return;
  }
  if (handle && session) {
    // 读取、写入与动作受理后的准备期间都拒绝切换：在途动作的目标不能在
    // 确认或派发准备期间被换成新会话。
    if (busyOf(session)) {
      void vscode.window.showWarningMessage(
        format(strings.panel.panelBusySwitchRejected, { target: targetAbsPath }),
      );
      return;
    }
    if (!handle.switchSession()) {
      void vscode.window.showWarningMessage(
        format(strings.panel.panelBusySwitchRejected, { target: targetAbsPath }),
      );
      return;
    }
  }
  session = {
    sessionId: '',
    wcRoot,
    targetAbsPath,
    targetRelPath,
    entryKind,
    phase: 'loading',
    files: [],
    selectedId: null,
    draftComment: '',
    error: null,
    notice: null,
    restricted: getOperationRegistry().writeRestriction(wcRoot) !== undefined,
    actionPending: false,
  };
  handle ??= createPanel(
    PANEL_ID,
    { title: t.panelTitle, retainContextWhenHidden: false, gates: createLocksPanelGates() },
    { onIntent, onViewReady, onDispose: onPanelDispose },
    panelContext,
  );
  await loadSession(handle.sessionId);
}

/** webview 重建握手：视图输入序号从零重启，宿主确认序号同步归零并重推。 */
function onViewReady(): void {
  formRevision = 0;
  pushRender();
}

function onPanelDispose(): void {
  // 面板关闭即丢弃会话（不暂存）：重开从磁盘与远端现状读取。
  handle = undefined;
  session = undefined;
}

/**
 * 读取目标（目录直属文件列表或单文件）并推送渲染。同资源存在其他操作的
 * 写限制记录时锁操作禁用（restricted），只放行重读；读取失败（命令级失败
 * 与进程没能启动、超时）呈现错误横幅与「重新读取」。文件入口读取本地令牌
 * 后立即查询远端锁并选中。
 */
async function loadSession(sessionId: string): Promise<void> {
  const s = session;
  if (!s) {
    return;
  }
  s.sessionId = sessionId;
  s.phase = 'loading';
  s.files = [];
  s.selectedId = null;
  s.draftComment = '';
  s.error = null;
  s.notice = null;
  s.errorKind = undefined;
  s.restricted = getOperationRegistry().writeRestriction(s.wcRoot) !== undefined;
  // 会话读取重置输入草稿：递增输入序号让 webview 的未确认本地输入被覆盖。
  formRevision += 1;
  pushRender();

  const svnPath = readSvnPath();
  if (s.entryKind === 'dir') {
    const result = await readDirectoryFiles(svnPath, s.targetRelPath, runOptions(s.wcRoot)).catch(readFailed);
    if (!handle || handle.sessionId !== sessionId || session !== s) {
      return;
    }
    if (result.status === 'error') {
      s.phase = 'loadError';
      s.error = result.message;
      pushRender();
      showOutput(false, 'lock');
      return;
    }
    s.phase = 'ready';
    s.files = result.entries
      .map((item) => entryOfDirectoryItem(item, s.targetRelPath, isMissing(join(s.targetAbsPath, item.path))))
      .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
    pushRender();
    return;
  }
  // 文件入口：读取本地令牌与 URL，成功后立即查询远端锁。
  const local = await readLocalLock(svnPath, s.targetRelPath, runOptions(s.wcRoot)).catch(readFailed);
  if (!handle || handle.sessionId !== sessionId || session !== s) {
    return;
  }
  if (local.status === 'error') {
    s.phase = 'loadError';
    s.error = local.message;
    pushRender();
    showOutput(false, 'lock');
    return;
  }
  const entry: LockFileEntry = {
    id: s.targetRelPath,
    path: s.targetRelPath,
    relPath: s.targetRelPath,
    url: local.url,
    schedule: local.schedule,
    localToken: local.lock?.token,
    localMissing: isMissing(s.targetAbsPath),
    remote: local.schedule === 'add' ? 'notApplicable' : local.lock?.token !== undefined ? 'localPending' : 'unqueried',
  };
  s.phase = 'ready';
  s.files = [entry];
  s.selectedId = entry.id;
  pushRender();
  await queryRemoteLock(sessionId, entry.id);
}

/** 磁盘上文件是否缺失（手工删除的版本化文件 info 仍是 normal）。 */
function isMissing(absPath: string): boolean {
  try {
    statSync(absPath);
    return false;
  } catch {
    return true;
  }
}

/**
 * 查询一个条目的远端锁并改写其状态单元格。查询期间显示「查询中」；
 * 返回后按远端令牌与本地令牌的对照归类。文件 URL 携带认证作用域。
 */
async function queryRemoteLock(sessionId: string, entryId: string): Promise<void> {
  const s = session;
  if (!s || !handle || handle.sessionId !== sessionId) {
    return;
  }
  const entry = s.files.find((candidate) => candidate.id === entryId);
  if (!entry || entry.schedule === 'add' || entry.url === '') {
    return;
  }
  entry.remote = 'querying';
  pushRender();
  // 进程级失败同样按查询失败落地：条目不停在「查询中」。
  const result = await readRemoteLock(readSvnPath(), entry.url, runOptions(s.wcRoot, entry.url)).catch(readFailed);
  if (!handle || handle.sessionId !== sessionId || session !== s) {
    return;
  }
  const current = s.files.find((candidate) => candidate.id === entryId);
  if (!current) {
    return;
  }
  const classified = classifyRemoteResult(current, result);
  if (classified) {
    current.remote = classified.remote;
    current.remoteLock = classified.remoteLock;
    current.remoteError = classified.remoteError;
  }
  if (session === s && handle) {
    pushRender();
  }
}

/* ------------------------------ 意图分发 ------------------------------ */

async function onIntent(intent: Intent, context: { sessionId: string; busy: boolean }): Promise<void> {
  if (!handle || !session || handle.sessionId !== context.sessionId) {
    return;
  }
  const s = session;
  switch (intent.kind) {
    case 'refresh':
      // 写入在途不重读（避免交错）；只读受限态允许重读（放行表放行）。
      if (s.phase === 'saving' || s.phase === 'loading') {
        return;
      }
      await loadSession(context.sessionId);
      if (session === s && s.phase === 'ready') {
        s.notice = t.reloadedNotice;
        pushRender();
      }
      return;
    case 'syncInput': {
      if (s.phase !== 'ready' || s.restricted) {
        return;
      }
      if (intent.inputRevision > formRevision) {
        formRevision = intent.inputRevision;
      }
      if (intent.fieldId === LOCK_COMMENT_FIELD_ID) {
        s.draftComment = intent.value;
      }
      // 备注草稿不参与派生展示，无需整帧重绘。
      return;
    }
    case 'selectLockFile': {
      // 读取、写入与动作在途期间选中行保持不变：在途动作的目标不能在确认或
      // 派发前快照期间被切走，否则会为另一行发起并发远端查询。
      if (s.phase !== 'ready' || s.actionPending) {
        return;
      }
      if (!s.files.some((entry) => entry.id === intent.id)) {
        return;
      }
      s.selectedId = intent.id;
      formRevision += 1;
      pushRender();
      await queryRemoteLock(context.sessionId, intent.id);
      return;
    }
    case 'queryLock': {
      if (s.phase !== 'ready' || s.actionPending) {
        return;
      }
      await queryRemoteLock(context.sessionId, intent.id);
      if (session === s && s.phase === 'ready') {
        s.notice = t.queriedNotice;
        pushRender();
      }
      return;
    }
    case 'lockFile':
      await runLockAction(context.sessionId, { action: 'lock', force: false });
      return;
    case 'unlockFile':
      await runLockAction(context.sessionId, { action: 'unlock', force: false });
      return;
    case 'stealLock':
      await runLockAction(context.sessionId, { action: 'lock', force: true });
      return;
    case 'forceUnlock':
      await runLockAction(context.sessionId, { action: 'unlock', force: true });
      return;
    case 'bannerAction':
      // 横幅按钮以 bannerAction 发送：受限与加载失败横幅的「重新读取」
      // 等同直接重读（动作名按 actionId 查同一张放行表）。
      if (intent.actionId === 'refresh') {
        await onIntent({ kind: 'refresh' }, context);
      }
      return;
    case 'dismissBanner':
      if (intent.bannerId === 'error') {
        s.error = null;
        s.errorKind = undefined;
      }
      if (intent.bannerId === 'notice') {
        s.notice = null;
      }
      pushRender();
      return;
    default:
      return;
  }
}

/* ------------------------------ 写入 ------------------------------ */

interface LockActionRequest {
  action: LockAction;
  force: boolean;
  /** 受理时固定的加锁备注：受理后备注草稿仍可变，派发以受理时的值为准。 */
  comment?: string;
}

/**
 * 执行一次锁动作：
 * - 夺锁（lock --force）与强制解锁（unlock --force）先弹模态确认（完整路径
 *   与原持有人），确认后重读远端锁，令牌与确认时一致才派发；
 * - 派发前快照本地令牌与远端令牌，登记操作后按回读结算；
 * - 成功与失败（含令牌已被替换）都重读远端锁与本地令牌并刷新界面。
 *
 * 动作一经受理即置在途并计入忙碌，到流程结束才清除：确认、远端重读与派发前
 * 快照都在异步窗口里，这期间再次发起会被忙碌守卫拒绝。备注在受理时固定进
 * 请求：这期间备注草稿的迟到输入不进入本次派发。
 */
async function runLockAction(sessionId: string, request: LockActionRequest): Promise<void> {
  const s = session;
  if (!s || !handle || s.phase !== 'ready' || s.restricted || s.actionPending) {
    return;
  }
  const panel = handle;
  const entry = selectedEntryOf(s);
  if (!entry || entry.schedule === 'add' || entry.url === '') {
    return;
  }
  const accepted: LockActionRequest = {
    ...request,
    comment: request.action === 'lock' && !request.force && s.draftComment !== '' ? s.draftComment : undefined,
  };
  s.actionPending = true;
  pushRenderFor(s, panel);
  try {
    await dispatchLockAction(sessionId, s, panel, entry, accepted);
  } finally {
    // 面板关闭或切换会话后旧会话不再推帧。
    if (session === s) {
      // 兜底：流程中途抛出而错过各分支的相位复位时，也把会话恢复到可操作，
      // 不让面板停在「正在执行锁操作」。相位是在派发流程里变更的，入口守卫
      // 留下的类型收窄看不到，按完整相位比较。
      if ((s.phase as LockPhase) === 'saving') {
        s.phase = 'ready';
      }
      s.actionPending = false;
      pushRenderFor(s, panel);
    }
  }
}

/** 已受理的锁动作：确认、派发前快照、登记、派发与结算（在途标志由调用方维护）。 */
async function dispatchLockAction(
  sessionId: string,
  s: LockSession,
  panel: PanelHandle,
  entry: LockFileEntry,
  request: LockActionRequest,
): Promise<void> {
  // 强制动作先确认：展示完整路径与原持有人；取消即不派发。
  if (request.force) {
    // 确认的是用户此刻看到的锁：令牌在确认前取定，确认后重读与之比较。
    const confirmedToken = entry.remoteLock?.token;
    const owner = entry.remoteLock?.owner ?? t.confirmOwnerUnknown;
    const title = request.action === 'lock' ? t.stealConfirmTitle : t.forceUnlockConfirmTitle;
    const ok = await confirmModal(
      `${format(title, { path: entry.relPath })}\n${format(t.confirmDetail, { owner })}`,
      t.confirmButton,
    );
    if (!ok) {
      return;
    }
    // 确认后重读远端锁：令牌仍与确认时一致才派发；不一致回到重新读取后的
    // 实际状态并提示。读取抛出同样按查询失败落地并结束本次动作。
    const fresh = await readRemoteLock(readSvnPath(), entry.url, runOptions(s.wcRoot, entry.url)).catch(readFailed);
    if (!handle || handle.sessionId !== sessionId || session !== s) {
      return;
    }
    if (fresh.status === 'missing' || fresh.status === 'error') {
      const classified = classifyRemoteResult(entry, fresh);
      if (classified) {
        entry.remote = classified.remote;
        entry.remoteLock = classified.remoteLock;
        entry.remoteError = classified.remoteError;
      }
      s.error = fresh.status === 'error' ? fresh.message : format(t.remoteGoneNote, {});
      s.errorKind = 'query';
      pushRenderFor(s, panel);
      showOutput(false, 'lock');
      return;
    }
    if ((fresh.lock?.token ?? undefined) !== confirmedToken) {
      const classified = classifyRemoteResult(entry, fresh);
      if (classified) {
        entry.remote = classified.remote;
        entry.remoteLock = classified.remoteLock;
        entry.remoteError = classified.remoteError;
      }
      s.error = `${t.lockChangedTitle}\n${t.lockChangedDetail}`;
      s.errorKind = 'write';
      s.notice = null;
      pushRenderFor(s, panel);
      return;
    }
  }

  const svnPath = readSvnPath();
  // 目标的认证作用域 scheme：锁命令失败的归类与认证判定按它细分。
  const scheme = authScopeOfUrl(entry.url)?.scheme;
  // 派发前快照：本地令牌与远端令牌，回读结算以此为基线。读取抛出与读不到
  // 同样建立不了基线，走同一个不派发的出口。
  const [beforeLocal, beforeRemote] = await Promise.all([
    readLocalLock(svnPath, entry.relPath, runOptions(s.wcRoot)).catch(readFailed),
    readRemoteLock(svnPath, entry.url, runOptions(s.wcRoot, entry.url)).catch(readFailed),
  ]);
  if (!handle || handle.sessionId !== sessionId || session !== s) {
    return;
  }
  // 读不到本地令牌或远端锁就建立不了回读基线：不派发，按查询失败呈现。
  const abortWithoutDispatch = (message: string): void => {
    s.error = message;
    s.errorKind = 'query';
    pushRenderFor(s, panel);
    showOutput(false, 'lock');
  };
  if (beforeLocal.status !== 'ok') {
    abortWithoutDispatch(beforeLocal.message);
    return;
  }
  if (beforeRemote.status !== 'ok') {
    abortWithoutDispatch(beforeRemote.status === 'missing' ? format(t.remoteGoneNote, {}) : beforeRemote.message);
    return;
  }
  const beforeLocalToken = beforeLocal.lock?.token;
  const beforeRemoteToken = beforeRemote.lock?.token;
  const comment = request.comment;

  const operationId = await beginRecordedWrite({
    wcRoot: s.wcRoot,
    targetRelPath: entry.relPath,
    nodeKind: 'file',
    kind: 'lock',
    lockIntent: {
      targetRelPath: entry.relPath,
      fileUrl: entry.url,
      action: request.action,
      force: request.force,
      ...(beforeRemoteToken !== undefined ? { remoteToken: beforeRemoteToken } : {}),
      ...(comment !== undefined ? { comment } : {}),
    },
  });
  if (!operationId) {
    // 同资源被在途/受限操作拒绝：beginRecordedWrite 已提示，面板转只读
    // 并放行「重新读取」（writeLocked 行的放行规则）。
    s.restricted = true;
    pushRenderFor(s, panel);
    return;
  }

  s.phase = 'saving';
  s.error = null;
  s.errorKind = undefined;
  s.notice = null;
  pushRenderFor(s, panel);

  const args = buildLockArgs(request.action, entry.relPath, { force: request.force });
  try {
    await executeReviewedWrite(operationId, {
      run: () => writeNodeLock(
        svnPath,
        request.action,
        entry.relPath,
        { force: request.force, comment },
        { ...runOptions(s.wcRoot, entry.url, { svnPath, args }), leaseOperationId: operationId },
      ),
      succeeded: (result: RunResult) => result.exitCode === 0,
      review: async (result: RunResult) => {
        const output = `${result.stderr}\n${result.stdout}`;
        // 认证失败（含用户在补录框点取消后的失败）与权限拒绝：锁命令没有到达
        // 服务端的锁逻辑，直接按未生效结算。回读在 HTTP 认证失败下会再弹一次
        // 补录框，再取消会被误判成结果未知并锁住同副本的写入口。
        if (isLockAuthFailure(output, scheme)) {
          return 'unchanged';
        }
        // 服务端明确拒绝的失败（无权限、已被他人持有、基线落后、令牌不符、
        // 目标无效或缺失）：单目标的锁命令一定没有生效，不依赖回读。
        const rejection = classifyLockFailure(output, scheme);
        if (rejection.kind !== 'other') {
          return 'unchanged';
        }
        const [local, remote] = await Promise.all([
          readLocalLock(svnPath, entry.relPath, runOptions(s.wcRoot)),
          readRemoteLock(svnPath, entry.url, runOptions(s.wcRoot, entry.url)),
        ]);
        // 回读自身失败时无法判断是否生效，按结果未知处理，保持写入限制。
        if (local.status !== 'ok' || remote.status !== 'ok') {
          return 'changed';
        }
        const localToken = local.lock?.token;
        const remoteToken = remote.lock?.token;
        return localToken === beforeLocalToken && remoteToken === beforeRemoteToken
          ? 'unchanged'
          : 'changed';
      },
      failure: (result: RunResult) => new SvnError({
        message: result.stderr.trim() || `svn ${request.action} 退出码 ${result.exitCode}`,
        command: args,
        exitCode: result.exitCode,
        stderr: result.stderr,
        code: extractSvnErrorCodes(result.stderr)[0],
      }),
    });
  } catch (err) {
    s.phase = 'ready';
    s.restricted = getOperationRegistry().writeRestriction(s.wcRoot) !== undefined;
    applyWriteError(s, err, scheme);
    // 认证类失败不重读：没有凭据缓存时重读会再次认证失败，用户取消补录后
    // 又被弹一次框；锁命令本来就没有生效，条目状态与失败前相同。
    if (!isLockAuthFailure(thrownMessage(err), scheme)) {
      await reloadEntries(sessionId, s, panel);
    }
    pushRenderFor(s, panel);
    showOutput(false, 'lock');
    return;
  }
  // 成功：重读远端锁与本地令牌并刷新。重读期间保持忙碌（动作目标依赖
  // 重读后的令牌与归属），读完才恢复到可操作。
  await reloadEntries(sessionId, s, panel);
  s.phase = 'ready';
  s.notice = request.action === 'lock' ? t.lockedNotice : t.unlockedNotice;
  if (handle?.sessionId === sessionId && session === s) {
    pushRenderFor(s, panel);
  }
}

/**
 * 锁命令的失败输出是否属于认证类：可补录的认证失败（含用户在补录框点取消
 * 后的失败）或授权拒绝。两者都没有到达服务端的锁逻辑，单目标的锁命令一定
 * 没有生效，不依赖回读，也不在失败后重读。
 */
function isLockAuthFailure(text: string, scheme: string | undefined): boolean {
  return classifyAuthFailure(text, scheme) !== undefined;
}

/** 把锁写命令失败归类呈现到横幅：基线落后/被他人持有/无权限等按码分列。 */
function applyWriteError(s: LockSession, err: unknown, scheme: string | undefined): void {
  const message = thrownMessage(err);
  const failure = classifyLockFailure(message, scheme);
  s.error = lockFailureDetail(failure, message);
  s.errorKind = 'write';
}

/**
 * 重读条目现状（远端锁 + 本地令牌 + 磁盘存在性）并刷新列表单元格：
 * 成功后的核对与失败后「回到重新读取后的实际状态」共用。条目间有界并发
 * （每个条目一次本地 info 与一次远端 info）：没有凭据缓存时，同一服务器的
 * 补录请求按作用域合并成一次输入，并发不会多弹输入框。
 */
const RELOAD_CONCURRENCY = 4;

async function reloadEntries(sessionId: string, s: LockSession, panel: PanelHandle): Promise<void> {
  const svnPath = readSvnPath();
  const queue = s.files.filter((entry) => entry.schedule !== 'add' && entry.url !== '');
  const worker = async (): Promise<void> => {
    for (let entry = queue.shift(); entry !== undefined; entry = queue.shift()) {
      // 面板关闭或切换目标后停止：剩余条目不再读取，也不再为它们发起认证补录。
      if (session !== s || !handle || handle.sessionId !== sessionId) {
        return;
      }
      let local: LocalLockResult;
      let remote: RemoteLockResult;
      try {
        [local, remote] = await Promise.all([
          readLocalLock(svnPath, entry.relPath, runOptions(s.wcRoot)),
          readRemoteLock(svnPath, entry.url, runOptions(s.wcRoot, entry.url)),
        ]);
      } catch (err) {
        // 单个条目的读取抛出（svn 路径无效、超时）不中断其余条目，也不向外
        // 抛：该条目按查询失败落地，本地令牌保留旧值。
        const current = s.files.find((candidate) => candidate.id === entry.id);
        if (current) {
          current.remote = 'retry';
          current.remoteLock = undefined;
          current.remoteError = thrownMessage(err);
        }
        continue;
      }
      const current = s.files.find((candidate) => candidate.id === entry.id);
      if (!current) {
        continue;
      }
      if (local.status === 'ok') {
        current.localToken = local.lock?.token;
      }
      current.localMissing = isMissing(join(s.wcRoot, current.relPath));
      const classified = classifyRemoteResult(current, remote);
      if (classified) {
        current.remote = classified.remote;
        current.remoteLock = classified.remoteLock;
        current.remoteError = classified.remoteError;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(RELOAD_CONCURRENCY, queue.length) }, () => worker()));
  if (handle?.sessionId === sessionId && session === s) {
    pushRenderFor(s, panel);
  }
}
