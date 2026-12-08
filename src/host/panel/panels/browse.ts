/**
 * P5 仓库浏览器控制器（M4 阶段 2 任务 2/4）：面板生命周期、意图分发与
 * 远端只读 IO 编排。状态机全部在 browseModel（纯模型）；本文件只做
 * 调度、IO、票据与资源清理。
 *
 * 只读边界：P5 只执行 info/list/propget/cat 读命令，
 * 不产生 SVN 写命令，不在工作副本产生本地文件；远端内容经
 * host/readonlyContent 的只读 provider 或受管临时资源打开。
 *
 * 读请求代次（阶段 1 host API）：
 * - 会话级：面板打开/切换目标/刷新根时 handle.beginReadRequest(入口 URL)
 *   重新取票据；任何回包先经 handle.isReadRequestCurrent(ticket) 校验，
 *   旧目标或根刷新前的回包一律丢弃；
 * - 节点级：模型为每个目录请求/详情 info/补全任务维护自增代次，回包
 *   必须与当前值一致——不同目录的请求互不取消，父目录刷新/折叠只会
 *   让其后代请求过期，兄弟目录回包照常生效；
 * - 远端命令一律 `--non-interactive`，认证经 authScope +
 *   credentialProvider 单飞协调器（同源并发只弹一次凭据框），凭据补录
 *   成功后重试原路径。
 */
import * as vscode from 'vscode';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowseOpenTarget } from '../../commands/browse';
import { openHistoryFromNode } from '../../commands/browse';
import { beginRecordedWrite, executeReviewedWrite } from '../../commands/reviewedWrite';
import { extractSvnErrorCodes, SvnError, classifyAuthFailure } from '../../../core/errors';
import {
  buildSvnmuccArgs,
  canDeleteNode,
  classifyRepoWriteFailure,
  classifyRepoWriteRejection,
  listTopLevelDirectories,
  parseSvnmuccReceipt,
} from '../../../core/repoWrite';
import { findSvnmuccPath } from '../../../core/svnmucc';
import { getOperationRegistry } from '../../../core/operations';
import {
  appendUrlSegment,
  readRemoteDirectory,
  readRemoteDirectoryNames,
  readRemoteNode,
} from '../../../core/remoteBrowse';
import { displayDecoded } from '../../../core/remoteInfo';
import { authScopeOfUrl, runOrThrow, type AuthScope, type RunOptions, type RunResult } from '../../../core/svnCli';
import { repoLockKey } from '../../../core/workspaceLock';
import { authRunOptions } from '../../auth';
import { readAllowEmptyCommitMessage, readSvnPath, readTimeoutMs } from '../../config';
import { format, strings } from '../../i18n';
import { decodingRunOptions, logCommand, logLine } from '../../output';
import { openRemoteContent } from '../../readonlyContent';
import {
  planM4SessionRestore,
  putM4ScopeSession,
  type M4SessionScope,
} from '../../sessionResults';
import {
  browseText,
  BrowseModel,
  BROWSE_TREE_ID,
  formatBytes,
  type BrowseBrowsableState,
  type BrowseDetailRequest,
  type BrowseMetadataTask,
} from '../browseModel';
import { createP5Gates } from '../gates';
import { createPanel, type PanelHandle, type ReadRequestTicket } from '../host';
import type { Intent } from '../protocol';
import type { PanelState } from '../state';
import { renderLazyNodeSlice } from '../view';

const PANEL_ID = 'browse';

interface BrowsePanelContext {
  extensionUri: vscode.Uri;
  subscriptions: vscode.Disposable[];
}

interface CapturedSession {
  handle: PanelHandle;
  model: BrowseModel;
  ticket: ReadRequestTicket;
}

let panelContext: BrowsePanelContext | undefined;
let handle: PanelHandle | undefined;
let model: BrowseModel | undefined;
let entryTarget: BrowseOpenTarget | undefined;
let sessionTicket: ReadRequestTicket | undefined;

/* ------------------------- 仓库写入会话（创建分支/标签与删除） ------------------------- */

/** 创建表单字段的稳定 ID（syncInput 的 fieldId；测试与渲染共用）。 */
export const BROWSER_BRANCH_FIELD_ACTION = 'browse-branch-action';
export const BROWSER_BRANCH_FIELD_NAME = 'browse-branch-name';
export const BROWSER_BRANCH_FIELD_PARENT = 'browse-branch-parent';
export const BROWSER_BRANCH_FIELD_CUSTOM_PARENT = 'browse-branch-custom-parent';
export const BROWSER_BRANCH_FIELD_MESSAGE = 'browse-branch-message';
const BRANCH_PREFLIGHT_NOTICE = 'browseBranchPreflight';
const DELETE_PREFLIGHT_NOTICE = 'browseDeletePreflight';

/** 目标父目录下拉的「手动输入」哨兵值（非一级子目录名）。 */
const BROWSER_PARENT_CUSTOM = '__custom__';

/** 创建分支/标签的表单草稿（控制器会话状态，模型只管浏览树）。 */
interface BranchDraft {
  /** 来源节点的树键（原始 URL）。 */
  sourceKey: string;
  action: 'branch' | 'tag';
  name: string;
  /** 一级子目录候选名或手动输入哨兵值。 */
  parentChoice: string;
  /** 手选父目录（`^/path` 或 `path`；仅哨兵值选中时生效）。 */
  customParent: string;
  message: string;
  /** 仓库根一级子目录候选（表单打开时读取）。 */
  parentCandidates: string[];
  nameError?: string;
  parentError?: string;
  messageError?: string;
}

/** 已通过校验并弹出确认框的创建请求（BASE 与来源快照在此定格）。 */
interface PendingCreate {
  confirmId: string;
  sourceUrl: string;
  sourceRevision: number;
  parentDir: string;
  name: string;
  targetUrl: string;
  message: string;
  baseRevision: number;
}

/** 已弹出确认框的删除请求（BASE 在此定格）。 */
interface PendingDelete {
  confirmId: string;
  nodeKey: string;
  targetUrl: string;
  repositoryRootUrl: string;
  repositoryUuid: string;
  baseRevision: number;
}

let branchDraft: BranchDraft | undefined;
let pendingCreate: PendingCreate | undefined;
let pendingDelete: PendingDelete | undefined;
/** svnmucc 在途：busy 帧拒绝重复写意图（放行表 busy 行不含写入口）。 */
let writeRunning = false;
/**
 * 写流程序号：面板关闭会把在途标志复位，之后重开的会话可能已置上自己的在途；
 * 旧流程收尾时只有序号仍是自己的才复位在途标志。
 */
let writeFlow = 0;
/** 确认框 ID 序号：每次重新请求确认都更换 id，视图才会在用户取消后再次展示。 */
let confirmSeq = 0;
/** 表单输入确认序号：视图只丢弃 formRevision 不小于其输入序号的本地输入。 */
let formRevision = 0;

/** 在途请求代次登记：节点目录读取、详情 info、元数据补全各一组。 */
const loadControllers = new Map<string, AbortController>();
const detailControllers = new Map<string, AbortController>();
const metadataControllers = new Map<string, AbortController>();
/** 入口 info 请求的取消句柄（刷新根/重试/关闭面板时终止）。 */
let rootController: AbortController | undefined;
let metadataPumpActive = false;
let pushTimer: NodeJS.Timeout | undefined;

/** activate 时注入宿主上下文（extensionUri / subscriptions）。 */
export function setBrowsePanelContext(context: BrowsePanelContext): void {
  panelContext = context;
}

/* ------------------------- 会话捕获与票据 ------------------------- */

function captureSession(): CapturedSession | undefined {
  if (handle === undefined || model === undefined || sessionTicket === undefined) {
    return undefined;
  }
  return { handle, model, ticket: sessionTicket };
}

/**
 * 会话是否仍然有效：面板未销毁、模型未被替换、读请求票据未被更新的
 * beginReadRequest 取代（打开新目标/切换目标/刷新根都会换票据）。
 */
function isSessionCurrent(captured: CapturedSession): boolean {
  return handle === captured.handle
    && model === captured.model
    && sessionTicket === captured.ticket
    && captured.handle.isReadRequestCurrent(captured.ticket);
}

/** 作用域键：入口 URL 规范化（去尾部斜杠）——同一入口重开命中同一项。 */
function browseScopeOf(url: string): M4SessionScope {
  const normalized = url.endsWith('/') ? url.slice(0, -1) : url;
  return { scopeKind: 'browse', targetKey: normalized };
}

/** 从 m4SessionStore 读取可浏览状态（P5 无任务/终态页，命中 browsable 层）。 */
function restoreStateFor(url: string): BrowseBrowsableState | undefined {
  const scope = browseScopeOf(url);
  const plan = planM4SessionRestore({ hasActiveTask: false, scope });
  if (plan.layer !== 'browsable') {
    return undefined;
  }
  const candidate = plan.browsable as Partial<BrowseBrowsableState> | null | undefined;
  if (candidate === null || candidate === undefined || typeof candidate !== 'object') {
    return undefined;
  }
  if (typeof candidate.entryUrl !== 'string' || candidate.snapshotRevision === undefined
    || typeof candidate.snapshotRevision !== 'number' || !Number.isFinite(candidate.snapshotRevision)) {
    return undefined;
  }
  const expandedPaths = Array.isArray(candidate.expandedPaths)
    ? candidate.expandedPaths.filter((path): path is string => typeof path === 'string')
    : [];
  const restore: BrowseBrowsableState = {
    entryUrl: url,
    snapshotRevision: candidate.snapshotRevision,
    expandedPaths,
  };
  if (typeof candidate.selectedPath === 'string') {
    restore.selectedPath = candidate.selectedPath;
  }
  return restore;
}

function persistBrowsable(): void {
  if (model === undefined) {
    return;
  }
  const browsable = model.browsableState();
  if (browsable === undefined) {
    return;
  }
  const scope = browseScopeOf(browsable.entryUrl);
  putM4ScopeSession(scope, { browsable }, { current: scope });
}

/* ------------------------- 推送 ------------------------- */

function push(): void {
  if (model === undefined || handle === undefined) {
    return;
  }
  const sessionId = handle.sessionId;
  const state = buildSessionPanelState();
  handle.update(state, sessionId);
  persistBrowsable();
}

/** 当前会话的完整渲染态：浏览模型状态 + 仓库写入会话叠加。 */
function buildSessionPanelState(): PanelState {
  const state = model!.buildPanelState(handle!.sessionId);
  state.formRevision = formRevision;
  applyWriteStateTo(state);
  return state;
}

/**
 * 把仓库写入会话叠加到浏览渲染态上（模型只管浏览树）：详情动作段追加
 * 创建/删除入口，草稿存在时追加表单段，待确认请求渲染面板内确认框，
 * 写入在途时置 busy 并给运行横幅。
 */
function applyWriteStateTo(state: PanelState): void {
  if (writeRunning) {
    state.busy = true;
    state.headerBadges = [
      ...(state.headerBadges ?? []),
      { text: browseText('writeRunningBadge'), warn: true },
    ];
    state.banners.push({
      id: 'browseWriteRunning',
      level: 'info',
      title: browseText('writeRunningTitle'),
      dismissable: false,
    });
  }
  if (state.detail !== undefined) {
    appendDetailWriteActions(state);
    if (branchDraft !== undefined) {
      appendBranchForm(state);
    }
  }
  if (pendingCreate !== undefined) {
    const pending = pendingCreate;
    state.confirmDialog = {
      id: pending.confirmId,
      title: browseText('branchConfirmTitle'),
      detail: [
        `${browseText('branchConfirmSourceUrl')}：${pending.sourceUrl}`,
        `${browseText('branchConfirmSourceRevision')}：r${pending.sourceRevision}`,
        `${browseText('branchConfirmParent')}：^/${pending.parentDir}`,
        `${browseText('branchConfirmTarget')}：${pending.targetUrl}`,
      ].join('\n'),
      level: 'warn',
      confirm: { id: 'confirmBrowserCreate', label: browseText('branchConfirmConfirm'), disabled: writeRunning },
      cancelLabel: browseText('branchConfirmCancel'),
      cancelFocusIntent: 'submitBrowserBranch',
    };
  } else if (pendingDelete !== undefined) {
    const pending = pendingDelete;
    state.confirmDialog = {
      id: pending.confirmId,
      title: browseText('deleteConfirmTitle'),
      detail: `${browseText('deleteConfirmUrl')}：${pending.targetUrl}`,
      level: 'warn',
      confirm: { id: 'confirmBrowserDelete', label: browseText('deleteConfirmConfirm'), disabled: writeRunning },
      cancelLabel: browseText('deleteConfirmCancel'),
      cancelFocusIntent: 'openBrowserDelete',
    };
  }
}

/** 选中节点的详情动作段追加仓库写入口（目录可创建；可删节点出现删除）。 */
function appendDetailWriteActions(state: PanelState): void {
  const selected = model?.selectedNode();
  if (selected === undefined) {
    return;
  }
  const actionsSection = [...state.detail!.sections]
    .reverse()
    .find((section): section is Extract<typeof section, { kind: 'actions' }> => section.kind === 'actions');
  if (actionsSection === undefined) {
    return;
  }
  if (selected.kind === 'dir') {
    actionsSection.actions.push({
      id: 'openBrowserBranchForm',
      label: browseText('createBranchAction'),
      payload: { 'node-id': selected.id },
      disabled: writeRunning,
    });
  }
  if (canDeleteNode(selected.ref.relativePath)) {
    actionsSection.actions.push({
      id: 'openBrowserDelete',
      label: browseText('deleteNodeAction'),
      payload: { 'node-id': selected.id },
      disabled: writeRunning,
    });
  }
}

/** 创建表单段（操作/新名称/目标父目录/自定义父目录/提交说明）。 */
function appendBranchForm(state: PanelState): void {
  const draft = branchDraft;
  if (draft === undefined) {
    return;
  }
  state.detail!.sections.push({
    kind: 'form',
    heading: browseText('branchFormHeading'),
    form: {
      id: 'browse-branch-form',
      busy: writeRunning,
      fields: [
        {
          id: BROWSER_BRANCH_FIELD_ACTION,
          label: browseText('branchActionLabel'),
          value: draft.action,
          type: 'select',
          options: [
            { value: 'branch', label: browseText('branchActionBranch') },
            { value: 'tag', label: browseText('branchActionTag') },
          ],
        },
        {
          id: BROWSER_BRANCH_FIELD_NAME,
          label: browseText('branchNameLabel'),
          value: draft.name,
          type: 'text',
          disabled: writeRunning,
          error: draft.nameError,
        },
        {
          id: BROWSER_BRANCH_FIELD_PARENT,
          label: browseText('branchParentLabel'),
          value: draft.parentChoice,
          type: 'select',
          disabled: writeRunning,
          options: [
            ...draft.parentCandidates.map((name) => ({ value: name, label: name })),
            { value: BROWSER_PARENT_CUSTOM, label: browseText('branchParentCustom') },
          ],
        },
        {
          id: BROWSER_BRANCH_FIELD_CUSTOM_PARENT,
          label: browseText('branchCustomParentLabel'),
          value: draft.customParent,
          type: 'text',
          disabled: writeRunning || draft.parentChoice !== BROWSER_PARENT_CUSTOM,
          placeholder: browseText('branchCustomParentPlaceholder'),
          error: draft.parentError,
        },
        {
          id: BROWSER_BRANCH_FIELD_MESSAGE,
          label: browseText('branchMessageLabel'),
          value: draft.message,
          type: 'textarea',
          disabled: writeRunning,
          placeholder: '',
          help: browseText('branchMessageHelp'),
          error: draft.messageError,
        },
      ],
    },
  });
  state.detail!.sections.push({
    kind: 'actions',
    actions: [
      { id: 'submitBrowserBranch', label: browseText('branchSubmit'), disabled: writeRunning },
      { id: 'cancelBrowserWrite', label: browseText('branchCancel'), disabled: writeRunning },
    ],
  });
}

function pushIfCurrent(captured: CapturedSession): void {
  if (isSessionCurrent(captured)) {
    push();
  }
}

/**
 * 面板与模型是否仍是流程启动时的那两个（不含读请求票据）：写流程进行中
 * 用户刷新根节点会更换票据，但草稿、待确认请求与树仍属于当前页面，流程
 * 的收尾（清草稿、复位在途后的推帧、刷新树）照常进行。
 */
function isSameView(captured: CapturedSession): boolean {
  return handle === captured.handle && model === captured.model;
}

function pushIfSameView(captured: CapturedSession): void {
  if (isSameView(captured)) {
    push();
  }
}

/** 元数据补全批量回包时合并推送（40ms 窗口），避免逐条 info 整帧重绘。 */
function schedulePush(): void {
  if (pushTimer !== undefined) {
    return;
  }
  pushTimer = setTimeout(() => {
    pushTimer = undefined;
    push();
  }, 40);
  pushTimer.unref?.();
}

/* ------------------------- 在途请求清理 ------------------------- */

function abortKey(key: string): void {
  const controller = loadControllers.get(key);
  if (controller !== undefined) {
    controller.abort();
    loadControllers.delete(key);
  }
}

function abortKeys(keys: readonly string[]): void {
  for (const key of keys) {
    abortKey(key);
  }
}

/** 删除后代/刷新时终止这些节点的元数据补全在途 info。 */
function cancelMetadataFor(keys: readonly string[]): void {
  if (model === undefined) {
    return;
  }
  for (const key of keys) {
    model.cancelMetadata(key);
    for (const [taskKey, controller] of [...metadataControllers]) {
      if (taskKey.startsWith(`${key}#`)) {
        controller.abort();
        metadataControllers.delete(taskKey);
      }
    }
  }
}

function cancelAllInflight(): void {
  rootController?.abort();
  rootController = undefined;
  for (const controller of loadControllers.values()) {
    controller.abort();
  }
  loadControllers.clear();
  for (const controller of detailControllers.values()) {
    controller.abort();
  }
  detailControllers.clear();
  for (const controller of metadataControllers.values()) {
    controller.abort();
  }
  metadataControllers.clear();
  metadataPumpActive = false;
  if (pushTimer !== undefined) {
    clearTimeout(pushTimer);
    pushTimer = undefined;
  }
}

/* ------------------------- 远端运行选项 ------------------------- */

/** 认证作用域：http/https/svn 可补录；file/svn+ssh 无 scope（不注入凭据框）。 */
function browseRunOptions(url: string): RunOptions {
  const svnPath = readSvnPath();
  const scope: AuthScope | undefined = authScopeOfUrl(url);
  return {
    timeoutMs: readTimeoutMs(),
    ...decodingRunOptions('browse'),
    ...authRunOptions(scope, undefined, 'browse'),
    onCredentialRetry: (args) => logCommand(svnPath, args, undefined, 'browse'),
  };
}

/* ------------------------- 打开面板 ------------------------- */

/** P5 打开器（命令层 setBrowsePanelOpener 注入的目标入口）。 */
export async function openBrowsePanel(target: BrowseOpenTarget): Promise<void> {
  if (panelContext === undefined) {
    logLine(strings.browse.panelNotReady, 'browse');
    void vscode.window.showInformationMessage(strings.browse.panelNotReady);
    return;
  }
  if (handle !== undefined) {
    // 同面板切换目标：P5 只读，busy 恒 false，不弹确认。
    const sessionId = handle.switchSession();
    if (sessionId === undefined) {
      void vscode.window.showInformationMessage(format(strings.panel.panelBusySwitchRejected, {
        target: target.url,
      }));
      return;
    }
  } else {
    handle = createPanel(
      PANEL_ID,
      { title: strings.output.titleBrowse, gates: createP5Gates() },
      { onIntent, onViewReady, onDispose: onPanelDispose },
      panelContext,
    );
  }
  await resetAndOpen(target);
}

async function resetAndOpen(target: BrowseOpenTarget): Promise<void> {
  if (handle === undefined) {
    return;
  }
  cancelAllInflight();
  // 切换目标即丢弃写会话草稿与待确认请求（目标键属于旧树）。
  branchDraft = undefined;
  pendingCreate = undefined;
  pendingDelete = undefined;
  entryTarget = target;
  const entryUrl = target.url;
  const restore = restoreStateFor(entryUrl);
  model = new BrowseModel();
  model.beginOpen(entryUrl, restore);
  sessionTicket = handle.beginReadRequest(entryUrl);
  push();
  const captured = captureSession();
  if (captured !== undefined) {
    await loadRootInfo(captured, entryUrl, restore);
  }
}

/**
 * 读取入口节点身份：重开恢复时先按旧浏览 revision 读；入口在旧 revision
 * 不存在（已删除/复制窗口未覆盖）时回落到当前 HEAD 重新读取。HEAD 读取
 * 得到的 snapshotRevision 固定为本次浏览 revision（用户刷新才更新）。
 */
async function loadRootInfo(
  captured: CapturedSession,
  url: string,
  restore: BrowseBrowsableState | undefined,
): Promise<void> {
  const svnPath = readSvnPath();
  const controller = new AbortController();
  rootController = controller;
  const runOptions: RunOptions = { ...browseRunOptions(url), signal: controller.signal };
  let result = restore !== undefined
    ? await readRemoteNode(svnPath, url, { ...runOptions, revision: restore.snapshotRevision })
    : await readRemoteNode(svnPath, url, runOptions);
  if (restore !== undefined && result.status === 'absent' && !controller.signal.aborted) {
    result = await readRemoteNode(svnPath, url, runOptions);
  }
  if (rootController === controller) {
    rootController = undefined;
  }
  if (!isSessionCurrent(captured)) {
    return;
  }
  if (result.status === 'present') {
    captured.model.applyRootInfo(result.node, result.sizeBytes);
    pushIfCurrent(captured);
    advanceRestoreAndContinue(captured);
    pumpLoads();
    return;
  }
  captured.model.failOpen(result.error);
  pushIfCurrent(captured);
}

/* ------------------------- 目录读取 ------------------------- */

/** 消费模型的待读目录队列（不同目录可并行；模型按节点代次归属回包）。 */
function pumpLoads(): void {
  const captured = captureSession();
  if (captured === undefined) {
    return;
  }
  for (const key of captured.model.takeLoadRequests()) {
    void runNodeLoad(captured, key);
  }
}

async function runNodeLoad(captured: CapturedSession, key: string): Promise<void> {
  if (!isSessionCurrent(captured)) {
    return;
  }
  const requestSeq = captured.model.beginNodeLoad(key);
  if (requestSeq === undefined) {
    return;
  }
  const node = captured.model.nodeByKey(key);
  const revision = captured.model.snapshotRevisionValue;
  if (node === undefined || revision === undefined) {
    return;
  }
  pushIfCurrent(captured);
  const controller = new AbortController();
  loadControllers.set(key, controller);
  const svnPath = readSvnPath();
  const runOptions: RunOptions = { ...browseRunOptions(node.ref.rawUrl), signal: controller.signal };
  try {
    // 第一段：无元数据名称列表（100k 条目亚秒级），拿精确总数。
    const names = await readRemoteDirectoryNames(svnPath, node.ref.rawUrl, { ...runOptions, revision });
    if (!isSessionCurrent(captured) || !captured.model.isNodeRequestCurrent(key, requestSeq)) {
      return;
    }
    switch (names.status) {
      case 'ready': {
        const branch = captured.model.completeNodeNames(key, requestSeq, names.listing);
        if (branch === 'stale') {
          return;
        }
        if (branch === 'done') {
          pushIfCurrent(captured);
          advanceRestoreAndContinue(captured);
          pumpMetadataIfNeeded();
          return;
        }
        // 不超过阈值：常规目录继续一次性读完整元数据（行为与既有验收一致）。
        const listing = await readRemoteDirectory(svnPath, node.ref.rawUrl, { ...runOptions, revision });
        if (!isSessionCurrent(captured) || !captured.model.isNodeRequestCurrent(key, requestSeq)) {
          return;
        }
        if (listing.status === 'ready') {
          captured.model.completeNodeListing(key, requestSeq, listing.listing);
        } else if (listing.status === 'tooLarge') {
          captured.model.completeNodeTooLarge(key, requestSeq, {
            reason: listing.reason,
            limit: listing.limit,
          });
        } else {
          captured.model.failNode(key, requestSeq, listing.error);
        }
        break;
      }
      case 'tooLarge':
        captured.model.completeNodeTooLarge(key, requestSeq, {
          reason: names.reason,
          limit: names.limit,
        });
        break;
      case 'notFound':
      case 'error':
        captured.model.failNode(key, requestSeq, names.error);
        break;
      default:
        break;
    }
    advanceRestoreAndContinue(captured);
  } catch (err) {
    if (isSessionCurrent(captured) && captured.model.isNodeRequestCurrent(key, requestSeq)) {
      captured.model.failNode(key, requestSeq, {
        kind: 'unknown',
        message: err instanceof Error ? err.message : String(err),
        codes: [],
      });
      pushIfCurrent(captured);
    }
  } finally {
    if (loadControllers.get(key) === controller) {
      loadControllers.delete(key);
    }
  }
}

/** 目录 ready 后推进重开恢复（展开链/选中路径）。 */
function advanceRestoreAndContinue(captured: CapturedSession): void {
  if (!isSessionCurrent(captured)) {
    return;
  }
  const progress = captured.model.advanceRestore();
  if (progress.detail !== undefined) {
    void runDetailInfo(captured, progress.detail);
  }
  pushIfCurrent(captured);
  pumpLoads();
}

/* ------------------------- 详情 info ------------------------- */

async function runDetailInfo(captured: CapturedSession, request: BrowseDetailRequest): Promise<void> {
  if (!isSessionCurrent(captured)) {
    return;
  }
  const node = captured.model.nodeByKey(request.nodeKey);
  const revision = captured.model.snapshotRevisionValue;
  if (node === undefined || revision === undefined) {
    return;
  }
  const previous = detailControllers.get(request.nodeKey);
  if (previous !== undefined) {
    previous.abort();
  }
  const controller = new AbortController();
  detailControllers.set(request.nodeKey, controller);
  try {
    const result = await readRemoteNode(readSvnPath(), node.ref.rawUrl, {
      ...browseRunOptions(node.ref.rawUrl),
      revision,
      signal: controller.signal,
    });
    if (!isSessionCurrent(captured) || !captured.model.isDetailRequestCurrent(request.nodeKey, request.detailSeq)) {
      return;
    }
    if (result.status === 'present') {
      captured.model.applyDetailInfo(request.nodeKey, request.detailSeq, result.sizeBytes !== undefined
        ? { ref: result.node, sizeBytes: result.sizeBytes }
        : { ref: result.node });
    } else {
      captured.model.applyDetailInfo(request.nodeKey, request.detailSeq, { error: result.error });
    }
    pushIfCurrent(captured);
  } finally {
    if (detailControllers.get(request.nodeKey) === controller) {
      detailControllers.delete(request.nodeKey);
    }
  }
}

/* ------------------------- 元数据补全 ------------------------- */

function pumpMetadataIfNeeded(): void {
  if (model !== undefined && model.hasMetadataWork()) {
    pumpMetadata();
  }
}

/**
 * 元数据补全泵：模型按并发上限发任务（单节点 info），批量完成后再次取
 * 任务直到队列清空。取消/刷新通过模型补全代次使在途回包过期。
 */
function pumpMetadata(): void {
  if (metadataPumpActive) {
    return;
  }
  const captured = captureSession();
  if (captured === undefined) {
    return;
  }
  const tasks = captured.model.metadataTasks();
  if (tasks.length === 0) {
    return;
  }
  metadataPumpActive = true;
  void runMetadataBatch(captured, tasks);
}

async function runMetadataBatch(captured: CapturedSession, tasks: BrowseMetadataTask[]): Promise<void> {
  await Promise.all(tasks.map((task) => runMetadataTask(captured, task)));
  metadataPumpActive = false;
  if (!isSessionCurrent(captured)) {
    return;
  }
  schedulePush();
  if (captured.model.hasMetadataWork()) {
    pumpMetadata();
  }
}

async function runMetadataTask(captured: CapturedSession, task: BrowseMetadataTask): Promise<void> {
  const revision = captured.model.snapshotRevisionValue;
  if (revision === undefined) {
    return;
  }
  const taskKey = `${task.nodeKey}#${task.entryIndex}`;
  const controller = new AbortController();
  metadataControllers.set(taskKey, controller);
  try {
    const result = await readRemoteNode(readSvnPath(), task.url, {
      ...browseRunOptions(task.url),
      revision,
      signal: controller.signal,
    });
    if (!isSessionCurrent(captured) || !captured.model.isMetadataTaskCurrent(task.nodeKey, task.metadataSeq)) {
      return;
    }
    if (result.status === 'present') {
      const meta = {
        lastChangedRevision: result.node.lastChangedRevision,
        ...(result.node.lastChangedAuthor !== undefined
          ? { lastChangedAuthor: result.node.lastChangedAuthor }
          : {}),
        ...(result.node.lastChangedDate !== undefined
          ? { lastChangedDate: result.node.lastChangedDate }
          : {}),
        ...(result.sizeBytes !== undefined ? { sizeBytes: result.sizeBytes } : {}),
      };
      captured.model.applyMetadata(task.nodeKey, task.entryIndex, task.metadataSeq, meta);
    } else {
      captured.model.applyMetadata(task.nodeKey, task.entryIndex, task.metadataSeq, {
        error: result.error,
      });
    }
  } finally {
    if (metadataControllers.get(taskKey) === controller) {
      metadataControllers.delete(taskKey);
    }
  }
}

function cancelMetadata(): void {
  if (model === undefined) {
    return;
  }
  const cancelled = model.cancelMetadata();
  for (const nodeKey of cancelled) {
    for (const [taskKey, controller] of [...metadataControllers]) {
      if (taskKey.startsWith(`${nodeKey}#`)) {
        controller.abort();
        metadataControllers.delete(taskKey);
      }
    }
  }
  metadataPumpActive = false;
  push();
}

/* ------------------------- 刷新 / 重试 ------------------------- */

async function reloadNode(captured: CapturedSession, key: string): Promise<void> {
  if (!isSessionCurrent(captured)) {
    return;
  }
  const result = captured.model.reloadNode(key);
  abortKey(key);
  abortKeys(result.removed);
  cancelMetadataFor(result.removed);
  pushIfCurrent(captured);
  switch (result.kind) {
    case 'root': {
      // 根刷新读取新的 HEAD：重新取会话票据，旧回包全部失效。
      const url = captured.model.rootUrlValue;
      sessionTicket = captured.handle.beginReadRequest(url);
      const next = captureSession();
      if (next !== undefined) {
        await loadRootInfo(next, url, undefined);
      }
      return;
    }
    case 'node':
      pumpLoads();
      pumpMetadataIfNeeded();
      return;
    case 'detail':
      if (result.detail !== undefined) {
        await runDetailInfo(captured, result.detail);
      }
      return;
    default:
      return;
  }
}

/** 根错误横幅/页脚刷新：重新读取入口 info（HEAD）并重载根目录。 */
async function retryRoot(captured: CapturedSession): Promise<void> {
  if (!isSessionCurrent(captured)) {
    return;
  }
  const url = captured.model.rootUrlValue;
  const rootKey = captured.model.rootKeyValue;
  cancelAllInflight();
  if (rootKey !== undefined) {
    captured.model.reloadNode(rootKey);
  } else {
    captured.model.beginOpen(url);
  }
  sessionTicket = captured.handle.beginReadRequest(url);
  push();
  const next = captureSession();
  if (next !== undefined) {
    await loadRootInfo(next, url, undefined);
  }
}

/* ------------------------- 节点动作 ------------------------- */

async function copyNodeUrl(captured: CapturedSession, key: string): Promise<void> {
  const node = captured.model.nodeByKey(key);
  if (node === undefined) {
    return;
  }
  const decodedUrl = displayDecoded(node.ref.rawUrl);
  try {
    await vscode.env.clipboard.writeText(decodedUrl);
    if (isSessionCurrent(captured)) {
      handle?.toast('info', format(browseText('copyUrlDone'), { url: decodedUrl }));
    }
    logLine(format(browseText('urlCopiedLog'), { url: decodedUrl }), 'browse');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logLine(format(strings.remoteInfo.copyFailed, { message }), 'browse');
    if (isSessionCurrent(captured)) {
      handle?.toast('error', format(strings.remoteInfo.copyFailed, { message }));
    }
  }
}

async function openNode(captured: CapturedSession, key: string): Promise<void> {
  const node = captured.model.nodeByKey(key);
  if (node === undefined || node.kind !== 'file') {
    return;
  }
  const meta = captured.model.entryMeta(key);
  const outcome = await openRemoteContent(readSvnPath(), node.ref, {
    ...browseRunOptions(node.ref.rawUrl),
    ...(meta.sizeBytes !== undefined ? { sizeBytes: meta.sizeBytes } : {}),
  });
  if (!isSessionCurrent(captured)) {
    return;
  }
  switch (outcome.status) {
    case 'openedText':
      return;
    case 'openedExternal':
      handle?.toast('info', outcome.reason === 'binary'
        ? strings.browse.binaryNotice
        : strings.browse.textTooLargeNotice);
      return;
    case 'externalOpenFailed':
      handle?.toast('error', format(strings.browse.openExternalFailed, { path: outcome.filePath }));
      return;
    case 'tooLarge':
      handle?.toast('error', format(browseText('openFileTooLarge'), {
        size: formatBytes(outcome.sizeBytes),
        limit: formatBytes(outcome.limitBytes),
      }));
      return;
    case 'special':
      // svn:special 符号链接的 cat 输出是 `link <target>` 原文：不进入内置
      // 文本预览，也不提供导出/外部打开；文案与快照面板 specialNotice 对齐。
      handle?.toast('info', strings.browse.specialNotice);
      return;
    case 'insufficientDisk':
      // core 只返回英文技术诊断；用户提示按状态映射 i18n，原文进输出频道。
      logLine(outcome.message, 'browse');
      handle?.toast('error', strings.browse.insufficientDisk);
      return;
    case 'notFound':
      captured.model.pushNotice('error', browseText('loadFailedTitle'), browseText('notFoundMessage'));
      pushIfCurrent(captured);
      return;
    default:
      captured.model.pushNotice('error', browseText('loadFailedTitle'), captured.model.errorTitle(outcome.error));
      pushIfCurrent(captured);
      return;
  }
}

async function handoffHistory(captured: CapturedSession, key: string): Promise<void> {
  const ref = captured.model.nodeRefOf(key);
  if (ref === undefined) {
    return;
  }
  await openHistoryFromNode(ref);
}

/* ------------------------- 仓库写入：创建分支 / 标签 ------------------------- */

/**
 * 开始一个写流程（定格 BASE 的远端读取、登记、派发与结算都算在内）：置在途
 * 并返回本次流程序号。在途期间视图处于 busy（运行横幅、表单与按钮禁用），
 * 各写入口据此拒绝重复发起。
 */
function beginWriteFlow(): number {
  writeRunning = true;
  writeFlow += 1;
  return writeFlow;
}

/** 结束序号为 flow 的写流程：只有序号仍是自己的才复位在途标志。 */
function endWriteFlow(flow: number): void {
  if (writeFlow === flow) {
    writeRunning = false;
  }
}

/** 表单输入同步：只接受创建草稿的字段（fieldId 前缀 browse-branch-）。 */
function applyBranchFormInput(
  captured: CapturedSession,
  intent: Extract<Intent, { kind: 'syncInput' }>,
): void {
  const draft = branchDraft;
  if (draft === undefined) {
    return;
  }
  switch (intent.fieldId) {
    case BROWSER_BRANCH_FIELD_ACTION:
      draft.action = intent.value === 'tag' ? 'tag' : 'branch';
      break;
    case BROWSER_BRANCH_FIELD_NAME:
      draft.name = intent.value;
      draft.nameError = undefined;
      break;
    case BROWSER_BRANCH_FIELD_PARENT:
      draft.parentChoice = intent.value;
      // 切离「自定义」后手选输入框已禁用、残留值用户看不到：一并清空，
      // 提交只用下拉选中的父目录。宿主改写了输入值：递增序号让渲染的
      // 空值盖过视图里未确认的旧手选路径。
      if (intent.value !== BROWSER_PARENT_CUSTOM) {
        draft.customParent = '';
        formRevision += 1;
      }
      break;
    case BROWSER_BRANCH_FIELD_CUSTOM_PARENT:
      draft.customParent = intent.value;
      draft.parentError = undefined;
      break;
    case BROWSER_BRANCH_FIELD_MESSAGE:
      draft.message = intent.value;
      draft.messageError = undefined;
      break;
    default:
      return;
  }
  // 输入序号防回退：宿主确认后递增 formRevision。
  if (intent.inputRevision >= 0) {
    formRevision = Math.max(formRevision, intent.inputRevision);
  }
  pushIfCurrent(captured);
}

/** svnmucc 定位；找不到时提示所需工具（浏览不受影响），返回 undefined。 */
function locateSvnmucc(): string | undefined {
  const svnmuccPath = findSvnmuccPath(readSvnPath());
  if (svnmuccPath === undefined) {
    handle?.toast('error', browseText('svnmuccMissingMessage'));
    return undefined;
  }
  return svnmuccPath;
}

/** 手选父目录归一：剥 `^/` 前缀与首尾斜杠，保留中段原始名称（不编码）。 */
function normalizeCustomParent(raw: string): string {
  let value = raw.trim();
  if (value.startsWith('^/')) {
    value = value.slice(2);
  } else if (value.startsWith('^')) {
    value = value.slice(1);
  }
  return value.replace(/^\/+/, '').replace(/\/+$/, '');
}

/**
 * 由父目录与名称拼目标仓库相对路径；URL 沿用浏览树既有的逐段编码规则
 * （名称整段 encodeURIComponent），不手拼未编码的中文或空格。
 */
function buildTargetUrl(repositoryRootUrl: string, parentDir: string, name: string): string {
  let url = repositoryRootUrl;
  for (const segment of [...parentDir.split('/'), name]) {
    if (segment === '') {
      continue;
    }
    url = appendUrlSegment(url, segment);
  }
  return url;
}

/** 解析当前生效的目标父目录：手选值优先，回落一级子目录候选。 */
function effectiveParentDir(draft: BranchDraft): string {
  const custom = normalizeCustomParent(draft.customParent);
  if (draft.parentChoice === BROWSER_PARENT_CUSTOM) {
    return custom;
  }
  return custom !== '' ? custom : draft.parentChoice;
}

/** 打开创建表单：定位工具、读取仓库根一级子目录候选后进入草稿态。 */
async function openBranchForm(captured: CapturedSession, key: string): Promise<void> {
  if (writeRunning) {
    return;
  }
  const node = captured.model.nodeByKey(key);
  const repositoryRootUrl = captured.model.repositoryRootUrlValue;
  const revision = captured.model.snapshotRevisionValue;
  if (node === undefined || node.kind !== 'dir' || repositoryRootUrl === undefined || revision === undefined) {
    return;
  }
  if (locateSvnmucc() === undefined) {
    return;
  }
  const svnPath = readSvnPath();
  // 读取父目录候选期间保持在职：读取挂起时再点「创建」（同一或另一目录）、
  // 请求删除或提交表单都不得进入第二个流程。
  const flow = beginWriteFlow();
  pushIfCurrent(captured);
  try {
    const candidates = await listTopLevelDirectories(svnPath, repositoryRootUrl, {
      ...browseRunOptions(repositoryRootUrl),
      revision,
    });
    if (!isSessionCurrent(captured)) {
      return;
    }
    if (candidates.status !== 'ready') {
      captured.model.pushNotice(
        'error',
        browseText('branchFormHeading'),
        browseText('writeFailedMessage', { message: candidates.error.message }),
        BRANCH_PREFLIGHT_NOTICE,
      );
      return;
    }
    captured.model.dismissNotice(BRANCH_PREFLIGHT_NOTICE);
    // 重开表单即重开草稿：切换来源节点时覆盖旧草稿（旧确认框若仍在，
    // 提交前的目标一致性复核会把不一致的确认撤回）。宿主重置了输入值：
    // 递增序号让空表单盖过视图里未确认的旧输入。
    formRevision += 1;
    branchDraft = {
      sourceKey: key,
      action: 'branch',
      name: '',
      parentChoice: candidates.directories[0] ?? BROWSER_PARENT_CUSTOM,
      customParent: '',
      message: '',
      parentCandidates: candidates.directories,
    };
  } finally {
    // 先复位在途再推送：新表单或读取失败提示都以非占用态呈现。
    endWriteFlow(flow);
    pushIfSameView(captured);
  }
}

/**
 * 提交表单：校验草稿、定格 BASE 与来源快照、预检目标不存在后弹确认框。
 * 确认框的「取消」只是视图关闭、不发意图，上一轮的待确认请求仍留在宿主：
 * 用户改完表单再次发起时以这一次为准（重新定格并换新的确认框 id），不被
 * 上一轮挡住。确认框显示期间视图是模态覆盖，不会收到重复提交。
 */
async function submitBranch(captured: CapturedSession): Promise<void> {
  const draft = branchDraft;
  if (draft === undefined || writeRunning) {
    return;
  }
  const node = captured.model.nodeByKey(draft.sourceKey);
  const repositoryRootUrl = captured.model.repositoryRootUrlValue;
  const sourceRevision = captured.model.snapshotRevisionValue;
  if (node === undefined || node.kind !== 'dir' || repositoryRootUrl === undefined || sourceRevision === undefined) {
    return;
  }
  const parentDir = effectiveParentDir(draft);
  const nameTrimmed = draft.name.trim();
  // 点号判定按去首尾空白后的名称：` .` 这类名称去掉空白后就是 `.`，不能原样创建。
  draft.nameError = nameTrimmed === ''
    ? browseText('nameRequiredMessage')
    : (nameTrimmed === '.' || nameTrimmed === '..' || nameTrimmed.includes('/')
      ? browseText('nameInvalidMessage')
      : undefined);
  draft.parentError = parentDir === ''
    ? browseText('parentRequiredMessage')
    : (parentDir.split('/').some((segment) => segment === '.' || segment === '..')
      ? browseText('parentInvalidMessage')
      : undefined);
  draft.messageError = draft.message === '' && !readAllowEmptyCommitMessage()
    ? browseText('messageRequiredMessage')
    : undefined;
  if (draft.nameError !== undefined || draft.parentError !== undefined || draft.messageError !== undefined) {
    pushIfCurrent(captured);
    return;
  }
  if (locateSvnmucc() === undefined) {
    return;
  }
  const targetUrl = buildTargetUrl(repositoryRootUrl, parentDir, draft.name);
  const svnPath = readSvnPath();
  const runOptions = browseRunOptions(repositoryRootUrl);
  // 定格 BASE 与目标预检的远端读取期间保持在职：读取挂起时再次提交或请求
  // 删除都不得进入第二个流程。
  const flow = beginWriteFlow();
  pushIfCurrent(captured);
  try {
    // BASE 取确认时仓库根 HEAD 的 revision（svnmucc -r 只接受数字）。
    const base = await readRemoteNode(svnPath, repositoryRootUrl, runOptions);
    if (!isSessionCurrent(captured)) {
      return;
    }
    if (base.status !== 'present') {
      captured.model.pushNotice(
        'error',
        browseText('branchFormHeading'),
        browseText('writeFailedMessage', { message: base.error.message }),
        BRANCH_PREFLIGHT_NOTICE,
      );
      return;
    }
    // 目标预检：提交前已存在直接提示，不进入确认。
    const target = await readRemoteNode(svnPath, targetUrl, { ...browseRunOptions(targetUrl), revision: base.node.snapshotRevision });
    if (!isSessionCurrent(captured)) {
      return;
    }
    if (target.status === 'present') {
      captured.model.dismissNotice(BRANCH_PREFLIGHT_NOTICE);
      handle?.toast('error', browseText('targetExistsMessage'));
      return;
    }
    if (target.status === 'error') {
      captured.model.pushNotice(
        'error',
        browseText('branchFormHeading'),
        browseText('writeFailedMessage', { message: target.error.message }),
        BRANCH_PREFLIGHT_NOTICE,
      );
      return;
    }
    captured.model.dismissNotice(BRANCH_PREFLIGHT_NOTICE);
    // 两类待确认互斥：新的创建请求撤回待确认的删除，确认框按最后一次请求显示。
    pendingDelete = undefined;
    pendingCreate = {
      confirmId: `browser-create-confirm-${++confirmSeq}`,
      sourceUrl: node.ref.rawUrl,
      sourceRevision,
      parentDir,
      name: draft.name,
      targetUrl,
      message: draft.message,
      baseRevision: base.node.snapshotRevision,
    };
  } finally {
    // 先复位在途再推送：新出现的确认框、提示或表单错误都以非占用态呈现。
    endWriteFlow(flow);
    pushIfSameView(captured);
  }
}

/**
 * 确认创建：向服务器提交前复核来源与目标范围，经登记与回读结算派发
 * svnmucc；成功后提示、清草稿并整树刷新（读新 HEAD）后选中新节点。
 */
async function runCreate(captured: CapturedSession): Promise<void> {
  const pending = pendingCreate;
  const draft = branchDraft;
  if (pending === undefined || draft === undefined || writeRunning) {
    return;
  }
  const repositoryUuid = captured.model.repositoryUuidValue;
  if (repositoryUuid === undefined) {
    return;
  }
  // 范围复核：来源节点仍在当前树、父目录与名称仍解析出同一目标。
  const node = captured.model.nodeByKey(draft.sourceKey);
  const repositoryRootUrl = captured.model.repositoryRootUrlValue;
  if (node === undefined || node.kind !== 'dir' || repositoryRootUrl !== node.ref.repositoryRootUrl
    || buildTargetUrl(repositoryRootUrl, effectiveParentDir(draft), draft.name) !== pending.targetUrl) {
    pendingCreate = undefined;
    handle?.toast('error', browseText('scopeChangedMessage'));
    pushIfCurrent(captured);
    return;
  }
  // 根刷新读到比定格的 BASE 更新的修订：树看到过的 HEAD 已超过 BASE，再按
  // 同一个 BASE 派发就是往过期基线上提交。快照修订不大于 BASE 时不能断定
  // 过期（BASE 是提交表单时另读的 HEAD，可能比树的新），照常派发。
  const snapshotRevision = captured.model.snapshotRevisionValue;
  if (snapshotRevision !== undefined && snapshotRevision > pending.baseRevision) {
    pendingCreate = undefined;
    handle?.toast('error', browseText('modifiedAfterConfirmMessage'));
    pushIfCurrent(captured);
    return;
  }
  const svnmuccPath = locateSvnmucc();
  if (svnmuccPath === undefined) {
    return;
  }
  // 从登记操作起保持在职，直到派发与结算结束。
  const flow = beginWriteFlow();
  pushIfCurrent(captured);
  try {
    const operationId = await beginRecordedWrite({
      wcRoot: repoLockKey(repositoryUuid),
      lockKey: repoLockKey(repositoryUuid),
      lockKeyKind: 'repo',
      targetRelPath: '.',
      nodeKind: 'dir',
      kind: 'repo-write',
      repoWriteIntent: {
        repositoryRootUrl,
        action: 'cp',
        sourceUrl: pending.sourceUrl,
        sourceRevision: pending.sourceRevision,
        targetUrl: pending.targetUrl,
        baseRevision: pending.baseRevision,
      },
    });
    if (operationId === undefined) {
      // 同仓库被在途/受限操作占用：beginRecordedWrite 已提示，撤回确认框。
      pendingCreate = undefined;
      return;
    }
    await dispatchRepoWrite(captured, {
      operationId,
      svnmuccPath,
      repositoryRootUrl,
      repositoryUuid,
      action: 'cp',
      sourceUrl: pending.sourceUrl,
      sourceRevision: pending.sourceRevision,
      targetUrl: pending.targetUrl,
      baseRevision: pending.baseRevision,
      message: pending.message,
      preExists: false,
      successPath: `^/${pending.parentDir}/${pending.name}`,
      afterSuccess: () => {
        pendingCreate = undefined;
        branchDraft = undefined;
        queueSelectRelativePath(`${pending.parentDir}/${pending.name}`);
      },
      afterRejected: () => {
        if (pendingCreate === pending) {
          pendingCreate = undefined;
        }
      },
    }, flow);
  } finally {
    endWriteFlow(flow);
    pushIfSameView(captured);
  }
}

/* ------------------------- 仓库写入：删除 ------------------------- */

/**
 * 请求删除：校验范围、定格 BASE、预检目标仍存在后弹确认框。与提交表单
 * 同理：确认框被视图取消后再次请求删除时以这一次为准，重新定格并换新的
 * 确认框 id。
 */
async function openDelete(captured: CapturedSession, key: string): Promise<void> {
  if (writeRunning) {
    return;
  }
  const node = captured.model.nodeByKey(key);
  if (node === undefined || !canDeleteNode(node.ref.relativePath)) {
    return;
  }
  if (locateSvnmucc() === undefined) {
    return;
  }
  const svnPath = readSvnPath();
  const repositoryRootUrl = node.ref.repositoryRootUrl;
  const runOptions = browseRunOptions(repositoryRootUrl);
  // 定格 BASE 与目标预检的远端读取期间保持在职（与提交表单同理）。
  const flow = beginWriteFlow();
  pushIfCurrent(captured);
  try {
    const base = await readRemoteNode(svnPath, repositoryRootUrl, runOptions);
    if (!isSessionCurrent(captured)) {
      return;
    }
    if (base.status !== 'present') {
      captured.model.pushNotice(
        'error',
        browseText('deleteConfirmTitle'),
        browseText('writeFailedMessage', { message: base.error.message }),
        DELETE_PREFLIGHT_NOTICE,
      );
      return;
    }
    const target = await readRemoteNode(svnPath, node.ref.rawUrl, { ...browseRunOptions(node.ref.rawUrl), revision: base.node.snapshotRevision });
    if (!isSessionCurrent(captured)) {
      return;
    }
    if (target.status !== 'present') {
      handle?.toast('error', browseText('notFoundMessage'));
      return;
    }
    captured.model.dismissNotice(DELETE_PREFLIGHT_NOTICE);
    // 两类待确认互斥：新的删除请求撤回待确认的创建，确认框按最后一次请求显示。
    pendingCreate = undefined;
    pendingDelete = {
      confirmId: `browser-delete-confirm-${++confirmSeq}`,
      nodeKey: key,
      targetUrl: node.ref.rawUrl,
      repositoryRootUrl: node.ref.repositoryRootUrl,
      repositoryUuid: node.ref.repositoryUuid,
      baseRevision: base.node.snapshotRevision,
    };
  } finally {
    endWriteFlow(flow);
    pushIfSameView(captured);
  }
}

/** 确认删除：复核待删节点仍符合确认范围后派发 svnmucc rm 并按回读结算。 */
async function runDelete(captured: CapturedSession): Promise<void> {
  const pending = pendingDelete;
  if (pending === undefined || writeRunning) {
    return;
  }
  // 范围复核：待删节点仍在当前树、仍在可删范围、身份与确认时一致。
  const node = captured.model.nodeByKey(pending.nodeKey);
  if (node === undefined || !canDeleteNode(node.ref.relativePath)
    || node.ref.repositoryRootUrl !== pending.repositoryRootUrl
    || node.ref.repositoryUuid !== pending.repositoryUuid
    || node.ref.rawUrl !== pending.targetUrl) {
    pendingDelete = undefined;
    handle?.toast('error', browseText('scopeChangedMessage'));
    pushIfCurrent(captured);
    return;
  }
  // 与确认创建同一条规则：树的快照修订已超过定格的 BASE 时不派发。
  const snapshotRevision = captured.model.snapshotRevisionValue;
  if (snapshotRevision !== undefined && snapshotRevision > pending.baseRevision) {
    pendingDelete = undefined;
    handle?.toast('error', browseText('modifiedAfterConfirmMessage'));
    pushIfCurrent(captured);
    return;
  }
  const svnmuccPath = locateSvnmucc();
  if (svnmuccPath === undefined) {
    return;
  }
  // 从登记操作起保持在职，直到派发与结算结束。
  const flow = beginWriteFlow();
  pushIfCurrent(captured);
  try {
    const operationId = await beginRecordedWrite({
      wcRoot: repoLockKey(pending.repositoryUuid),
      lockKey: repoLockKey(pending.repositoryUuid),
      lockKeyKind: 'repo',
      targetRelPath: '.',
      nodeKind: 'dir',
      kind: 'repo-write',
      repoWriteIntent: {
        repositoryRootUrl: pending.repositoryRootUrl,
        action: 'rm',
        targetUrl: pending.targetUrl,
        baseRevision: pending.baseRevision,
      },
    });
    if (operationId === undefined) {
      pendingDelete = undefined;
      return;
    }
    const parentRelativePath = node.ref.relativePath.includes('/')
      ? node.ref.relativePath.slice(0, node.ref.relativePath.lastIndexOf('/'))
      : '';
    await dispatchRepoWrite(captured, {
      operationId,
      svnmuccPath,
      repositoryRootUrl: pending.repositoryRootUrl,
      repositoryUuid: pending.repositoryUuid,
      action: 'rm',
      targetUrl: pending.targetUrl,
      baseRevision: pending.baseRevision,
      // 删除没有说明输入：经 --file 传固定产品文案（svnmucc 没有 --file
      // 与 -m 时会因无说明拒绝派发）。
      message: format(browseText('deleteDefaultMessage'), { path: `^/${node.ref.relativePath}` }),
      preExists: true,
      successPath: `^/${node.ref.relativePath}`,
      afterSuccess: () => {
        pendingDelete = undefined;
        queueSelectRelativePath(parentRelativePath);
      },
      afterRejected: () => {
        if (pendingDelete === pending) {
          pendingDelete = undefined;
        }
      },
    }, flow);
  } finally {
    endWriteFlow(flow);
    pushIfSameView(captured);
  }
}

/* ------------------------- 仓库写入：派发与结算 ------------------------- */

/** 一次仓库写派发的固定输入（创建与删除共用）。 */
interface RepoWriteDispatch {
  operationId: string;
  svnmuccPath: string;
  repositoryRootUrl: string;
  repositoryUuid: string;
  action: 'cp' | 'rm';
  sourceUrl?: string;
  sourceRevision?: number;
  targetUrl: string;
  baseRevision: number;
  message: string;
  /** 派发前目标的存在性（创建=false、删除=true），回读结算的比较基线。 */
  preExists: boolean;
  /** 成功提示与树定位用的展示路径（`^/…`）。 */
  successPath: string;
  /** 结算成功后的会话清理（清草稿/确认框并登记树定位路径）。 */
  afterSuccess: () => void;
  /**
   * 服务端以「请求的前提已不成立」拒绝后的会话清理：撤回本次派发对应的
   * 待确认请求。只在与当前待确认请求是同一个对象时才清，避免误清写入期间
   * 重新发起的另一份请求。
   */
  afterRejected: () => void;
}

/**
 * 把仓库相对路径换算成相对浏览根的路径（与模型的恢复推进同口径）。
 * 浏览根的相对路径取模型保留的根身份，不查节点表：写入期间用户刷新过根时
 * 树是空的，查不到会按仓库根口径登记，浏览根是子目录时定位就错了。
 * 目标既不是浏览根、也不在浏览根的子树内时没有可定位的节点：不登记，
 * 否则残留的待选中路径会在之后的目录读取完成时选中浏览根下同相对
 * 路径的无关节点。
 */
function queueSelectRelativePath(repositoryRelativePath: string): void {
  const rootPath = model?.rootRelativePathValue ?? '';
  let path = repositoryRelativePath;
  if (rootPath !== '') {
    if (path === rootPath) {
      path = '';
    } else if (path.startsWith(`${rootPath}/`)) {
      path = path.slice(rootPath.length + 1);
    } else {
      return;
    }
  }
  model?.queueSelectPath(path);
}

/**
 * 派发 svnmucc 并按回读结算：
 * - 说明经私有 UTF-8 临时文件以 `--file` 传入（空说明写空文件），不进 argv；
 * - `run` 捕获带退出码的 SvnError 转成结果返回，让命令级失败走回读路径，
 *   而不是以异常形式进入 executeReviewedWrite 的 catch（那里会把带退出码
 *   的失败转成结果未知）；
 * - 回读：派发前后目标存在性相同为未生效（记录移除），其余按结果未知；
 * - 命令交给 executeReviewedWrite 之前（建临时目录、写说明文件、拼参数）
 *   抛错时命令根本没有发出：已登记的操作在这里按未生效结算，否则它一直
 *   占着同仓库的写入口；
 * - 成功后提示并整树刷新（读新 HEAD），失败按错误码归类提示。
 *
 * 在途标志由发起流程的入口管理（flow 是它的流程序号）：派发成功或失败时
 * 复位，入口的 finally 兜底。
 */
async function dispatchRepoWrite(
  captured: CapturedSession,
  dispatch: RepoWriteDispatch,
  flow: number,
): Promise<void> {
  let tempDir: string | undefined;
  // 命令是否已交给 executeReviewedWrite：之后的成败都由它结算，这里不再动记录
  // （对「结果未知」的记录再结算一次会错误地解除写入限制）。
  let handedToSettlement = false;
  try {
    tempDir = mkdtempSync(join(tmpdir(), 'svn-anywhere-repowrite-'));
    const messageFile = join(tempDir, 'message.txt');
    writeFileSync(messageFile, dispatch.message, { encoding: 'utf8', mode: 0o600 });
    const args = buildSvnmuccArgs({
      messageFile,
      baseRevision: dispatch.baseRevision,
      action: dispatch.action,
      ...(dispatch.action === 'cp'
        ? { source: { revision: dispatch.sourceRevision ?? 0, url: dispatch.sourceUrl ?? '' } }
        : {}),
      target: dispatch.targetUrl,
    });
    const scope: AuthScope | undefined = authScopeOfUrl(dispatch.targetUrl);
    const runOptions: RunOptions = {
      leaseOperationId: dispatch.operationId,
      timeoutMs: readTimeoutMs(),
      ...decodingRunOptions('browse'),
      ...authRunOptions(scope, undefined, 'browse'),
      // 实际使用的 svnmucc 路径随命令回显写入浏览频道；说明只在文件里。
      onExit: logCommand(dispatch.svnmuccPath, args, undefined, 'browse'),
      ...(scope !== undefined
        ? { onCredentialRetry: (retryArgs) => logCommand(dispatch.svnmuccPath, retryArgs, undefined, 'browse') }
        : {}),
    };
    let revisionFromReceipt: number | undefined;
    handedToSettlement = true;
    const result = await executeReviewedWrite<RunResult>(dispatch.operationId, {
      run: async () => {
        try {
          return await runOrThrow(dispatch.svnmuccPath, args, runOptions);
        } catch (err) {
          if (err instanceof SvnError && typeof err.exitCode === 'number') {
            // 命令级失败按结果返回，结算走回读路径。
            return { exitCode: err.exitCode, stdout: '', stderr: err.stderr };
          }
          throw err;
        }
      },
      succeeded: (result) => result.exitCode === 0,
      review: async (result) => {
        // 服务端明确拒绝（认证、权限、目标已存在、基线过期等）时提交不可能生效：
        // 直接按未生效结算，跳过远端回读。没有凭据缓存时回读只会再次认证失败，
        // 目标被他人改动时回读还会把它误判成已变化，两者都会错误地转入未知。
        if (classifyRepoWriteRejection(`${result.stderr}\n${result.stdout}`, scope?.scheme) !== undefined) {
          return 'unchanged';
        }
        const after = await readRemoteNode(readSvnPath(), dispatch.targetUrl, browseRunOptions(dispatch.targetUrl));
        // 派发前后存在性相同 = 本次写入未生效；读取失败按结果未知保守处理。
        if (after.status === 'present') {
          return dispatch.preExists ? 'unchanged' : 'changed';
        }
        if (after.status === 'absent') {
          return dispatch.preExists ? 'changed' : 'unchanged';
        }
        return 'changed';
      },
      failure: (result) => new SvnError({
        message: result.stderr.trim() || `svnmucc 退出码 ${result.exitCode}`,
        command: args,
        exitCode: result.exitCode,
        stderr: result.stderr,
        code: extractSvnErrorCodes(result.stderr)[0],
      }),
    });
    // 退出码 0：回执解析修订号用于提示；解析不出不阻断成功结算。
    revisionFromReceipt = parseSvnmuccReceipt(result.stdout);
    const sameView = isSameView(captured);
    if (sameView) {
      dispatch.afterSuccess();
    }
    endWriteFlow(flow);
    const noticeKey: 'createdNotice' | 'deletedNotice' | 'createdWithoutReceiptMessage' | 'deletedWithoutReceiptMessage' =
      dispatch.preExists
        ? (revisionFromReceipt === undefined ? 'deletedWithoutReceiptMessage' : 'deletedNotice')
        : (revisionFromReceipt === undefined ? 'createdWithoutReceiptMessage' : 'createdNotice');
    handle?.toast('info', format(browseText(noticeKey), {
      path: dispatch.successPath,
      revision: String(revisionFromReceipt ?? ''),
    }));
    if (!sameView) {
      // 写入期间面板已切换目标或关闭后重开：旧会话的草稿、待确认请求与树
      // 不属于当前页面，只保留结果提示，不做会话清理与树刷新。
      return;
    }
    // 写入期间用户刷新过根节点时读请求票据已更换：按当前会话刷新树，
    // 启动流程时的那张票据下的读取不会生效。走重读入口：取消全部在途
    // 读取后重新读 HEAD，不依赖树里还有根节点——用户那次根刷新若在提交
    // 生效前发出且仍在途，树已被清空，按节点刷新会落空。
    const current = captureSession();
    if (current !== undefined) {
      await retryRoot(current);
    }
  } catch (err) {
    endWriteFlow(flow);
    reportRepoWriteFailure(captured, dispatch, err);
    if (!handedToSettlement) {
      // 命令还没有交给结算入口：目标不可能被改动，按未生效结算。
      await getOperationRegistry().finalizeOperation(dispatch.operationId, 'failed-unconfirmed');
    }
  } finally {
    if (tempDir !== undefined) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

/** 按归类提示写失败：错误码与协议化权限拒绝分别给出对应文案。 */
function reportRepoWriteFailure(captured: CapturedSession, dispatch: RepoWriteDispatch, err: unknown): void {
  const stderr = err instanceof SvnError ? err.stderr : '';
  const message = err instanceof Error ? err.message : String(err);
  const text = `${stderr}\n${message}`;
  const scheme = authScopeOfUrl(dispatch.targetUrl)?.scheme;
  const permissionDenied = err instanceof SvnError && classifyAuthFailure(stderr, scheme) === 'permission';
  const failure = classifyRepoWriteFailure(text);
  let toast: string;
  if (permissionDenied) {
    // 权限拒绝不弹凭据框（执行层已区分），按无权限提示。
    toast = browseText('permissionDeniedMessage');
  } else {
    switch (failure) {
      case 'targetExists':
        toast = browseText('targetExistsMessage');
        break;
      case 'modifiedAfterConfirm':
        toast = browseText('modifiedAfterConfirmMessage');
        break;
      case 'stateChanged':
        toast = browseText('stateChangedMessage');
        break;
      case 'notFound':
        // 来源或目标不存在：原样呈现。
        toast = browseText('writeFailedMessage', { message: (stderr.trim() || message) });
        break;
      default:
        toast = browseText('writeFailedMessage', { message: (stderr.trim() || message) });
        break;
    }
  }
  // 目标已存在、基线过期、目标状态已变化、目标不存在：请求的前提已不成立，
  // 留着确认框再按一次只会拿同一个过期 BASE 反复失败，撤回它（随末尾的
  // 推帧消失）。认证、权限与连接类失败不说明前提变了，确认框保留供重试。
  if (!permissionDenied && failure !== 'other') {
    dispatch.afterRejected();
  }
  handle?.toast('error', toast);
  // 票据更换不影响：在途标志已复位，同一页面的视图要跟上。
  pushIfSameView(captured);
}

/* ------------------------- 意图分发 ------------------------- */

async function onIntent(intent: Intent, context: { sessionId: string; busy: boolean }): Promise<void> {
  if (handle === undefined || handle.sessionId !== context.sessionId) {
    return;
  }
  const captured = captureSession();
  if (captured === undefined) {
    return;
  }
  switch (intent.kind) {
    case 'toggleBrowserNode': {
      const node = captured.model.nodeById(intent.nodeId);
      if (node === undefined) {
        return;
      }
      const result = captured.model.toggleNode(node.key);
      if (result.action === 'collapse') {
        abortKey(node.key);
        abortKeys(result.removed);
        cancelMetadataFor(result.removed);
      }
      if (result.needLoad) {
        pumpLoads();
      } else if (captured.model.hasMetadataWork()) {
        pumpMetadata();
      }
      pushIfCurrent(captured);
      return;
    }
    case 'selectBrowserNode': {
      const node = captured.model.nodeById(intent.nodeId);
      if (node === undefined) {
        return;
      }
      const result = captured.model.selectNode(node.key);
      if (result.detail !== undefined) {
        void runDetailInfo(captured, result.detail);
      }
      pushIfCurrent(captured);
      return;
    }
    case 'retryBrowserNode': {
      const node = captured.model.nodeById(intent.nodeId);
      if (node === undefined) {
        return;
      }
      await reloadNode(captured, node.key);
      return;
    }
    case 'refreshBrowserNode': {
      const node = captured.model.nodeById(intent.nodeId);
      if (node === undefined) {
        return;
      }
      const dir = node.dir;
      if (node.kind === 'dir' && dir !== undefined
        && (dir.metadata === 'pending' || dir.metadata === 'filling')) {
        // 行内「取消补全」复用 refreshBrowserNode 意图承载取消语义（协议
        // 无专用意图）：只取消该目录的补全任务，保留已补全条目，不重读。
        cancelMetadataFor([node.key]);
        pushIfCurrent(captured);
        return;
      }
      await reloadNode(captured, node.key);
      return;
    }
    case 'loadMoreBrowserNode': {
      const node = captured.model.nodeById(intent.nodeId);
      if (node === undefined) {
        return;
      }
      const previousVisible = node.dir?.visible ?? 0;
      const result = captured.model.loadMore(node.key);
      if (result.added > 0) {
        // 增量通道（冻结条款）：只发送本次新增的 ≤40 行
        // 片段，按 `treeId:nodeId` 定位目标节点的 .tree-node-children
        // 容器，不重复发送整棵树；附带的完整快照只更新宿主意图校验与
        // 视图重建重推依据，不触发整帧渲染。行内已读取计数等随下一次
        // 整段 render（选中/展开/补全回包）同步。
        const snapshot = buildSessionPanelState();
        const rows = captured.model.buildNodeSlice(node.key, previousVisible, result.added);
        if (rows.length > 0) {
          const html = renderLazyNodeSlice(snapshot, rows, BROWSE_TREE_ID);
          captured.handle.appendTreeNodes(`${BROWSE_TREE_ID}:${node.id}`, html, snapshot);
        }
      }
      pumpMetadataIfNeeded();
      return;
    }
    case 'copyBrowserNodeUrl': {
      const node = captured.model.nodeById(intent.nodeId);
      if (node !== undefined) {
        await copyNodeUrl(captured, node.key);
      }
      return;
    }
    case 'openRemoteNode': {
      const node = captured.model.nodeById(intent.nodeId);
      if (node !== undefined) {
        await openNode(captured, node.key);
      }
      return;
    }
    case 'openHistoryFromBrowser': {
      const node = captured.model.nodeById(intent.nodeId);
      if (node !== undefined) {
        await handoffHistory(captured, node.key);
      }
      return;
    }
    /* ---------------- 仓库写入（创建分支/标签与删除） ---------------- */
    case 'openBrowserBranchForm': {
      const node = captured.model.nodeById(intent.nodeId);
      if (node !== undefined) {
        await openBranchForm(captured, node.key);
      }
      return;
    }
    case 'syncInput': {
      applyBranchFormInput(captured, intent);
      return;
    }
    case 'submitBrowserBranch':
      await submitBranch(captured);
      return;
    case 'confirmBrowserCreate':
      await runCreate(captured);
      return;
    case 'openBrowserDelete': {
      const node = captured.model.nodeById(intent.nodeId);
      if (node !== undefined) {
        await openDelete(captured, node.key);
      }
      return;
    }
    case 'confirmBrowserDelete':
      await runDelete(captured);
      return;
    case 'cancelBrowserWrite': {
      // 取消草稿是纯会话动作（不发 SVN 命令），占用态放行。创建草稿与两
      // 种待确认请求一并撤去：删除确认没有自己的取消意图，确认框被视图
      // 取消后只能经这里清掉。宿主重置了表单输入：递增序号，重开的空表单
      // 才能盖过视图里未确认的旧输入。
      formRevision += 1;
      branchDraft = undefined;
      pendingCreate = undefined;
      pendingDelete = undefined;
      pushIfCurrent(captured);
      return;
    }
    case 'bannerAction': {
      if (intent.actionId === 'cancelBrowserMetadata') {
        cancelMetadata();
        return;
      }
      if (intent.actionId === 'retryBrowseRoot') {
        await retryRoot(captured);
        return;
      }
      return;
    }
    case 'dismissBanner': {
      if (intent.bannerId === 'browseTooLargeNode') {
        captured.model.clearLimitNotice();
      } else {
        captured.model.dismissNotice(intent.bannerId);
      }
      pushIfCurrent(captured);
      return;
    }
    case 'refresh': {
      // 页脚默认“刷新”按钮的兼容入口：等价于根刷新。
      await retryRoot(captured);
      return;
    }
    case 'closePanel': {
      handle?.dispose();
      return;
    }
    default:
      return;
  }
}

function onViewReady(): void {
  // 视图重建握手：视图输入序号从零重启，宿主确认序号同步归零，
  // 避免旧的大 formRevision 把新视图的待确认输入误判为已确认。
  formRevision = 0;
  push();
}

function onPanelDispose(): void {
  cancelAllInflight();
  handle = undefined;
  model = undefined;
  entryTarget = undefined;
  sessionTicket = undefined;
  // 面板关闭即丢弃写会话草稿与待确认请求（重开从树现状重新发起）。
  branchDraft = undefined;
  pendingCreate = undefined;
  pendingDelete = undefined;
  writeRunning = false;
}

/* ------------------------- 测试辅助 ------------------------- */

/** 当前会话快照（测试断言用；真实宿主不需要）。 */
export function browseSessionSnapshot(): {
  entryUrl?: string;
  rootUrl?: string;
  snapshotRevision?: number;
  rootPhase?: string;
  nodeCount?: number;
  selectedKey?: string;
} {
  return {
    entryUrl: entryTarget?.url,
    rootUrl: model?.rootUrlValue,
    snapshotRevision: model?.snapshotRevisionValue,
    rootPhase: model?.rootPhaseValue,
    nodeCount: model?.nodeCount(),
    selectedKey: model?.selectedNodeKey,
  };
}

/** 测试辅助：重置面板控制器（清空会话、在途请求与写会话状态）。 */
export function resetBrowsePanelController(): void {
  cancelAllInflight();
  handle?.dispose();
  handle = undefined;
  model = undefined;
  entryTarget = undefined;
  sessionTicket = undefined;
  branchDraft = undefined;
  pendingCreate = undefined;
  pendingDelete = undefined;
  writeRunning = false;
  formRevision = 0;
  panelContext = undefined;
}
