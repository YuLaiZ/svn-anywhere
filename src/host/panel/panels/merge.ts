/**
 * 合并预览面板控制器：选择来源与方式、预览合并、确认后执行，并把实际
 * 冲突交给冲突处理面板（宿主侧业务决策）。
 *
 * - 目标为已纳管的本地目录：打开面板前读取目标节点身份（仓库根、UUID、
 *   BASE 修订），未纳管提示后结束；目标是文件同样提示后结束。
 * - 来源输入支持 `^/…`（基于目标副本的仓库根展开）与完整 URL。第一次
 *   预览时读取来源节点的仓库 UUID、种类与最新修订：UUID 与目标不同或
 *   来源不是目录直接拒绝（不进预览），peg revision 固定为这次读到的
 *   最新修订；之后的确认与执行沿用同一组参数。
 * - 预览以目标目录为工作目录执行 `svn merge --dry-run`（目标写成 `.`，
 *   输出路径直接相对目标目录），退出码非零时错误原样呈现，退出码为 0
 *   时解析输出展示。目标、来源或范围任一变化后旧预览失效，必须重新
 *   预览才能确认。
 * - 确认先弹模态框；确认后登记 merge 操作（kind 'merge'，固定意图记
 *   录来源 URL、peg revision、范围参数与方向），在同一副本租约内重查
 *   目标身份并重跑一次 `--dry-run`，用解析后的结构与原预览比较：
 *   一致才去掉 `--dry-run` 执行；不一致展示新预览并要求重新确认；复核
 *   期间可取消（取消经 RunOptions.signal 终止子进程，派发前现状捕获、
 *   身份重查与重跑预览共用同一个信号，记录按未派发结算并释放租约，
 *   合并未发出）；登记之后、合并派发之前面板被关闭时同样按未派发结算。
 *   重查到的目标 URL、仓库 UUID 或节点种类与预览时不同（目标被切换或
 *   重定位）时不执行，回到表单提示并使预览失效。确认动作一经受理即计入
 *   忙碌，到流程结束才
 *   清除：确认、登记与派发前现状捕获都在异步窗口里，再次发起会被忙碌
 *   守卫拒绝，不会出现两个流程争同一次登记。执行与回读结算经
 *   executeReviewedWrite：比较目标范围派发前后的 `status --xml` 条目与
 *   svn:mergeinfo。
 * - 执行后用目标范围的 `status --xml` 与实际 svn:mergeinfo 核对结果，
 *   结论以回读为准；发现冲突时给出「处理冲突」入口，merge 来源携带
 *   展示上下文（来源 URL、合并方式与各段范围），并要求冲突面板重新
 *   扫描（合并刚产生的冲突不能被该作用域上次的扫描快照掩盖）。
 */
import * as vscode from 'vscode';
import { relative, sep } from 'node:path';
import { SvnError, extractSvnErrorCodes, tailText } from '../../../core/errors';
import { parseMergeOutput, sameMergePreview } from '../../../core/merging';
import { getOperationRegistry } from '../../../core/operations';
import { readNodeIdentity, type NodeIdentity } from '../../../core/nodeIdentity';
import { readSwitchTarget, isConflictEntry } from '../../../core/switching';
import { runOrThrow, runWithAuthRetry, authScopeOfUrl, type RunOptions } from '../../../core/svnCli';
import { runStatus } from '../../../core/status';
import { escapePeg } from '../../../core/workspace';
import { credentialProvider } from '../../auth';
import { readSvnPath, readTimeoutMs } from '../../config';
import { format, strings } from '../../i18n';
import { decodingRunOptions, logCommand, logExitCode, sanitize, showOutput } from '../../output';
import { openConflictTarget } from '../../commands/conflicts';
import { nodeKindOf } from '../../commands/dailyCommon';
import { beginRecordedWrite, executeReviewedWrite } from '../../commands/reviewedWrite';
import { resolveWorkingCopyTarget, type WcTarget } from '../../commands/target';
import { confirmModal } from '../../ui/confirm';
import { createMergePanelGates } from '../gates';
import { createPanel, type PanelHandle } from '../host';
import type { Intent } from '../protocol';
import {
  buildMergePanelState,
  confirmMessageOf,
  confirmDisabledReason,
  busyOf,
  MERGE_MODE_FIELD_ID,
  MERGE_RANGE_FIELD_ID,
  MERGE_SOURCE_FIELD_ID,
  mergeArgsOf,
  fixedParamsOf,
  markStaleIfChanged,
  newMergeSession,
  previewDisabledReason,
  requestOfDraft,
  sourceUrlOfDraft,
  type MergeFixedParams,
  type MergePreviewData,
  type MergeSession,
} from '../mergeModel';

const PANEL_ID = 'merge';
const t = strings.mergePanel;

let panelContext: vscode.ExtensionContext | undefined;
let handle: PanelHandle | undefined;
let session: MergeSession | undefined;
let formRevision = 0;

/** activate 时注入宿主上下文（照属性面板的写法）。 */
export function setMergePanelContext(context: vscode.ExtensionContext): void {
  panelContext = context;
}

/** 「合并预览」命令入口：解析目标、检查目录与已纳管后打开面板。 */
export async function commandMergePreview(uri?: vscode.Uri): Promise<void> {
  const target = await resolveWorkingCopyTarget(uri, t.commandLabel, 'merge');
  if (!target || !panelContext) {
    return;
  }
  if (nodeKindOf(target.targetPath) !== 'dir') {
    void vscode.window.showInformationMessage(t.targetIsFile);
    return;
  }
  await openMergePanel(target);
}

/** 编程打开入口：给定的副本目标直接进入面板（供其他模块注入使用）。 */
export async function openMergePanel(target: WcTarget): Promise<void> {
  if (!panelContext) {
    throw new Error('合并面板尚未初始化');
  }
  const svnPath = readSvnPath();
  let identity: NodeIdentity;
  try {
    identity = await readNodeIdentity(svnPath, target.targetPath, identityRunOptions(target.wcRoot));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // 未纳管目标没有节点身份可读，提示后结束（不打开面板）：本地 svn info 对
    // 副本内的未纳管目录报 W155010 + E200009，对不在任何副本内的路径报 E155007。
    if (/\bE200009\b|\bW155010\b|\bE155007\b/.test(message)) {
      void vscode.window.showInformationMessage(t.targetNotVersioned);
    } else {
      void vscode.window.showWarningMessage(format(t.identityFailed, { message }));
    }
    return;
  }
  const targetRelPath = relative(target.wcRoot, target.targetPath).split(sep).join('/') || '.';
  await openSession(target.wcRoot, target.targetPath, targetRelPath, identity);
}

/** 测试辅助：重置模块级面板状态（真实宿主不需要）。 */
export function resetMergePanelForTest(): void {
  handle = undefined;
  session = undefined;
  panelContext = undefined;
  formRevision = 0;
}

/* ------------------------------ 面板会话 ------------------------------ */

/** 本地命令的基础运行选项（命令回显在调用点按需以 onExit/logCommand 注入）。 */
function runOptions(cwd: string): RunOptions {
  return {
    cwd,
    timeoutMs: readTimeoutMs(),
    onExit: (code: number) => logExitCode(code, 'merge'),
    ...decodingRunOptions('merge'),
  };
}

/** `svn info` 本地读取的回显选项：core 原语执行前回调真实 args（返回退出记录器）。 */
function identityRunOptions(cwd: string): RunOptions & {
  onLog: (args: string[], at: string | undefined) => ((exitCode: number) => void) | undefined;
} {
  return {
    ...runOptions(cwd),
    onLog: (args, at) => logCommand(readSvnPath(), args, at ?? cwd, 'merge'),
  };
}

/**
 * 来源读取与合并派发共用的运行选项：http/https/svn 注入凭据补录作用域
 * （file 等协议无 scope，不注入凭据框），补录重试命令行回显到 merge 频道。
 */
function remoteRunOptions(svnPath: string, url: string, signal: AbortSignal): RunOptions {
  const options: RunOptions = {
    timeoutMs: readTimeoutMs(),
    signal,
    ...decodingRunOptions('merge'),
    onCredentialRetry: (args) => logCommand(svnPath, args, undefined, 'merge'),
  };
  const scope = authScopeOfUrl(url);
  if (scope !== undefined) {
    options.authScope = scope;
    options.getCredentials = credentialProvider(scope, signal);
  }
  return options;
}

function pushRender(): void {
  if (!session || !handle) {
    return;
  }
  handle.update({ ...buildMergePanelState(session), formRevision }, handle.sessionId);
}

/** 以流程启动时捕获的局部会话/面板推帧：面板销毁后 update 空转吞掉。 */
function pushRenderFor(s: MergeSession, panel: PanelHandle): void {
  panel.update({ ...buildMergePanelState(s), formRevision }, panel.sessionId);
}

async function openSession(
  wcRoot: string,
  targetAbsPath: string,
  targetRelPath: string,
  identity: NodeIdentity,
): Promise<void> {
  if (!panelContext) {
    return;
  }
  const sameTarget = session?.wcRoot === wcRoot && session?.targetAbsPath === targetAbsPath;
  if (handle && sameTarget && session) {
    handle.reveal();
    // 同目标重入：非忙碌时重读身份刷新；忙碌时只 reveal。
    if (!busyOf(session)) {
      await reloadIdentity(handle.sessionId);
    }
    return;
  }
  if (handle && session) {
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
  session?.closeAbort.abort();
  session = newMergeSession({
    sessionId: '',
    wcRoot,
    targetAbsPath,
    targetRelPath,
    identity,
  });
  // 打开时同步同副本的写限制现状：其他操作未决时面板只读、只放行重读。
  session.restricted = getOperationRegistry().writeRestriction(wcRoot) !== undefined;
  handle ??= createPanel(
    PANEL_ID,
    {
      title: t.panelTitle,
      retainContextWhenHidden: false,
      gates: createMergePanelGates({ isReviewing: () => session?.phase === 'reviewing' }),
    },
    { onIntent, onViewReady, onDispose: onPanelDispose },
    panelContext,
  );
  // 会话代次与面板对齐：渲染状态按它校验归属，旧会话的帧不上屏。
  session.sessionId = handle.sessionId;
  pushRender();
}

/** webview 重建握手：视图输入序号从零重启，宿主确认序号同步归零并重推。 */
function onViewReady(): void {
  formRevision = 0;
  pushRender();
}

function onPanelDispose(): void {
  // 面板关闭即丢弃会话：合并尚未派发时，经取消信号终止在途的读取，确认
  // 流程在下一个检查点把记录按未派发结算；合并已派发的照常执行到结束，
  // 操作记录由登记机制管收口。
  session?.closeAbort.abort();
  session?.reviewAbort?.abort();
  handle = undefined;
  session = undefined;
}

/** 重新读取目标身份（保持草稿）：身份变化使旧预览失效，须重新预览。 */
async function reloadIdentity(sessionId: string): Promise<void> {
  const s = session;
  const panel = handle;
  if (!s || !panel) {
    return;
  }
  let identity: NodeIdentity;
  try {
    identity = await readNodeIdentity(readSvnPath(), s.targetAbsPath, identityRunOptions(s.wcRoot));
  } catch (err) {
    // 读取期间面板被关闭或目标已切换：旧会话的失败不再呈现，也不把输出频道抢到前台。
    if (session !== s || !handle || handle.sessionId !== sessionId) {
      return;
    }
    s.error = format(t.identityFailed, { message: err instanceof Error ? err.message : String(err) });
    pushRenderFor(s, panel);
    showOutput(false, 'merge');
    return;
  }
  if (session !== s || !handle || handle.sessionId !== sessionId) {
    return;
  }
  s.identity = identity;
  s.error = null;
  s.notice = null;
  s.restricted = getOperationRegistry().writeRestriction(s.wcRoot) !== undefined;
  if (s.preview) {
    s.preview.stale = true;
  }
  pushRenderFor(s, panel);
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
      if (busyOf(s)) {
        return;
      }
      await reloadIdentity(context.sessionId);
      return;
    case 'syncInput': {
      if (busyOf(s) || s.restricted) {
        return;
      }
      if (intent.inputRevision > formRevision) {
        formRevision = intent.inputRevision;
      }
      if (intent.fieldId === MERGE_SOURCE_FIELD_ID) {
        s.draftSource = intent.value;
        s.sourceError = null;
      } else if (intent.fieldId === MERGE_MODE_FIELD_ID) {
        if (intent.value === 'auto' || intent.value === 'range' || intent.value === 'revision') {
          s.draftMode = intent.value;
          s.rangeError = null;
        }
      } else if (intent.fieldId === MERGE_RANGE_FIELD_ID) {
        s.draftRange = intent.value;
        s.rangeError = null;
      }
      // 草稿偏离固定参数即预览失效（必须重新预览才能确认）。
      markStaleIfChanged(s);
      pushRender();
      return;
    }
    case 'mergePreview':
      await runPreview(context.sessionId);
      return;
    case 'mergeConfirm':
      await runConfirm(context.sessionId);
      return;
    case 'cancelMergeReview':
      // 只在复核阶段有效（放行表同谓词）；abort 后 dry-run 以取消错误结束。
      s.reviewAbort?.abort();
      return;
    case 'openMergeConflicts':
      await openMergeConflicts(s);
      return;
    case 'bannerAction':
      // 横幅按钮以 bannerAction 发送：受限横幅的「重新读取」等同直接重读
      // （动作名按 actionId 查同一张放行表）。
      if (intent.actionId === 'refresh') {
        await onIntent({ kind: 'refresh' }, context);
      }
      return;
    case 'dismissBanner':
      if (intent.bannerId === 'error') {
        s.error = null;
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

/* ------------------------------ 预览 ------------------------------ */

/**
 * 执行一次预览：先读来源节点核对 UUID 与种类并固定 peg revision，再以
 * 目标目录为工作目录跑 `--dry-run` 并解析输出。失败时保留上一次有效
 * 预览（若有），错误进横幅。
 */
async function runPreview(sessionId: string): Promise<void> {
  const s = session;
  if (!s || !handle || s.phase !== 'form' || s.restricted) {
    return;
  }
  if (previewDisabledReason(s) !== undefined) {
    return;
  }
  const panel = handle;
  const request = requestOfDraft(s);
  const sourceUrl = sourceUrlOfDraft(s);
  if (!request || !sourceUrl) {
    return;
  }
  const svnPath = readSvnPath();
  s.phase = 'previewing';
  s.error = null;
  s.notice = null;
  s.sourceError = null;
  s.rangeError = null;
  pushRenderFor(s, panel);

  // 第一次预览固定来源节点：UUID 与目标不同（跨仓库）或来源是文件直接拒绝。
  let info;
  try {
    info = await readSwitchTarget(svnPath, sourceUrl, remoteRunOptions(svnPath, sourceUrl, s.closeAbort.signal));
  } catch (err) {
    return settlePreviewError(s, panel, format(t.sourceReadFailed, { message: errorText(err) }));
  }
  // 读取期间面板被关闭或目标已切换：不再发起预览命令（它带凭据补录，没有
  // 凭据缓存时会在面板关闭后还弹补录框）。
  if (session !== s) {
    return;
  }
  if (info.repositoryUuid !== s.identity.repositoryUuid) {
    return settlePreviewError(s, panel, t.uuidMismatch);
  }
  if (info.kind !== 'dir') {
    return settlePreviewError(s, panel, t.sourceIsFile);
  }
  const fixed = fixedParamsOf(sourceUrl, info.revision, request);

  // 预览以目标目录为工作目录、目标写成 `.`：输出路径直接相对目标目录。
  const previewArgs = mergeArgsOf(fixed, true);
  let result;
  try {
    result = await runWithAuthRetry(svnPath, previewArgs, {
      ...runOptions(s.targetAbsPath),
      ...credentialOptions(fixed.sourceUrl, svnPath, s.closeAbort.signal),
      signal: s.closeAbort.signal,
      onExit: logCommand(svnPath, previewArgs, s.targetAbsPath, 'merge'),
    });
  } catch (err) {
    return settlePreviewError(s, panel, errorText(err));
  }
  if (result.exitCode !== 0) {
    // 命令级失败（跨仓库 E195012、无祖先关系或缺失子树 E195016 等）原样呈现。
    return settlePreviewError(s, panel, tailText(result.stderr.trim() || `svn merge 退出码 ${result.exitCode}`));
  }
  s.fixed = fixed;
  s.preview = { output: parseMergeOutput(result.stdout), stdout: sanitize(result.stdout), stale: false };
  s.result = null;
  s.phase = 'form';
  pushRenderFor(s, panel);
}

/** 预览失败收口：回到表单阶段，错误进横幅，保留旧预览。 */
function settlePreviewError(s: MergeSession, panel: PanelHandle, message: string): void {
  if (session !== s) {
    return;
  }
  s.phase = 'form';
  s.error = message;
  pushRenderFor(s, panel);
  showOutput(false, 'merge');
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 合并命令的凭据补录选项（预览/复核/执行按来源 URL 注入）。 */
function credentialOptions(sourceUrl: string, svnPath: string, signal: AbortSignal): RunOptions {
  const options: RunOptions = {};
  const scope = authScopeOfUrl(sourceUrl);
  if (scope !== undefined) {
    options.authScope = scope;
    options.getCredentials = credentialProvider(scope, signal);
    options.onCredentialRetry = (args) => logCommand(svnPath, args, undefined, 'merge');
  }
  return options;
}

/* ------------------------------ 确认与执行 ------------------------------ */

/**
 * 确认合并：模态确认 → 登记操作 → 同租约内重查目标身份并重跑
 * `--dry-run` 与原预览比较 → 一致才执行。
 *
 * 动作一经受理即置在途并计入忙碌，到流程结束才清除（取消确认、登记被拒、
 * 复核取消与复核不一致同样清除）：确认、登记与派发前现状捕获都在异步窗口
 * 里，这期间再次发起会被忙碌守卫拒绝。
 */
async function runConfirm(sessionId: string): Promise<void> {
  const s = session;
  if (!s || !handle || s.phase !== 'form' || s.restricted || s.actionPending) {
    return;
  }
  if (confirmDisabledReason(s) !== undefined || !s.fixed || !s.preview) {
    return;
  }
  const panel = handle;
  const fixed = s.fixed;
  const preview = s.preview;
  s.actionPending = true;
  pushRenderFor(s, panel);
  try {
    await dispatchConfirm(sessionId, s, panel, fixed, preview);
  } finally {
    // 面板关闭后旧会话不再推帧。
    if (session === s) {
      s.actionPending = false;
      pushRenderFor(s, panel);
    }
  }
}

/** 已受理的确认流程：模态确认、登记、复核与执行（在途标志由调用方维护）。 */
async function dispatchConfirm(
  sessionId: string,
  s: MergeSession,
  panel: PanelHandle,
  fixed: MergeFixedParams,
  preview: MergePreviewData,
): Promise<void> {
  const confirmed = await confirmModal(confirmMessageOf(s), t.confirmButton);
  if (!confirmed || session !== s) {
    return;
  }
  const operationId = await beginRecordedWrite({
    wcRoot: s.wcRoot,
    targetRelPath: s.targetRelPath,
    nodeKind: 'dir',
    kind: 'merge',
    mergeIntent: {
      targetRelPath: s.targetRelPath,
      sourceUrl: fixed.sourceUrl,
      sourcePegRevision: fixed.pegRevision,
      rangeArgs: fixed.rangeArgs,
      direction: fixed.direction,
    },
  });
  if (!operationId) {
    // 同资源被在途/受限操作拒绝：beginRecordedWrite 已提示，面板转只读
    // 并放行「重新读取」（writeLocked 行的放行规则）。
    s.restricted = true;
    pushRenderFor(s, panel);
    return;
  }
  const registry = getOperationRegistry();
  // 登记期间面板被关闭或目标已切换：记录按未派发结算，不再复核与执行。
  if (session !== s) {
    await registry.finalizeOperation(operationId, 'failed-unconfirmed');
    return;
  }

  // 取消控制器自登记成功起生效：派发前的现状捕获、身份重查与重跑预览共用
  // 同一个信号，复核期间取消或面板关闭时一并中止。
  const abort = new AbortController();
  s.reviewAbort = abort;
  const svnPath = readSvnPath();
  const settleUndispatched = async (): Promise<void> => {
    // 未派发结算：记录移除、租约释放，同副本的写入口恢复可用。
    await registry.finalizeOperation(operationId, 'failed-unconfirmed');
    s.reviewAbort = null;
    s.phase = 'form';
    s.restricted = registry.writeRestriction(s.wcRoot) !== undefined;
  };
  // 合并派发前发现面板已不在（关闭或目标已切换）或复核已被取消：未派发结算
  // 后结束流程。面板仍在说明是取消信号落在读取完成之后，与读取被中止同样
  // 提示；面板已不在时改的是旧会话，不再向它推帧。
  const settleAbandoned = async (): Promise<void> => {
    await settleUndispatched();
    if (session === s) {
      s.notice = t.canceledNotice;
      pushRenderFor(s, panel);
    }
  };

  // 派发前捕获目标范围现状（status 条目与 svn:mergeinfo），供执行后比较。
  const before = await captureReviewState(s, abort.signal);
  if (session !== s || abort.signal.aborted) {
    await settleAbandoned();
    return;
  }
  s.phase = 'reviewing';
  s.error = null;
  s.notice = null;
  pushRenderFor(s, panel);

  // 重查目标身份：目标目录被删除或改名时不再派发。读取与复核预览共用同一
  // 个取消信号，复核期间取消时一并中止。
  let current: NodeIdentity;
  try {
    current = await readNodeIdentity(svnPath, s.targetAbsPath, {
      ...identityRunOptions(s.wcRoot),
      signal: abort.signal,
    });
  } catch (err) {
    await settleUndispatched();
    // 取消（含面板关闭时的中断）按用户取消提示；其余错误原样呈现。
    if (err instanceof SvnError && err.code === 'CANCELLED') {
      s.notice = t.canceledNotice;
    } else {
      s.error = format(t.identityFailed, { message: errorText(err) });
      showOutput(false, 'merge');
    }
    pushRenderFor(s, panel);
    return;
  }
  // 取消信号落在读取完成之后：同样按未派发收口。
  if (session !== s || abort.signal.aborted) {
    await settleAbandoned();
    return;
  }
  if (current.url !== s.identity.url || current.repositoryUuid !== s.identity.repositoryUuid
    || current.kind !== s.identity.kind) {
    // 预览针对的是原目标：目标被切换或重定位到别处后不执行。以读到的现状
    // 刷新目标身份并使预览失效，重新预览后才能再确认。
    await settleUndispatched();
    s.identity = current;
    if (s.preview) {
      s.preview.stale = true;
    }
    s.error = t.targetMissingNow;
    pushRenderFor(s, panel);
    showOutput(false, 'merge');
    return;
  }

  // 重跑一次 --dry-run 与原预览比较；复核期间可取消。
  const rerunArgs = mergeArgsOf(fixed, true);
  let rerun;
  try {
    rerun = await runWithAuthRetry(svnPath, rerunArgs, {
      ...runOptions(s.targetAbsPath),
      ...credentialOptions(fixed.sourceUrl, svnPath, abort.signal),
      signal: abort.signal,
      onExit: logCommand(svnPath, rerunArgs, s.targetAbsPath, 'merge'),
    });
  } catch (err) {
    await settleUndispatched();
    // 取消（含面板关闭时的中断）按用户取消提示；其余错误原样呈现。
    if (err instanceof SvnError && err.code === 'CANCELLED') {
      s.notice = t.canceledNotice;
    } else {
      s.error = errorText(err);
      showOutput(false, 'merge');
    }
    pushRenderFor(s, panel);
    return;
  }
  if (session !== s || abort.signal.aborted) {
    await settleAbandoned();
    return;
  }
  const rerunOutput = parseMergeOutput(rerun.stdout);
  if (rerun.exitCode !== 0 || !sameMergePreview(preview.output, rerunOutput)) {
    await settleUndispatched();
    if (rerun.exitCode !== 0) {
      s.error = tailText(rerun.stderr.trim() || `svn merge 退出码 ${rerun.exitCode}`);
    } else {
      // 结构不一致：展示新预览并要求重新确认，不自动再次执行。
      s.preview = { output: rerunOutput, stdout: sanitize(rerun.stdout), stale: false };
      s.notice = t.mismatchNotice;
    }
    pushRenderFor(s, panel);
    showOutput(false, 'merge');
    return;
  }

  // 复核一致：使用同一组参数去掉 --dry-run 执行。
  s.phase = 'merging';
  pushRenderFor(s, panel);
  const args = mergeArgsOf(fixed, false);
  let executed;
  try {
    executed = await executeReviewedWrite(operationId, {
      run: () => runWithAuthRetry(svnPath, args, {
        ...runOptions(s.targetAbsPath),
        // 关闭面板时取消补录，已运行的写命令仍按其实际结果结算。
        ...credentialOptions(fixed.sourceUrl, svnPath, s.closeAbort.signal),
        leaseOperationId: operationId,
        onExit: logCommand(svnPath, args, s.targetAbsPath, 'merge'),
      }),
      succeeded: (result) => result.exitCode === 0,
      review: async () => {
        // 比较目标范围派发前后的 status 条目与 svn:mergeinfo；
        // 回读自身失败时无法判断是否生效，按已变化处理（结果未知）。
        const after = await captureReviewState(s);
        if (!before || !after) {
          return 'changed';
        }
        return before.signature === after.signature ? 'unchanged' : 'changed';
      },
      failure: (result) => new SvnError({
        message: tailText(result.stderr.trim() || `svn merge 退出码 ${result.exitCode}`),
        command: args,
        cwd: s.targetAbsPath,
        exitCode: result.exitCode,
        stderr: tailText(result.stderr),
        code: extractSvnErrorCodes(result.stderr)[0],
      }),
    });
  } catch (err) {
    s.phase = 'form';
    s.reviewAbort = null;
    s.restricted = registry.writeRestriction(s.wcRoot) !== undefined;
    s.error = errorText(err);
    pushRenderFor(s, panel);
    // 执行阶段面板已被关闭或目标已切换：失败由操作记录与输出频道承载，
    // 不再把频道抢到前台。
    if (session === s) {
      showOutput(false, 'merge');
    }
    return;
  }

  // 执行结束后回读核对：实际冲突与 svn:mergeinfo 以回读为准。
  s.reviewAbort = null;
  await settleExecuted(sessionId, s, panel, executed.stdout);
}

/**
 * 目标范围现状签名：status --xml 条目 + 实际 svn:mergeinfo 文本。任一步读取
 * 失败（含被取消）返回 undefined。
 */
async function captureReviewState(
  s: MergeSession,
  signal?: AbortSignal,
): Promise<{ signature: string } | undefined> {
  const svnPath = readSvnPath();
  try {
    const status = await runStatus(svnPath, s.targetRelPath, {
      cwd: s.wcRoot,
      timeoutMs: readTimeoutMs(),
      ignoreExternals: true,
      signal,
      ...decodingRunOptions('merge'),
    });
    const mergeinfo = await readMergeInfo(s, signal);
    return { signature: `${JSON.stringify(status.entries)}\u0000${mergeinfo}` };
  } catch {
    return undefined;
  }
}

/**
 * 读取目标范围的实际 svn:mergeinfo（无值为空串）。目标已纳管而子树没有该
 * 属性时 svn 退出码为 0、输出为空；不带 -R 的旧形态报 W200017，同样按空串
 * 处理。其余失败（超时、E200005、目标丢失）原样抛出，由调用方呈现。
 */
async function readMergeInfo(s: MergeSession, signal?: AbortSignal): Promise<string> {
  try {
    const result = await runOrThrow(readSvnPath(),
      ['propget', 'svn:mergeinfo', '-R', '--non-interactive', '--', escapePeg(s.targetRelPath)],
      { cwd: s.wcRoot, timeoutMs: readTimeoutMs(), signal, ...decodingRunOptions('merge') });
    return result.stdout.trim();
  } catch (err) {
    // 属性不存在是没有合并记录的常态，不是读取失败。
    if (err instanceof SvnError && /\bW200017\b/.test(err.stderr)) {
      return '';
    }
    throw err;
  }
}

/** 执行成功后的回读核对与结果展示；发现冲突给出处理入口。 */
async function settleExecuted(
  sessionId: string,
  s: MergeSession,
  panel: PanelHandle,
  executedStdout: string,
): Promise<void> {
  // 执行阶段面板被关闭：合并照常执行到结束、记录由登记机制结算，界面回读
  // 不再进行。
  if (session !== s) {
    return;
  }
  const svnPath = readSvnPath();
  let conflicts = 0;
  let mergeinfo = '';
  try {
    const status = await runStatus(svnPath, s.targetRelPath, {
      cwd: s.wcRoot,
      timeoutMs: readTimeoutMs(),
      ignoreExternals: true,
      onExit: (code) => logExitCode(code, 'merge'),
      ...decodingRunOptions('merge'),
    });
    conflicts = status.entries.filter(isConflictEntry).length;
    mergeinfo = await readMergeInfo(s);
  } catch (err) {
    // 回读失败不掩盖合并已执行的事实：提示回读失败，结果区不展示。
    s.phase = 'form';
    s.restricted = getOperationRegistry().writeRestriction(s.wcRoot) !== undefined;
    s.error = format(t.reviewedFailed, { message: errorText(err) });
    pushRenderFor(s, panel);
    showOutput(false, 'merge');
    return;
  }
  // 实际输出的各段范围取自实际 stdout 的解析；结论（冲突数、mergeinfo）以回读为准。
  const output = parseMergeOutput(executedStdout);
  s.result = { output, stdout: sanitize(executedStdout), conflicts, mergeinfo };
  s.phase = 'form';
  s.restricted = getOperationRegistry().writeRestriction(s.wcRoot) !== undefined;
  s.notice = format(t.mergedNotice, {
    changes: String(output.changes.length),
    conflicts: String(conflicts),
  });
  pushRenderFor(s, panel);
}

/**
 * 冲突交接：merge 来源携带来源 URL、合并方式与实际各段范围。合并刚产生的
 * 冲突可能被冲突面板对该作用域上次的扫描快照掩盖，交接要求重新扫描。
 */
async function openMergeConflicts(s: MergeSession): Promise<void> {
  if (!s.fixed || !s.result) {
    return;
  }
  await openConflictTarget({
    source: 'merge',
    wcRoot: s.wcRoot,
    scopeRelPath: s.targetRelPath,
    forceScan: true,
    context: {
      sourceUrl: s.fixed.sourceUrl,
      request: s.fixed.request,
      sections: s.result.output.sections,
    },
  });
}
