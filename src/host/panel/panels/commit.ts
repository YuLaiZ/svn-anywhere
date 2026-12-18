/**
 * P1 提交面板控制器：宿主侧业务决策（读写 SVN、确认对话框、历史存储）。
 *
 * 数据流：命令入口 → 复用/切换面板会话 → 读取本地（和可选的远端）状态 →
 * commitModel 构建渲染态 → host 推送。意图只带条目 ID（即原始路径），
 * 路径映射、能力判断、范围确认与提交执行全部在这里。
 *
 * 提交口径（保留 M1 + 交互清单）：
 * - allowEmptyCommitMessage 开关；
 * - missing 确认后先 svn delete --force 再提交，失败保留登记；
 * - 未版本控制勾选仅记录意图，确认提交才 add（目录 --depth empty，
 *   只登记勾选子项与必要父目录，忽略项不加入、链接不跟随）；
 * - 提交前远端检查（三选模态）与冲突阻止；
 * - >100 项按 COMMIT_BATCH_SIZE 拆批，每批 revision 即时记录（操作注册表
 *   落盘），结果区分成功/部分成功/失败/成功后刷新失败；进程级失败
 *   （超时/取消/启动失败）进入结果未知，冻结全部写意图只允许核实。
 */
import * as vscode from 'vscode';
import { execFile } from 'node:child_process';
import { lstat, readdir } from 'node:fs/promises';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { matchesIgnoreRules, readIgnoreRules } from '../../../core/ignore';
import { buildCommitArgs, COMMIT_BATCH_SIZE, parseCommitOutput } from '../../../core/commit';
import { buildDeleteArgs, buildSubtreeInfoArgs, buildRevertArgs, listVersionedSubtree } from '../../../core/dailyOps';
import { runStatus } from '../../../core/status';
import { remoteChangedEntries, runRemoteStatus, type RemoteStatusResult } from '../../../core/remoteStatus';
import { authScopeOfUrl, run, runOrThrow, type AuthScope, type RunOptions } from '../../../core/svnCli';
import { SvnError } from '../../../core/errors';
import { escapePeg } from '../../../core/workspace';
import { getOperationRegistry, kindOf, type OperationKind, type OperationRegistry } from '../../../core/operations';
import {
  readAllowEmptyCommitMessage,
  readRemoteCheckBeforeCommit,
  readSvnPath,
  readTimeoutMs,
} from '../../config';
import { describeSvnError, failureDetail as svnFailureDetail } from '../../errorGuide';
import { format, strings } from '../../i18n';
import { decodingRunOptions, logCommand, logExitCode, logLine, showOutputOnError } from '../../output';
import { authRunOptions } from '../../auth';
import { confirmModal, confirmPaths } from '../../ui/confirm';
import {
  resolveBatchTargetGroups,
  resolveWorkingCopyTarget,
  summarizePaths,
  type WcTargetGroup,
} from '../../commands/target';
import { performUpdatePaths, updateConflictScope } from '../../commands/update';
import { openConflictTarget } from '../../commands/conflicts';
import { writeStatusReport } from '../../commands/statusReport';
import { diffOutcomeNotice, openEntryDiff, type DiffTarget } from '../../diffView';
import { createPanel, type PanelHandle } from '../host';
import type { Intent } from '../protocol';
import type { PanelState } from '../state';
import {
  applyDirectoryLinkage,
  applyPrefixToMessage,
  buildPanelState,
  defaultSelectedPaths,
  entryMatchesFilters,
  GROUP_PAGE_SIZE,
  isCommitGroup,
  isSelectableEntry,
  mergeStatusEntries,
  selectionKeyOf,
  sessionChanged,
  UNVERSIONED_ENUM_LIMIT,
  visibleMetas,
  type CommitEntryMeta,
  type CommitSessionState,
} from '../commitModel';

const execFileAsync = promisify(execFile);

const PANEL_ID = 'commit';
const HISTORY_KEY = 'svnAnywhere.commitHistory';
const PREFIX_KEY = 'svnAnywhere.commitPrefixes';
const MAX_PREFIXES = 10;
const MAX_HISTORY = 20;
const STASH_KEY_PREFIX = 'commitPanel.stash|';

interface StashedCommitDraft {
  message: string;
  selectedPaths: string[];
}

interface PanelContext {
  extensionUri: vscode.Uri;
  subscriptions: vscode.Disposable[];
  globalState: vscode.Memento;
}

let panelContext: PanelContext | undefined;
let handle: PanelHandle | undefined;
let session: CommitSessionState | undefined;
let formRevision = 0;
/** 当次提交在途的操作登记；结果未知期间保留供核实。 */
let activeOperationId: string | undefined;
/** 提交前远端检查看到的 HEAD（against），核实结果未知时作对照。 */
let commitBaseAgainst: number | undefined;
/** 面板内确认放弃草稿后销毁，不进入原生关闭暂存。 */
let discardOnDispose = false;

/** activate 时注入宿主上下文（extensionUri / subscriptions / globalState）。 */
export function setCommitPanelContext(context: PanelContext): void {
  panelContext = context;
}

/* ------------------------------ 命令入口 ------------------------------ */

/** 会话是否处于不可打断的操作阶段（读取/检查/提交/未知冻结）。 */
function sessionBusy(): boolean {
  if (!session) {
    return false;
  }
  return ['loading', 'refreshing', 'checking', 'committing', 'unknown'].includes(session.phase);
}

/** 「提交」命令：打开 P1 面板；同目标复用，新目标切换会话，忙碌时拒绝。
 * 资源管理器多选时按选区去重嵌套路径（只保留最外层）建立多目标会话；
 * 选区跨多个工作副本时面板无法承载（会话绑定单副本），提示分开执行。 */
export async function commandShowCommitPanel(uri?: vscode.Uri, uris?: vscode.Uri[]): Promise<void> {
  let target: WcTargetGroup | undefined;
  if (uris && uris.length > 0) {
    const groups = resolveBatchTargetGroups(uris, strings.command.commit, 'commit');
    if (groups.length === 0) {
      return;
    }
    if (groups.length > 1) {
      void vscode.window.showInformationMessage(strings.panel.commitBatchSingleWcOnly);
      return;
    }
    target = groups[0];
  } else {
    const single = await resolveWorkingCopyTarget(uri, strings.command.commit, 'commit');
    if (!single) {
      return;
    }
    target = { wcRoot: single.wcRoot, targetPaths: [single.targetPath] };
  }
  if (!target || !panelContext) {
    return;
  }
  const sameTarget =
    session?.wcRoot === target.wcRoot &&
    session?.targetPaths.length === target.targetPaths.length &&
    target.targetPaths.every((path) => session?.targetPaths.includes(path));
  if (handle && sameTarget && session) {
    // 同目标复用：reveal 并重读状态（保留说明与仍有效的勾选），
    // 保证命令入口与面板入口看到同一份工作副本实际状态。
    handle.reveal();
    if (!sessionBusy()) {
      await loadSession(handle.sessionId, target, { initial: false });
    }
    return;
  }
  if (handle && !sameTarget) {
    // 新目标切换需先处理草稿（验收 5）：说明或勾选相对打开时有变化时，
    // 与 P2 同口径弹「放弃并切换」确认，取消则保留当前面板与草稿；
    // busy 在确认框之前判定（确认等待期间的变化由 switchSession 兜底）。
    const pendingSessionId = handle.sessionId;
    if (sessionBusy()) {
      void vscode.window.showWarningMessage(
        format(strings.panel.panelBusySwitchRejected, { target: summarizePaths(target.targetPaths) }),
      );
      return;
    }
    if (session && sessionChanged(session)) {
      const ok = await vscode.window.showWarningMessage(
        strings.panel.switchDiscardTitle,
        { modal: true, detail: strings.panel.switchDiscardDetail },
        strings.panel.switchDiscardButton,
      );
      if (ok !== strings.panel.switchDiscardButton) {
        return;
      }
      if (handle && handle.sessionId !== pendingSessionId) {
        // 确认等待期间另一命令已切换目标：后来者已接管面板，本次请求
        // 不再覆盖新会话（面板销毁时 handle 为空，落到下方重建路径）。
        return;
      }
    }
    if (handle && !handle.switchSession()) {
      void vscode.window.showWarningMessage(
        format(strings.panel.panelBusySwitchRejected, { target: summarizePaths(target.targetPaths) }),
      );
      return;
    }
  }
  handle ??= createPanel(
    PANEL_ID,
    { title: strings.panel.commitPanelTitle, retainContextWhenHidden: true },
    { onIntent, onViewReady, onDispose: onPanelDispose },
    panelContext,
  );
  await loadSession(handle.sessionId, target, { initial: true });
}

/**
 * webview 重建握手：视图输入序号从零重启，宿主确认序号同步归零并重推，
 * 避免旧的大 formRevision 把新视图的待确认输入误判为已确认（输入回退）。
 */
function onViewReady(): void {
  formRevision = 0;
  pushRender();
}

function stashKey(wcRoot: string, targetPaths: string[]): string {
  return `${STASH_KEY_PREFIX}${JSON.stringify([wcRoot, ...[...targetPaths].sort()])}`;
}

/**
 * 原生关闭（⌘W/标签 X）无法弹确认：ready 会话有说明或勾选变化时按
 * 工作副本与目标集合暂存，重开同目标恢复。面板内确认放弃、忙碌、未知
 * 或 foreign 写锁不暂存，后两类继续由操作记录承接恢复。
 */
function restoreStashedDraft(target: CommitSessionState): boolean {
  if (!panelContext) {
    return false;
  }
  const key = stashKey(target.wcRoot, target.targetPaths);
  const stash = panelContext.globalState.get<StashedCommitDraft | undefined>(key);
  if (!stash) {
    return false;
  }
  void panelContext.globalState.update(key, undefined);
  if (
    typeof stash.message !== 'string' ||
    !Array.isArray(stash.selectedPaths) ||
    stash.selectedPaths.some((path) => typeof path !== 'string')
  ) {
    return false;
  }
  const validPaths = new Set(
    stash.selectedPaths.filter((path) => target.metas.some((meta) => meta.path === path)),
  );
  target.message = stash.message;
  target.selectedPaths = applyDirectoryLinkage(target.metas, validPaths);
  return true;
}

function onPanelDispose(): void {
  const current = session;
  const shouldStash = !discardOnDispose
    && panelContext !== undefined
    && current !== undefined
    && current.phase === 'ready'
    && current.foreignLocked !== true
    && sessionChanged(current);
  discardOnDispose = false;
  if (shouldStash && current && panelContext) {
    const stash: StashedCommitDraft = {
      message: current.message,
      selectedPaths: [...current.selectedPaths],
    };
    void panelContext.globalState.update(
      stashKey(current.wcRoot, current.targetPaths),
      stash,
    );
  }
  handle = undefined;
  session = undefined;
  activeOperationId = undefined;
  currentSessionAuthScope = undefined;
}

/* ------------------------------ 会话读取 ------------------------------ */

function runOptions(cwd: string): RunOptions {
  // 外层 onExit 兜底（无独立回显的读取，如提交后刷新）；显式回显的命令
  // 在调用处用 logCommand 的返回值覆盖，以逐命令记录操作日志。
  return { cwd, timeoutMs: readTimeoutMs(), ...decodingRunOptions('commit'), onExit: (code) => logExitCode(code, 'commit') };
}

function metaByPath(path: string): CommitEntryMeta | undefined {
  return session?.metas.find((meta) => meta.path === path);
}

/** loadSession 世代号：并发交错时只有最新一次加载有权写 session 与推帧。 */
let loadSessionGeneration = 0;

/** 读取目标状态（含可选远端分组与未版本控制目录枚举）并推送渲染。 */
async function loadSession(
  sessionId: string,
  target: WcTargetGroup,
  options: { initial: boolean },
): Promise<void> {
  // 入口立即校验会话：调用点求值（sessionId/target）与真正执行之间可能
  // 跨过一次目标切换，旧会话的迟到重读在覆盖 session 前直接放弃。
  if (handle && handle.sessionId !== sessionId) {
    return;
  }
  // 世代化：同副本的重复重读与目标切换的加载可能并发交错，先进入者
  // 在 await 恢复点发现自己已被更新的一次加载取代时立即放弃，不再
  // 覆盖 session（否则旧目标的迟到数据会写进新会话）。
  const generation = ++loadSessionGeneration;
  const isStale = () =>
    generation !== loadSessionGeneration || handle?.sessionId !== sessionId;
  // 会话/目标切换后旧的对照基准失效，防止跨副本残留脏值。
  commitBaseAgainst = undefined;
  const keepDraft = !options.initial && session !== undefined;
  const previous = session;
  const svnPath = readSvnPath();
  // 多目标会话：相对参数与绝对目标一一对应（'.' 表示副本根本身）。
  const targetArgs = target.targetPaths.map((path) => relative(target.wcRoot, path) || '.');

  // 操作注册表限制（unknown/待协调）跨面板保持：受限时进入写锁定会话。
  const restriction = getOperationRegistry().writeRestriction(target.wcRoot);

  const prefixes = await loadPrefixes();
  const history = await loadHistory(target.wcRoot);
  if (isStale()) {
    return;
  }
  session = {
    sessionId,
    wcRoot: target.wcRoot,
    targetPaths: target.targetPaths,
    targetArgs,
    metas: [],
    selectedPaths: new Set(),
    viewMode: keepDraft ? (previous?.viewMode ?? 'tree') : 'tree',
    // 视图态（折叠/展开上限）与 viewMode/filters 同口径：同目标重读保留，
    // 新目标重置；只影响渲染，不改变选择与提交范围。
    collapsedGroups: keepDraft ? new Set(previous?.collapsedGroups ?? []) : new Set(),
    groupLimits: keepDraft ? { ...(previous?.groupLimits ?? {}) } : {},
    filters: keepDraft ? { ...(previous?.filters ?? allFilters()) } : allFilters(),
    message: keepDraft ? (previous?.message ?? '') : '',
    allowEmpty: readAllowEmptyCommitMessage(),
    prefixes,
    history,
    phase: 'loading',
    error: null,
    // 重读保留上次结果卡片（成功/部分成功）：同目标 reveal 触发的重读
    // 不应丢掉用户还没确认关闭的提交结果回显；全新会话才清空。
    result: keepDraft ? (previous?.result ?? null) : null,
    addedPrepared: keepDraft ? (previous?.addedPrepared ?? []) : [],
    missingPrepared: keepDraft ? (previous?.missingPrepared ?? []) : [],
    initialMessage: keepDraft ? (previous?.initialMessage ?? '') : '',
    initialSelectionKey: keepDraft ? (previous?.initialSelectionKey ?? '') : '',
    remoteIncluded: readRemoteCheckBeforeCommit(),
    externalPrefixes: keepDraft ? (previous?.externalPrefixes ?? []) : [],
    unversionedTruncated: false,
    // 正常路径显式置空（foreign 指引不跨会话残留）；foreignLocked 同理。
    notice: null,
    foreignLocked: false,
  };
  if (restriction) {
    // 按 kind 分流：commit（或无 kind 兜底）照旧进 unknown 会话并提供核实；
    // 其他面板/命令的记录（vacuum/checkout/ignore 等）不进 unknown、不提供
    // 核实、不 finish/markPhase——会话保持 ready + foreignLocked 禁用写控件，
    // notice 横幅给出到对应面板处理的指引（目录列表照常只读展示）。
    if (kindOf(restriction) === 'commit') {
      session.phase = 'unknown';
    } else {
      session.foreignLocked = true;
      session.notice = foreignNoticeOf(kindOf(restriction));
    }
    // 仅用于提示定位展示（unknown 核实流程读取实际记录，不依赖此值）。
    activeOperationId = restriction.operationId;
  }
  pushRender();

  try {
    const status = await runStatus(svnPath, targetArgs, {
      ...runOptions(target.wcRoot),
      onExit: logCommand(svnPath, ['status', '--xml', ...targetArgs], target.wcRoot, 'commit'),
    });
    if (isStale()) {
      return;
    }
    await resolveCommitAuthScope(sessionId, svnPath, target.wcRoot, options.initial);
    if (isStale()) {
      return;
    }
    let remote: RemoteStatusResult | undefined;
    if (session.remoteIncluded) {
      remote = await runRemoteStatusWithAuth(sessionId, svnPath, targetArgs, target);
      if (isStale()) {
        return;
      }
    }
    session.externalPrefixes = status.externals ?? [];
    const metas = mergeStatusEntries(status.entries, remote?.entries, session.externalPrefixes);
    session.unversionedTruncated = await enrichMetas(metas, target.wcRoot);
    if (isStale()) {
      // enrichMetas 是异步恢复点（每个未版本控制目录一次子进程，可秒级）：
      // 挂起期间会话可能被销毁重开，旧目标的迟到数据不得写进当前 session。
      return;
    }
    if (restriction) {
      // 结果未知恢复：不重置选择（核实流程读取实际状态判断）。
      session.metas = metas;
      session.selectedPaths = previous?.selectedPaths
        ? new Set([...previous.selectedPaths].filter((path) => metas.some((meta) => meta.path === path)))
        : new Set();
      pushRender();
      return;
    }
    const retained = keepDraft && previous
      ? new Set([...previous.selectedPaths].filter((path) => metas.some((meta) => meta.path === path)))
      : undefined;
    session.metas = metas;
    session.selectedPaths = retained ? applyDirectoryLinkage(metas, retained) : defaultSelectedPaths(metas);
    session.phase = 'ready';
    session.error = null;
    if (!keepDraft) {
      session.initialMessage = session.message;
      session.initialSelectionKey = selectionKeyOf(session.selectedPaths);
      if (restoreStashedDraft(session)) {
        session.notice = strings.panel.noticeDraftRestored;
      }
    }
    pushRender();
  } catch (err) {
    if (isStale()) {
      return;
    }
    session.phase = 'loadError';
    session.error = svnFailureDetail(err);
    pushRender();
  }
}

function allFilters(): CommitSessionState['filters'] {
  return { status: 'all', ext: 'all', changelist: 'all' };
}

/** foreign 记录的分流指引文案（按记录 kind 分列；未预期 kind 用通用占用提示）。 */
function foreignNoticeOf(kind: OperationKind): string {
  if (kind === 'vacuum') {
    return strings.panel.foreignNoticeVacuum;
  }
  if (kind === 'checkout') {
    return strings.panel.foreignNoticeCheckout;
  }
  if (kind === 'ignore') {
    return strings.panel.foreignNoticeIgnore;
  }
  return format(strings.panel.operationHeldBusy, { phase: kind });
}

let currentSessionAuthScope: { sessionId: string; wcRoot: string; scope: AuthScope | undefined } | undefined;

async function resolveCommitAuthScope(
  sessionId: string,
  svnPath: string,
  wcRoot: string,
  forceRefresh = false,
): Promise<AuthScope | undefined> {
  if (
    !forceRefresh &&
    currentSessionAuthScope?.sessionId === sessionId &&
    currentSessionAuthScope.wcRoot === wcRoot
  ) {
    return currentSessionAuthScope.scope;
  }
  try {
    const result = await run(svnPath, ['info', '--show-item', 'url', escapePeg(wcRoot)], runOptions(wcRoot));
    if (result.exitCode === 0) {
      const url = result.stdout.trim();
      const scope = url === '' ? undefined : authScopeOfUrl(url);
      currentSessionAuthScope = { sessionId, wcRoot, scope };
      return scope;
    }
    // 临时锁冲突（E155004）不写入缓存，允许后续操作重读；其余明确非零退出在当前会话内缓存 undefined 避免重复派发。
    if (!result.stderr.includes('E155004')) {
      currentSessionAuthScope = { sessionId, wcRoot, scope: undefined };
    }
  } catch {
    // 进程级失败（超时/取消/启动失败）不缓存，避免永久失去 authScope。
  }
  return undefined;
}

async function runRemoteStatusWithAuth(
  sessionId: string,
  svnPath: string,
  targetArgs: string[],
  target: WcTargetGroup,
): Promise<RemoteStatusResult> {
  const scope = await resolveCommitAuthScope(sessionId, svnPath, target.wcRoot);
  return runRemoteStatus(svnPath, targetArgs, {
    ...runOptions(target.wcRoot),
    ...authRunOptions(scope, undefined, 'commit'),
    onExit: logCommand(svnPath, ['status', '-u', '--non-interactive', '--xml', ...targetArgs], target.wcRoot, 'commit'),
    onCredentialRetry: (args) => logCommand(svnPath, args, target.wcRoot, 'commit'),
  });
}

/** lstat 成功即视为存在；访问失败按不存在处理（悬空符号链接 lstat 成功）。 */
async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * 元信息补齐（真实磁盘枚举）：
 * - 符号链接标记为叶节点（不跟随）；
 * - 嵌套工作副本（unversioned 且其下有 .svn）按副本边界隔离、不可勾选；
 * - svn status 不进入未版本控制目录，这里递归枚举其子项（忽略项按该目录
 *   的 svn:ignore 规则排除；嵌套副本目录整棵隔离不再展开）。规则读取走
 *   svnCli 的 readIgnoreRules（异步）：解码只发生在 svnCli 输出收口处，
 *   「编码回退失败」标注同样由收口回调写入提交频道，面板不旁路解码。
 * 返回枚举是否达到防御上限（超出部分被截断不进面板）。
 */
async function enrichMetas(metas: CommitEntryMeta[], wcRoot: string): Promise<boolean> {
  const svnPath = readSvnPath();
  const knownPaths = new Set(metas.map((meta) => meta.path));
  const queue = [...metas];
  let enumerated = 0;
  let truncated = false;
  while (queue.length > 0) {
    const meta = queue.shift();
    if (!meta) {
      break;
    }
    const abs = join(wcRoot, meta.path);
    if (meta.path !== '.') {
      try {
        const stat = await lstat(abs);
        if (stat.isSymbolicLink()) {
          meta.isSymlink = true;
          continue;
        }
        if (stat.isDirectory()) {
          meta.kind = 'dir';
          meta.isNestedWc = await pathExists(join(abs, '.svn'));
        }
      } catch {
        // 磁盘访问失败（权限等）：保持 status 元信息，不阻塞面板。
      }
    }
    if (meta.group !== 'unversioned' || meta.kind !== 'dir' || meta.isNestedWc) {
      continue;
    }
    if (enumerated >= UNVERSIONED_ENUM_LIMIT) {
      truncated = true;
      continue;
    }
    // 未版本控制目录：枚举真实子项（svn status 不会进入）。
    let names: string[] = [];
    try {
      names = await readdir(abs);
    } catch {
      continue;
    }
    let rules: string[] = [];
    try {
      // 与面板其余 svn 调用同一套超时与解码配置；属性不存在/目标未纳管
      // 由 readIgnoreRules 容错为空规则，其余失败同样退化为空规则不阻塞面板。
      rules = await readIgnoreRules(svnPath, meta.path, {
        cwd: wcRoot,
        timeoutMs: readTimeoutMs(),
        ...decodingRunOptions('commit'),
      });
    } catch {
      rules = [];
    }
    for (const name of names) {
      if (name === '.svn') {
        continue;
      }
      if (matchesIgnoreRules(name, rules)) {
        continue;
      }
      const childPath = meta.path === '.' ? name : `${meta.path}/${name}`;
      if (enumerated >= UNVERSIONED_ENUM_LIMIT) {
        truncated = true;
        continue;
      }
      if (knownPaths.has(childPath)) {
        continue;
      }
      let childKind: 'file' | 'dir' = 'file';
      let childSymlink = false;
      let childNestedWc = false;
      try {
        const childStat = await lstat(join(wcRoot, childPath));
        childSymlink = childStat.isSymbolicLink();
        if (childStat.isDirectory() && !childSymlink) {
          childKind = 'dir';
          childNestedWc = await pathExists(join(wcRoot, childPath, '.svn'));
        }
      } catch {
        // 保留 file 兜底。
      }
      const child: CommitEntryMeta = {
        path: childPath,
        wcStatus: 'unversioned',
        kind: childKind,
        props: 'none',
        changelist: null,
        group: 'unversioned',
        isSymlink: childSymlink,
        isNestedWc: childNestedWc,
      };
      metas.push(child);
      knownPaths.add(childPath);
      queue.push(child);
      enumerated += 1;
    }
  }
  return truncated;
}

/* ------------------------------ 渲染推送 ------------------------------ */

function pushRender(): void {
  if (!session || !handle) {
    return;
  }
  const state: PanelState = buildPanelState(session);
  handle.update({ ...state, formRevision }, handle.sessionId);
}

/**
 * 以任务流程启动时捕获的局部会话/面板推帧：面板被原生关闭后
 * handle.update/toast 以 disposed 空转吞掉（模块级 handle 可能已指向重开的
 * 新面板，不得读写）；目标切换的迟到帧由 update 的会话校验丢弃。
 */
function pushRenderFor(s: CommitSessionState, panel: PanelHandle): void {
  const state: PanelState = buildPanelState(s);
  panel.update({ ...state, formRevision }, panel.sessionId);
}

/* ------------------------------ 意图分发 ------------------------------ */

async function onIntent(intent: Intent, context: { sessionId: string; busy: boolean }): Promise<void> {
  if (!handle || !session || handle.sessionId !== context.sessionId) {
    return;
  }
  switch (intent.kind) {
    case 'refresh':
      currentSessionAuthScope = undefined;
      await loadSession(context.sessionId, targetOf(session), { initial: false });
      return;
    case 'setFilter': {
      if (intent.filterId in session.filters) {
        (session.filters as Record<string, string>)[intent.filterId] = intent.value;
        pushRender();
      }
      return;
    }
    case 'clearFilters':
      session.filters = allFilters();
      pushRender();
      return;
    case 'toggleRow': {
      const meta = metaByPath(intent.rowId);
      if (!meta || !isSelectableEntry(meta)) {
        pushRender();
        return;
      }
      if (intent.selected) {
        session.selectedPaths.add(meta.path);
      } else {
        session.selectedPaths.delete(meta.path);
      }
      session.selectedPaths = applyDirectoryLinkage(session.metas, session.selectedPaths);
      pushRender();
      return;
    }
    case 'toggleGroup': {
      for (const meta of visibleMetas(session)) {
        if (meta.group === intent.groupId && isSelectableEntry(meta)) {
          if (intent.selected) {
            session.selectedPaths.add(meta.path);
          } else {
            session.selectedPaths.delete(meta.path);
          }
        }
      }
      session.selectedPaths = applyDirectoryLinkage(session.metas, session.selectedPaths);
      pushRender();
      return;
    }
    // 折叠/展开上限是纯视图态：不改选择、不触发 svn、不置 busy；占用态
    // 由宿主放行表守卫，控制器不重复防御。非法分组 ID 直接丢弃。
    case 'toggleGroupFold': {
      if (!isCommitGroup(intent.groupId)) {
        return;
      }
      const collapsed = session.collapsedGroups ?? new Set();
      if (collapsed.has(intent.groupId)) {
        collapsed.delete(intent.groupId);
      } else {
        collapsed.add(intent.groupId);
      }
      session.collapsedGroups = collapsed;
      pushRender();
      return;
    }
    case 'showMoreGroup': {
      if (!isCommitGroup(intent.groupId)) {
        return;
      }
      session.groupLimits = {
        ...session.groupLimits,
        [intent.groupId]: (session.groupLimits?.[intent.groupId] ?? GROUP_PAGE_SIZE) + GROUP_PAGE_SIZE,
      };
      pushRender();
      return;
    }
    case 'showAllGroup': {
      if (!isCommitGroup(intent.groupId)) {
        return;
      }
      session.groupLimits = { ...session.groupLimits, [intent.groupId]: Number.MAX_SAFE_INTEGER };
      pushRender();
      return;
    }
    case 'toggleTree': {
      // 导航节点 ID 形如 `local|src/lib`：分组是操作范围的一部分——每个状态
      // 组内按变更路径组织，目录勾选只聚合本分组筛选后的子树，不得波及
      // 其他分组里同路径的条目（如 local 的 src 目录不选 unversioned 的
      // src/private.txt）。非法分组前缀直接丢弃。
      const [groupId, ...nodeParts] = intent.nodeId.split('|');
      const prefix = nodeParts.join('|');
      if (!isCommitGroup(groupId)) {
        return;
      }
      for (const meta of session.metas) {
        if (meta.group !== groupId) {
          continue;
        }
        const inSubtree = meta.path === prefix || meta.path.startsWith(`${prefix}/`);
        if (inSubtree && entryMatchesFilters(meta, session.filters) && isSelectableEntry(meta)) {
          if (intent.selected) {
            session.selectedPaths.add(meta.path);
          } else {
            session.selectedPaths.delete(meta.path);
          }
        }
      }
      session.selectedPaths = applyDirectoryLinkage(session.metas, session.selectedPaths);
      pushRender();
      return;
    }
    case 'setView':
      session.viewMode = intent.view;
      pushRender();
      return;
    case 'selectVisible':
      for (const meta of visibleMetas(session)) {
        if (isSelectableEntry(meta)) {
          session.selectedPaths.add(meta.path);
        }
      }
      session.selectedPaths = applyDirectoryLinkage(session.metas, session.selectedPaths);
      pushRender();
      return;
    case 'clearSelection':
      session.selectedPaths = new Set();
      pushRender();
      return;
    case 'selectChangelist': {
      const name = session.filters.changelist.startsWith('name:')
        ? session.filters.changelist.slice('name:'.length)
        : undefined;
      if (name === undefined) {
        return;
      }
      const next = new Set<string>();
      for (const meta of session.metas) {
        if (isSelectableEntry(meta) && meta.changelist === name) {
          next.add(meta.path);
        }
      }
      session.selectedPaths = applyDirectoryLinkage(session.metas, next);
      session.filters = allFilters();
      handle.toast('info', strings.panel.selectChangelistNotice);
      pushRender();
      return;
    }
    case 'syncInput':
      if (intent.fieldId === 'message') {
        // 输入序号防回退：宿主确认后递增 formRevision。
        if (intent.inputRevision >= 0) {
          formRevision = Math.max(formRevision, intent.inputRevision);
        }
        session.message = intent.value;
        // 立即重绘：页脚字数等派生展示随输入更新（与 P2 的 draft 同口径）。
        pushRender();
      }
      return;
    case 'applyPrefix': {
      const prefix = session.prefixes[intent.index];
      if (prefix !== undefined) {
        session.message = applyPrefixToMessage(session.message, session.prefixes, prefix);
        pushRender();
      }
      return;
    }
    case 'managePrefixes':
      await managePrefixes();
      return;
    case 'applyHistory': {
      const value = session.history[intent.index];
      if (value !== undefined) {
        await applyHistoryMessage(value);
      }
      return;
    }
    case 'showHistory':
      await showHistoryPicker();
      return;
    case 'openDiff': {
      const meta = metaByPath(intent.itemId);
      if (!meta) {
        return;
      }
      const diffTarget: DiffTarget = {
        svnPath: readSvnPath(),
        wcRoot: session.wcRoot,
        relPath: meta.path,
        wcStatus: meta.wcStatus,
        props: meta.props,
        kind: meta.kind,
      };
      const outcome = await openEntryDiff(diffTarget);
      const notice = diffOutcomeNotice(outcome, diffTarget);
      if (notice) {
        handle.toast('info', notice);
      }
      return;
    }
    case 'openFile': {
      const meta = metaByPath(intent.itemId);
      if (!meta || meta.wcStatus === 'deleted' || meta.wcStatus === 'missing') {
        return;
      }
      await vscode.commands.executeCommand(
        'vscode.open',
        vscode.Uri.file(join(session.wcRoot, meta.path)),
        { preview: false },
      );
      return;
    }
    case 'rowMore':
      await rowMoreActions(intent.itemId);
      return;
    case 'submit':
      await performCommit(context.sessionId);
      return;
    case 'closePanel':
      await closePanel();
      return;
    case 'resolveUnknown':
      await resolveUnknown(context.sessionId);
      return;
    case 'dismissBanner':
    case 'bannerAction':
      // 横幅按钮以 bannerAction 发送：unknown 横幅的「核实提交结果」必须
      // 分发到核实流程，否则按钮只触发一次无操作重绘（与 P2 同口径）。
      if (intent.kind === 'bannerAction' && intent.actionId === 'resolveUnknown') {
        await resolveUnknown(context.sessionId);
        return;
      }
      if (intent.kind === 'bannerAction' && intent.actionId === 'refresh') {
        currentSessionAuthScope = undefined;
        await loadSession(context.sessionId, targetOf(session), { initial: false });
        return;
      }
      if (intent.kind === 'bannerAction' && intent.actionId === 'openConflicts') {
        // 常驻冲突横幅的 P7 入口：只打开冲突面板并把提交目标作为扫描
        // 范围（P7 重新真实扫描），不自动 resolve、不解除提交阻止。
        await openConflictTarget({
          source: 'update',
          wcRoot: session.wcRoot,
          scopeRelPath: updateConflictScope(session.targetArgs),
        });
        return;
      }
      pushRender();
      return;
  }
}

function targetOf(current: CommitSessionState): WcTargetGroup {
  return { wcRoot: current.wcRoot, targetPaths: current.targetPaths };
}

/* --------------------------- 前缀与历史存储 --------------------------- */

async function loadPrefixes(): Promise<string[]> {
  const raw = panelContext?.globalState.get<unknown>(PREFIX_KEY);
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string').slice(0, MAX_PREFIXES) : [];
}

async function loadHistory(wcRoot: string): Promise<string[]> {
  const all = panelContext?.globalState.get<Record<string, unknown>>(HISTORY_KEY, {});
  const raw = all?.[wcRoot];
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string').slice(0, MAX_HISTORY) : [];
}

async function saveHistory(wcRoot: string, history: string[]): Promise<void> {
  const all = panelContext?.globalState.get<Record<string, unknown>>(HISTORY_KEY, {}) ?? {};
  await panelContext?.globalState.update(HISTORY_KEY, { ...all, [wcRoot]: history.slice(0, MAX_HISTORY) });
}

async function managePrefixes(): Promise<void> {
  if (!session) {
    return;
  }
  const value = await vscode.window.showInputBox({
    prompt: format(strings.panel.prefixAddPrompt, { max: String(MAX_PREFIXES) }),
  });
  if (value === undefined || value.trim() === '') {
    return;
  }
  const prefix = value.trim();
  session.prefixes = [prefix, ...session.prefixes.filter((item) => item !== prefix)].slice(0, MAX_PREFIXES);
  await panelContext?.globalState.update(PREFIX_KEY, session.prefixes);
  pushRender();
}

async function showHistoryPicker(): Promise<void> {
  if (!session) {
    return;
  }
  if (session.history.length === 0) {
    handle?.toast('info', strings.panel.historyEmpty);
    return;
  }
  const items = session.history.map((message, index) => ({
    label: message.split('\n')[0] ?? message,
    description: message.includes('\n') ? '…' : '',
    detail: message,
    index,
  }));
  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: format(strings.panel.historyPlaceholder, { max: String(MAX_HISTORY) }),
    ignoreFocusOut: true,
  });
  if (!picked) {
    return;
  }
  await applyHistoryMessage(session.history[picked.index] ?? '');
}

async function applyHistoryMessage(value: string): Promise<void> {
  if (!session) {
    return;
  }
  if (session.message && session.message !== value) {
    const ok = await vscode.window.showWarningMessage(
      strings.panel.historyReplaceTitle,
      { modal: true, detail: strings.panel.historyReplaceDetail },
      strings.commit.continueButton,
    );
    if (ok !== strings.commit.continueButton) {
      return;
    }
  }
  session.message = value;
  formRevision += 1;
  pushRender();
}

/* ------------------------------ 行内操作 ------------------------------ */

async function rowMoreActions(itemId: string): Promise<void> {
  const meta = metaByPath(itemId);
  if (!session || !meta) {
    return;
  }
  const items: Array<{ label: string; action: string }> = [
    { label: strings.panel.actOpen, action: 'open' },
  ];
  if (meta.group === 'local' || meta.group === 'conflict') {
    items.push({ label: strings.panel.actRevert, action: 'revert' });
  }
  const deletable =
    meta.group !== 'remote' &&
    meta.group !== 'conflict' &&
    meta.wcStatus !== 'deleted' &&
    meta.wcStatus !== 'missing' &&
    !meta.isNestedWc;
  if (deletable) {
    items.push({
      label: meta.group === 'unversioned' ? strings.panel.actTrash : strings.panel.actDelete,
      action: meta.group === 'unversioned' ? 'trash' : 'delete',
    });
  }
  const picked = await vscode.window.showQuickPick(items.map((item) => ({ ...item })), {
    title: `${strings.panel.rowMoreMenuTitle} ${meta.path}`,
    ignoreFocusOut: true,
  });
  if (!picked) {
    return;
  }
  if (picked.action === 'open') {
    await onIntent({ kind: 'openFile', itemId }, { sessionId: handle?.sessionId ?? '', busy: false });
    return;
  }
  if (picked.action === 'revert') {
    await revertEntry(meta);
    return;
  }
  if (picked.action === 'delete') {
    await deleteEntry(meta);
    return;
  }
  if (picked.action === 'trash') {
    await trashEntry(meta);
  }
}

/**
 * 行内写操作（还原/删除/回收站）的注册表包裹：同一工作副本有在途或
 * 受限操作（提交中/结果未知/待协调）时拒绝；本操作执行期间登记互斥。
 * 目标在操作入口捕获后传入：确认框 await 期间面板可能被 dispose
 * （会话已清空），不再依赖模块级 session。
 */
async function beginInlineOperation(
  target: WcTargetGroup,
  path: string,
  kind: 'file' | 'dir',
): Promise<string | undefined> {
  const registry = getOperationRegistry();
  const held = registry.writeRestriction(target.wcRoot);
  if (held) {
    handle?.toast('info', format(strings.panel.operationHeldBusy, { phase: held.phase }));
    return undefined;
  }
  const begin = await registry.begin({
    wcRoot: target.wcRoot,
    targetRelPath: serializeTargetArgs(targetArgsOf(target)),
    nodeKind: kind,
    explicitPaths: [path],
    // 行内操作记录按所在面板分类（commit）：漏传会走无 kind 兜底进 P1 误核路径。
    kind: 'commit',
  });
  if (!begin.ok) {
    // 判别联合收窄：busy 分支才有 heldBy（本调用不传 operationId，其他分支不可达）。
    const heldPhase = begin.reason === 'busy' ? begin.heldBy.phase : begin.reason;
    handle?.toast('info', format(strings.panel.operationHeldBusy, { phase: heldPhase }));
    return undefined;
  }
  return begin.operationId;
}

/** 会话目标 → 相对副本根的执行参数（'.' 表示根本身），与 loadSession 同一口径。 */
function targetArgsOf(target: WcTargetGroup): string[] {
  return target.targetPaths.map((path) => relative(target.wcRoot, path) || '.');
}

/** 操作登记的目标序列化：JSON 数组字符串（路径可含逗号，不能用逗号拼接）。 */
function serializeTargetArgs(targetArgs: string[]): string {
  return JSON.stringify(targetArgs);
}

async function finishInlineOperation(operationId: string | undefined): Promise<void> {
  await getOperationRegistry().finish(operationId);
}

/** 删除目录的影响子树清单（工作副本中的版本控制文件）。 */
async function listDeletionSubtree(svnPath: string, wcRoot: string, dirPath: string): Promise<string[]> {
  return listVersionedSubtree(svnPath, wcRoot, dirPath, {
    ...runOptions(wcRoot),
    onExit: logCommand(svnPath, buildSubtreeInfoArgs(dirPath), wcRoot, 'commit'),
  });
}

async function revertEntry(meta: CommitEntryMeta): Promise<void> {
  if (!session) {
    return;
  }
  const svnPath = readSvnPath();
  // 行内操作进行中面板不置 busy、可被切换目标：重读的目标与会话在操作
  // 开始时捕获，完成后核对会话未变再重读，避免旧目标数据写入新会话。
  const startedSessionId = handle?.sessionId;
  const startedTarget = targetOf(session);
  const impact =
    meta.kind === 'dir'
      ? `${strings.panel.revertConfirmDetail}\n${meta.path}\n${strings.panel.revertDirNote}`
      : `${strings.panel.revertConfirmDetail}\n${meta.path}`;
  const confirmed = await confirmModal(impact, strings.commit.continueButton);
  if (!confirmed) {
    return;
  }
  const operationId = await beginInlineOperation(startedTarget, meta.path, meta.kind);
  if (!operationId) {
    return;
  }
  // 行内还原不递归（只还原目录节点登记），整目录递归还原走右键「还原」命令。
  const args = buildRevertArgs(meta.path);
  try {
    await runOrThrow(svnPath, args, {
      ...runOptions(startedTarget.wcRoot),
      onExit: logCommand(svnPath, args, startedTarget.wcRoot, 'commit'),
    });
    handle?.toast('info', format(strings.panel.revertDoneNotice, { path: meta.path }));
  } catch (err) {
    showErrorBanner(err);
    return;
  } finally {
    await finishInlineOperation(operationId);
  }
  if (!handle || handle.sessionId !== startedSessionId) {
    return;
  }
  await loadSession(handle.sessionId, startedTarget, { initial: false });
}

async function deleteEntry(meta: CommitEntryMeta): Promise<void> {
  if (!session) {
    return;
  }
  const svnPath = readSvnPath();
  // 与 revertEntry 相同：会话与目标在操作开始时捕获，完成后核对再重读。
  const startedSessionId = handle?.sessionId;
  const startedTarget = targetOf(session);
  // 目录删除是结构性删除：确认框枚举完整影响子树（版本控制条目清单）。
  let subtree: string[] = [];
  if (meta.kind === 'dir') {
    try {
      subtree = await listDeletionSubtree(svnPath, startedTarget.wcRoot, meta.path);
    } catch (err) {
      if (handle?.sessionId === startedSessionId) showErrorBanner(err);
      return;
    }
  }
  const impact = meta.kind === 'dir'
    ? `${strings.panel.deleteConfirmDetail}\n${meta.path}${subtree.length ? `（列出 ${subtree.length} 个文件）` : ''}\n${strings.panel.deleteDirNote}`
    : `${strings.panel.deleteConfirmDetail}\n${meta.path}`;
  const confirmed = await confirmPaths(impact, subtree.map((path) => meta.path + '/' + path), strings.commit.continueButton, 'commit');
  if (!confirmed) {
    return;
  }
  const operationId = await beginInlineOperation(startedTarget, meta.path, meta.kind);
  if (!operationId) {
    return;
  }
  const args = buildDeleteArgs(meta.path, { force: true });
  try {
    await runOrThrow(svnPath, args, {
      ...runOptions(startedTarget.wcRoot),
      onExit: logCommand(svnPath, args, startedTarget.wcRoot, 'commit'),
    });
    handle?.toast('info', format(strings.panel.deleteDoneNotice, { path: meta.path }));
  } catch (err) {
    showErrorBanner(err);
    return;
  } finally {
    await finishInlineOperation(operationId);
  }
  if (!handle || handle.sessionId !== startedSessionId) {
    return;
  }
  await loadSession(handle.sessionId, startedTarget, { initial: false });
}

/** 未版本控制删除：优先 /usr/bin/trash，失败回退 osascript 交 Finder 删除。 */
async function trashEntry(meta: CommitEntryMeta): Promise<void> {
  if (!session) {
    return;
  }
  // 与 revertEntry 相同：会话与目标在操作开始时捕获，完成后核对再重读。
  const startedSessionId = handle?.sessionId;
  const startedTarget = targetOf(session);
  const confirmed = await confirmModal(
    `${strings.panel.trashConfirmDetail}\n${meta.path}`,
    strings.commit.continueButton,
  );
  if (!confirmed) {
    return;
  }
  const operationId = await beginInlineOperation(startedTarget, meta.path, meta.kind);
  if (!operationId) {
    return;
  }
  const absPath = join(startedTarget.wcRoot, meta.path);
  const ok = await moveToTrash(absPath);
  if (!ok) {
    handle?.toast('error', format(strings.panel.trashFailedNotice, { message: absPath }));
    await finishInlineOperation(operationId);
    return;
  }
  handle?.toast('info', format(strings.panel.trashDoneNotice, { path: meta.path }));
  await finishInlineOperation(operationId);
  if (!handle || handle.sessionId !== startedSessionId) {
    return;
  }
  await loadSession(handle.sessionId, startedTarget, { initial: false });
}

async function moveToTrash(absPath: string): Promise<boolean> {
  try {
    await execFileAsync('/usr/bin/trash', [absPath]);
    return true;
  } catch {
    // 回退：交 Finder 删除（进回收站）；路径里的引号与反斜杠做 AppleScript 转义。
    const escaped = absPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    try {
      await execFileAsync('osascript', ['-e', `tell application "Finder" to delete (POSIX file "${escaped}")`]);
      return true;
    } catch {
      return false;
    }
  }
}

function showErrorBanner(err: unknown): void {
  if (!session) {
    return;
  }
  session.error = svnFailureDetail(err);
  session.phase = 'ready';
  pushRender();
  showOutputOnError('commit');
}

/* ------------------------------ 提交链路 ------------------------------ */

function selectedCommittable(): CommitEntryMeta[] {
  const current = session;
  if (!current) {
    return [];
  }
  return current.metas.filter((meta) => current.selectedPaths.has(meta.path) && isSelectableEntry(meta));
}

async function performCommit(sessionId: string): Promise<void> {
  if (!session || !handle || session.phase === 'unknown') {
    return;
  }
  // 闭包内引用收窄后的会话（模块级 let 在 await 后不再保留流收窄）。
  const s = session;
  // 任务流程与面板生命周期解耦：流程启动时捕获局部面板引用，后续的
  // registry 收口与 UI 写入只用局部值——原生标签关闭（onPanelDispose 置空
  // 模块级句柄）不中断提交流程，收口照常执行、UI 由 handle 空转吞掉。
  const panel = handle;
  let selected = selectedCommittable();
  if (selected.length === 0) {
    return;
  }
  const target = targetOf(s);
  const svnPath = readSvnPath();
  // 本次提交的操作登记 ID：begin 之后才赋值；catch/收口一律读此局部值
  // （模块级 activeOperationId 会随面板销毁被置空）。
  let operationId: string | undefined;

  if (!s.allowEmpty && s.message.trim() === '') {
    panel.toast('info', strings.commit.emptyMessageRejected);
    return;
  }

  // 以用户提交时可见的行判定隐藏勾选项，以重读后的状态判定待登记删除。
  const visiblePaths = new Set(visibleMetas(s).map((meta) => meta.path));

  s.phase = 'checking';
  s.error = null;
  s.result = null;
  pushRenderFor(s, panel);

  try {
    // 提交前重读本地实际状态：外部客户端可能在面板加载后修改了工作副本
    // （missing 登记、待添加范围都必须以当前事实为准，不信任打开时的快照）。
    const freshStatus = await runStatus(svnPath, s.targetArgs, {
      ...runOptions(s.wcRoot),
      onExit: logCommand(svnPath, ['status', '--xml', ...s.targetArgs], s.wcRoot, 'commit'),
    });
    if (!handle || handle.sessionId !== sessionId) {
      return;
    }
    const freshMetas = mergeStatusEntries(freshStatus.entries, undefined, s.externalPrefixes);
    await enrichMetas(freshMetas, s.wcRoot);
    if (!handle || handle.sessionId !== sessionId) {
      // enrichMetas 是异步恢复点：挂起期间面板可能销毁或重开新目标（会话
      // 已切换），提交命令尚未发出、无登记需要收口——旧目标的流程不再
      // 继续发起，重读数据也不得写进新会话对象。
      return;
    }
    s.metas = freshMetas;
    s.selectedPaths = new Set([...s.selectedPaths].filter((path) =>
      freshMetas.some((meta) => meta.path === path && isSelectableEntry(meta)),
    ));
    // missing 登记/待添加判断以重读后的状态为准（选择集合按路径身份保留）。
    const retainedPaths = s.selectedPaths;
    selected = freshMetas.filter((meta) => retainedPaths.has(meta.path) && isSelectableEntry(meta));
    if (selected.length === 0) {
      s.phase = 'ready';
      pushRenderFor(s, panel);
      return;
    }

    const hidden = selected.filter((meta) => !visiblePaths.has(meta.path)).length;
    const hasMissing = selected.some((meta) => meta.wcStatus === 'missing');
    if (hasMissing || hidden > 0) {
      const review = buildReviewMessage(selected, hidden, hasMissing);
      const paths = selected.map((meta) => meta.wcStatus === 'missing' ? '[删除] ' + meta.path : meta.path);
      const confirmed = await confirmPaths(review, paths, strings.commit.continueButton, 'commit');
      if (!handle || handle.sessionId !== sessionId) {
        return;
      }
      if (!confirmed) {
        s.phase = 'ready';
        pushRenderFor(s, panel);
        return;
      }
    }

    // 提交前远端检查与冲突阻止（M1 口径）。
    const registry = getOperationRegistry();
    if (s.remoteIncluded) {
      const outcome = await remoteCheckBeforeCommitPanel(target, svnPath);
      if (outcome !== 'checked') {
        // 更新/取消/冲突都不发起提交：释放操作登记，避免阻塞同副本后续提交。
        s.phase = 'ready';
        pushRenderFor(s, panel);
        if (outcome === 'updateOnly' || outcome === 'conflict' || outcome === 'updated') {
          await loadSession(panel.sessionId, target, { initial: false });
        }
        return;
      }
    }

    // 操作登记：同副本互斥；写入失败（持久化异常）不发起提交。
    const begin = await registry.begin({
      wcRoot: s.wcRoot,
      targetRelPath: serializeTargetArgs(s.targetArgs),
      nodeKind: 'dir',
      baseRevision: commitBaseAgainst,
      explicitPaths: selected.map((meta) => meta.path),
      // 记录按所在面板分类（commit）：漏传会走无 kind 兜底、被 P1 误核。
      kind: 'commit',
    });
    if (!begin.ok) {
      // 判别联合收窄：busy 分支才有 heldBy（本调用不传 operationId，其他分支不可达）。
      const heldPhase = begin.reason === 'busy' ? begin.heldBy.phase : begin.reason;
      s.phase = 'ready';
      s.error = format(strings.panel.operationHeldBusy, { phase: heldPhase });
      pushRenderFor(s, panel);
      return;
    }
    operationId = begin.operationId;
    activeOperationId = operationId;
    const commitScope = await resolveCommitAuthScope(sessionId, svnPath, s.wcRoot);

    // missing → svn delete --force（纯本地工作副本登记删除，确认已涵盖在范围确认中）。
    for (const meta of selected.filter((item) => item.wcStatus === 'missing')) {
      const args = ['delete', '--force', '--', escapePeg(meta.path)];
      await runOrThrow(svnPath, args, {
        ...runOptions(s.wcRoot),
        onExit: logCommand(svnPath, args, s.wcRoot, 'commit'),
      });
      s.missingPrepared.push(meta.path);
    }

    // 待添加：目录 --depth empty 只登记节点，勾选子项逐个登记；父目录先加。
    const toAdd = selected.filter((meta) => meta.group === 'unversioned');
    if (toAdd.length > 0) {
      const plan = [...toAdd]
        .map((meta) => meta.path)
        .sort((a, b) => segmentCount(a) - segmentCount(b) || (a < b ? -1 : a > b ? 1 : 0));
      for (const path of plan) {
        const args = ['add', '--depth', 'empty', '--', escapePeg(path)];
        try {
          await runOrThrow(svnPath, args, {
            ...runOptions(s.wcRoot),
            onExit: logCommand(svnPath, args, s.wcRoot, 'commit'),
          });
          s.addedPrepared.push(path);
        } catch (err) {
          // 添加失败不继续提交；已添加项保留 A 状态并解释。收口（finish）
          // 先行：面板关闭/重开不影响登记释放，重读只服务 UI。
          await registry.finish(operationId);
          if (activeOperationId === operationId) {
            activeOperationId = undefined;
          }
          const failureText = `${svnFailureDetail(err)}\n${strings.panel.addFailedDetail}`;
          await loadSession(panel.sessionId, target, { initial: false });
          if (session) {
            session.phase = 'ready';
            session.error = failureText;
            session.errorKind = 'add';
            pushRender();
          }
          showOutputOnError('commit');
          return;
        }
      }
    }

    // 分批提交：每批成功即时记录 revision（操作注册表持久化）。
    s.phase = 'committing';
    pushRenderFor(s, panel);
    // 非递归提交时，新父目录必须先于子项进入版本库。
    const paths = selected.map((meta) => meta.path).sort((a, b) => segmentCount(a) - segmentCount(b));
    const revisions: number[] = [];
    const committed: string[] = [];
    let failure: unknown;
    let unknown = false;
    const tmpDir = mkdtempSync(join(tmpdir(), 'svn-anywhere-commit-'));
    try {
      const messageFile = join(tmpDir, 'message.txt');
      writeFileSync(messageFile, s.message, 'utf8');
      for (let offset = 0; offset < paths.length; offset += COMMIT_BATCH_SIZE) {
        const batch = paths.slice(offset, offset + COMMIT_BATCH_SIZE);
        const args = buildCommitArgs(messageFile, batch);
        try {
          const result = await runOrThrow(svnPath, args, {
            ...runOptions(s.wcRoot),
            ...authRunOptions(commitScope, undefined, 'commit'),
            onExit: logCommand(svnPath, args, s.wcRoot, 'commit'),
            onCredentialRetry: (retryArgs) => logCommand(svnPath, retryArgs, s.wcRoot, 'commit'),
          });
          logLine(result.stdout.trimEnd(), 'commit');
          const revision = parseCommitOutput(result.stdout).revision;
          if (revision !== undefined) {
            revisions.push(revision);
            committed.push(...batch);
            await registry.markPhase(operationId, 'committing', {
              knownRevisions: [...revisions],
              committedPaths: [...committed],
            });
          }
        } catch (err) {
          if (err instanceof SvnError && (err.code === 'TIMEOUT' || err.code === 'SPAWN_ERROR' || err.code === 'CANCELLED')) {
            unknown = true;
          } else if (
            s.message.trim() === '' &&
            err instanceof SvnError &&
            /empty commit|空日志/i.test(err.message)
          ) {
            // 空说明兜底（M1 保留）：-m "" 重试一次。
            const retryArgs = buildCommitArgs(undefined, batch);
            try {
              const result = await runOrThrow(svnPath, retryArgs, {
                ...runOptions(s.wcRoot),
                ...authRunOptions(commitScope, undefined, 'commit'),
                onExit: logCommand(svnPath, retryArgs, s.wcRoot, 'commit'),
                onCredentialRetry: (retryArgs2) => logCommand(svnPath, retryArgs2, s.wcRoot, 'commit'),
              });
              logLine(result.stdout.trimEnd(), 'commit');
              const revision = parseCommitOutput(result.stdout).revision;
              if (revision !== undefined) {
                revisions.push(revision);
                committed.push(...batch);
                await registry.markPhase(operationId, 'committing', {
                  knownRevisions: [...revisions],
                  committedPaths: [...committed],
                });
              }
              continue;
            } catch (retryErr) {
              if (retryErr instanceof SvnError && (retryErr.code === 'TIMEOUT' || retryErr.code === 'SPAWN_ERROR' || retryErr.code === 'CANCELLED')) {
                unknown = true;
              } else {
                failure = retryErr;
              }
              break;
            }
          } else {
            failure = err;
          }
          if (unknown || failure !== undefined) {
            break;
          }
        }
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }

    if (unknown) {
      // 结果未知：保留操作记录并冻结写意图，只允许核实；已成功批次的
      // 路径与 revision 一并落盘，核实「已提交」时据此精确回显。
      await registry.markPhase(operationId, 'unknown', {
        knownRevisions: [...revisions],
        ...(committed.length > 0 ? { committedPaths: [...committed] } : {}),
      });
      s.phase = 'unknown';
      s.error = null;
      if (committed.length > 0) {
        s.result = { kind: 'partial', revisions, committedIds: committed.map((path) => path) };
      }
      pushRenderFor(s, panel);
      showOutputOnError('commit');
      return;
    }

    if (failure !== undefined && committed.length === 0) {
      // 确认失败（服务端拒绝）：说明与勾选保留，可重试。failed-unconfirmed
      // 后随即 finish（终态收口、解除限制）。
      await registry.finalizeOperation(operationId, 'failed-unconfirmed');
      if (activeOperationId === operationId) {
        activeOperationId = undefined;
      }
      s.phase = 'ready';
      const failureText = svnFailureDetail(failure);
      s.error = failureText;
      pushRenderFor(s, panel);
      showOutputOnError('commit');
      // Toast 首行优先中文摘要（可分类错误）；未分类保持原首行。
      void vscode.window.showErrorMessage(describeSvnError(failure) ?? errorFirstLine(failureText));
      return;
    }

    if (failure !== undefined && committed.length > 0) {
      // 部分成功：记录每批 revision；重试前先刷新实际状态。
      s.result = { kind: 'partial', revisions, committedIds: committed };
      s.phase = 'ready';
      s.error = svnFailureDetail(failure);
      await finishCommitRefresh(registry, s, panel, sessionId, operationId, false);
      return;
    }

    // 全部成功：记录历史、清空说明、成功卡片、提交后刷新。
    if (s.message.trim() !== '') {
      s.history = [s.message, ...s.history.filter((item) => item !== s.message)].slice(0, MAX_HISTORY);
      await saveHistory(s.wcRoot, s.history);
    }
    s.message = '';
    s.result = { kind: 'success', revisions, committedIds: committed };
    s.addedPrepared = [];
    s.missingPrepared = [];
    await finishCommitRefresh(registry, s, panel, sessionId, operationId, true);
  } catch (err) {
    // 收口先于任何会话判定（面板关闭/重开不阻断登记释放）：超时/取消与
    // 任何非 SvnError 的意外异常（防御性保留）统一按 unknown 冻结——不得
    // 把记录留在 committing/prepared 让运行登记永真；服务端拒绝（SvnError）
    // 则 finish 解除限制。
    const processLevel =
      !(err instanceof SvnError) || err.code === 'TIMEOUT' || err.code === 'SPAWN_ERROR' || err.code === 'CANCELLED';
    if (operationId) {
      const registry = getOperationRegistry();
      if (processLevel) {
        // 准备阶段（missing 登记/添加）进程级失败无法证明未提交，按结果未知冻结。
        await registry.markPhase(operationId, 'unknown');
      } else {
        await registry.finalizeOperation(operationId, 'failed-unconfirmed');
        if (activeOperationId === operationId) {
          activeOperationId = undefined;
        }
      }
    }
    if (panel.sessionId !== sessionId) {
      // 会话已切换：旧会话的 UI 写入交给空转丢弃，不再向新会话推帧。
      return;
    }
    s.phase = processLevel ? 'unknown' : 'ready';
    const failureText = svnFailureDetail(err);
    s.error = failureText;
    pushRenderFor(s, panel);
    showOutputOnError('commit');
    if (s.phase !== 'unknown') {
      void vscode.window.showErrorMessage(describeSvnError(err) ?? errorFirstLine(failureText));
    }
  }
}

function segmentCount(path: string): number {
  return path === '.' ? 0 : path.split('/').length;
}

function errorFirstLine(message: string): string {
  return message.split('\n')[0]?.slice(0, 300) ?? message;
}

/**
 * 提交后的收口与刷新。收口（finish）先于任何 UI 判定执行：成功（含部分
 * 成功）到达本函数即结束操作登记——成功批次 revision 已逐批落盘并在结果
 * 中回显，剩余项作为新的提交重试，不得被自身记录以 busy 阻塞；面板被
 * 原生关闭后收口照常完成，刷新失败进入 stale（不引导盲目重提）。
 */
async function finishCommitRefresh(
  registry: OperationRegistry,
  s: CommitSessionState,
  panel: PanelHandle,
  sessionId: string,
  operationId: string,
  success: boolean,
): Promise<void> {
  const svnPath = readSvnPath();
  await registry.finish(operationId);
  if (activeOperationId === operationId) {
    activeOperationId = undefined;
  }
  logLine(strings.commit.refreshHeader, 'commit');
  try {
    const after = await runStatus(svnPath, s.targetArgs, runOptions(s.wcRoot));
    writeStatusReport(after, 'commit');
    const committedPaths = new Set(s.result?.committedIds ?? []);
    s.selectedPaths = new Set([...s.selectedPaths].filter((path) => !committedPaths.has(path)));
    s.missingPrepared = s.missingPrepared.filter((path) =>
      after.entries.some((entry) => entry.path === path && entry.wcStatus === 'missing'),
    );
    s.addedPrepared = s.addedPrepared.filter((path) =>
      after.entries.some((entry) => entry.path === path && entry.wcStatus !== 'normal'),
    );
    // 用重读数据重建面板（保留说明与仍有效的勾选）；面板已销毁/会话已
    // 切换时重读由 loadSession 自身守卫拦截，旧会话帧交给空转丢弃。
    const keepResult = s.result;
    const keepPrepared = { added: s.addedPrepared, missing: s.missingPrepared };
    if (panel.sessionId === sessionId) {
      await loadSession(panel.sessionId, targetOf(s), { initial: false });
      if (session) {
        session.result = keepResult;
        session.addedPrepared = keepPrepared.added;
        session.missingPrepared = keepPrepared.missing;
        if (!success) {
          session.phase = 'ready';
        }
        pushRender();
      }
    }
    if (keepResult) {
      const revisions = (keepResult.revisions ?? []).map((revision) => `r${revision}`).join('、');
      void vscode.window.showInformationMessage(
        revisions
          ? format(strings.panel.commitSuccessToast, { revisions })
          : strings.commit.committedNoRevision,
      );
    }
  } catch (err) {
    // 提交成功（含部分成功）但刷新失败：明确已提交，重读后才能再次提交。
    s.phase = 'stale';
    s.error = svnFailureDetail(err);
    pushRenderFor(s, panel);
    showOutputOnError('commit');
    // 提交本身已成功：即使刷新失败也要回显 revision，不把刷新失败误读为提交失败。
    const committedResult = s.result;
    if (committedResult) {
      const revisions = (committedResult.revisions ?? []).map((revision) => `r${revision}`).join('、');
      void vscode.window.showInformationMessage(
        revisions ? format(strings.panel.commitSuccessToast, { revisions }) : strings.commit.committedNoRevision,
      );
    }
  }
}

/** 面板内提交前远端检查：返回 cancelled/updateOnly/conflict/updated/checked。 */
async function remoteCheckBeforeCommitPanel(
  target: WcTargetGroup,
  svnPath: string,
): Promise<'cancelled' | 'updateOnly' | 'conflict' | 'updated' | 'checked'> {
  if (!session || !handle) {
    return 'cancelled';
  }
  const targetArgs = session.targetArgs;
  const remote = await runRemoteStatusWithAuth(session.sessionId, svnPath, targetArgs, target);
  const remoteChanges = remoteChangedEntries(remote);
  commitBaseAgainst = remote.against;
  logLine(
    format(strings.commitCheck.remoteSummary, {
      count: String(remoteChanges.length),
      against: remote.against === undefined ? '—' : String(remote.against),
    }),
    'commit',
  );
  if (remoteChanges.length === 0) {
    return 'checked';
  }
  const choice = await vscode.window.showWarningMessage(
    format(strings.commitCheck.confirmTitle, { count: String(remoteChanges.length) }),
    { modal: true },
    strings.commitCheck.updateAndContinue,
    strings.commitCheck.updateOnly,
    strings.commitCheck.cancel,
  );
  if (choice === undefined || choice === strings.commitCheck.cancel) {
    return 'cancelled';
  }
  // 「更新并继续」更新会话全部目标（多目标一次携带；输出按目标逐项可见）。
  const result = await performUpdatePaths(
    target.wcRoot,
    session.targetArgs,
    summarizePaths(session.targetArgs),
    svnPath,
  );
  const unresolved =
    result.conflicts.length === 0 && Object.values(result.conflictSummary ?? {}).some((n) => (n ?? 0) > 0);
  if (result.conflicts.length > 0 || unresolved) {
    const paths = result.conflicts.length > 0
      ? result.conflicts.join('、')
      : strings.commitCheck.conflictPathsFallback;
    // 冲突仍是提交阻止条件：提示同时提供 P7 入口，只打开冲突面板并把本次
    // 检查更新目标的范围交给它（P7 重新真实扫描），不自动 resolve、不自动
    // 标记已解决。非模态提示不阻塞提交链路返回（面板随即回到 ready 并重读）。
    const openConflicts = strings.commitCheck.openConflictsButton;
    const scopeRelPath = updateConflictScope(session.targetArgs);
    void vscode.window
      .showWarningMessage(format(strings.commitCheck.blockedByConflicts, { paths }), openConflicts)
      .then((choice) => {
        if (choice === openConflicts) {
          void openConflictTarget({ source: 'update', wcRoot: target.wcRoot, scopeRelPath });
        }
      });
    return 'conflict';
  }
  return choice === strings.commitCheck.updateAndContinue ? 'updated' : 'updateOnly';
}

function buildReviewMessage(
  selected: CommitEntryMeta[],
  hidden: number,
  hasMissing: boolean,
): string {
  const lines: string[] = [strings.panel.reviewTitle];
  lines.push(format(strings.panel.reviewTotal, { count: String(selected.length) }));
  if (hidden > 0) {
    lines.push(format(strings.panel.reviewHiddenSuffix, { count: String(hidden) }));
  }
  if (selected.some((meta) => meta.group === 'unversioned')) {
    lines.push(strings.panel.reviewAddNote);
  }
  if (selected.some((meta) => meta.kind === 'dir' && meta.props === 'modified')) {
    lines.push(strings.panel.reviewDirPropNote);
  }
  if (selected.some((meta) => meta.kind === 'dir' && ['unversioned', 'added'].includes(meta.wcStatus))) {
    lines.push(strings.panel.reviewDirAddNote);
  }
  if (selected.some((meta) => meta.kind === 'dir' && ['deleted', 'missing'].includes(meta.wcStatus))) {
    lines.push(strings.panel.reviewDirDeleteNote);
  }
  if (hasMissing) {
    lines.push(strings.panel.reviewMissingNote);
  }
  return lines.join('\n');
}

/* --------------------------- 结果未知核实 --------------------------- */

/**
 * 核实结果未知：重读本地与远端状态对照操作记录。
 * 判定不依赖提交前基准（remoteCheck 关闭时无 against 基准），改用
 * 「显式路径的远端状态」对照：若我们的提交已入库，这些路径必然在
 * 远端出现新变化（本地 BASE 仍落后）。
 * - 本地全部显式路径已无变更 → 确认已提交（成功卡片，不重复提交）；
 * - 远端可读且显式路径无远端变化、本地仍是提交时修改 → 确认未提交，
 *   解锁允许重试（已登记的添加/删除可能已生效，提示核对）；
 * - 远端不可读，或显式路径出现远端变化但本地修改仍在（可能是本次
 *   提交已入库也可能是他人提交）→ 证据不唯一，继续冻结。
 */
async function resolveUnknown(sessionId: string): Promise<void> {
  if (!session || !handle || session.phase !== 'unknown') {
    return;
  }
  const registry = getOperationRegistry();
  const restriction = registry.writeRestriction(session.wcRoot);
  // 按 kind 分流的属性守卫（第二道防线）：foreign 记录本就不进 unknown 会话
  // （loadSession 分流），万一以 unknown 形态到达也不得被 P1 核实误终结——
  // vacuum 须先重新检测、checkout 的恢复线索不能丢、ignore 须回 P2 补协调。
  if (restriction && kindOf(restriction) !== 'commit') {
    return;
  }
  const svnPath = readSvnPath();
  const target = targetOf(session);
  session.phase = 'refreshing';
  pushRender();
  try {
    const status = await runStatus(svnPath, session.targetArgs, {
      ...runOptions(session.wcRoot),
      onExit: logCommand(svnPath, ['status', '--xml', ...session.targetArgs], session.wcRoot, 'commit'),
    });
    const explicit = restriction?.explicitPaths ?? [...session.selectedPaths];
    const stillDirty = explicit.filter((path) =>
      status.entries.some((entry) => entry.path === path && (entry.wcStatus !== 'normal' || entry.props === 'modified')),
    );
    let remoteChangedOnExplicit = false;
    let remoteReachable = false;
    try {
      const remote = await runRemoteStatusWithAuth(sessionId, svnPath, session.targetArgs, target);
      remoteReachable = true;
      const changedPaths = new Set(remoteChangedEntries(remote).map((entry) => entry.path));
      remoteChangedOnExplicit = explicit.some((path) => changedPaths.has(path));
    } catch {
      remoteReachable = false;
    }
    if (handle.sessionId !== sessionId) {
      return;
    }
    if (stillDirty.length === 0) {
      // 本地确认：显式路径全部干净说明客户端已确认提交结果。
      // 已提交集合优先取操作记录中逐批确认的路径（部分成功拆批时后续
      // 批次可能实际未提交、被人工还原，不能随全量显式路径一起夸大）；
      // 记录无已确认路径时回退显式路径集合（单批行为不变）。
      const revisions = restriction?.knownRevisions ?? [];
      const committedIds = restriction?.committedPaths?.length ? restriction.committedPaths : explicit;
      await registry.finish(restriction?.operationId ?? activeOperationId ?? '');
      activeOperationId = undefined;
      handle.toast(
        'info',
        format(strings.panel.verifyCommitted, { revisions: revisions.map((r) => `r${r}`).join('、r') || '—' }),
      );
      const verified: CommitSessionState['result'] = { kind: 'success', revisions, committedIds };
      // unknown 期 busy=false、目标可切换：用已核对的会话 ID 重读，
      // loadSession 入口校验拦截切换后的迟到执行。
      await loadSession(sessionId, target, { initial: false });
      if (session) {
        session.result = verified;
        pushRender();
      }
      return;
    }
    if (remoteReachable && !remoteChangedOnExplicit) {
      // 远端可读且显式路径无远端变化：本次提交未入库，确认未提交，解锁重试。
      await registry.markPhase(restriction?.operationId ?? activeOperationId ?? '', 'failed-unconfirmed');
      activeOperationId = undefined;
      session.phase = 'ready';
      handle.toast('info', strings.panel.verifyNotCommitted);
      await loadSession(sessionId, target, { initial: false });
      return;
    }
    // 远端不可读，或显式路径出现远端变化但本地修改仍在：证据不唯一，继续冻结。
    handle.toast('info', strings.panel.verifyStillUnknown);
    session.phase = 'unknown';
    pushRender();
  } catch (err) {
    if (handle.sessionId !== sessionId) {
      return;
    }
    session.phase = 'unknown';
    session.error = svnFailureDetail(err);
    pushRender();
  }
}

/* ------------------------------ 关闭面板 ------------------------------ */

async function closePanel(): Promise<void> {
  const panel = handle;
  if (!session) {
    panel?.dispose();
    return;
  }
  if (sessionChanged(session)) {
    const ok = await vscode.window.showWarningMessage(
      strings.panel.closeDiscardTitle,
      { modal: true, detail: strings.panel.closeDiscardDetail },
      strings.commit.continueButton,
    );
    if (ok !== strings.commit.continueButton) {
      return;
    }
    if (handle !== panel) {
      return;
    }
    discardOnDispose = true;
  }
  panel?.dispose();
}
