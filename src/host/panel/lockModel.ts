/**
 * 文件锁面板的会话状态与渲染态派生（纯函数，不依赖 vscode）。
 *
 * 会话保存目录入口的直属文件列表（files，读取/刷新时整体替换）与选中行的
 * 远端查询结果。远端锁只在选中文件后查询，查询前不判定归属：
 * - 没有本地令牌的文件显示「待查询」，有本地令牌的显示「本地有锁，待核实」
 *   ——被夺锁的副本仍保留旧令牌，本地令牌不能单独作为本副本持锁的依据；
 * - 查询返回后按远端令牌与本地令牌的对照改写为本副本持锁 / 其他副本持锁 /
 *   未锁定 / 待重试。
 *
 * 状态异常的条目：schedule=add 尚未进入仓库，不查询远端、没有任何锁操作；
 * 已计划删除、被替换或本地缺失的版本化文件仍可查询远端锁、解锁与强制解锁，
 * 不提供锁定文件与夺锁。动作可用性全部由查询结果派生，查询返回之前不提供
 * 锁操作。
 */
import {
  classifyLockFailure,
  type DirectoryFileEntry,
  type LockFailure,
  type RemoteLockResult,
  type SvnLockInfo,
} from '../../core/fileLock';
import { format, strings } from '../i18n';
import type {
  ActionSpec,
  BannerSpec,
  DetailSectionSpec,
  FooterSpec,
  PanelState,
  TableSpec,
  TableRowSpec,
} from './state';

const t = strings.lockPanel;

export type LockPhase = 'loading' | 'loadError' | 'ready' | 'saving';

/** 备注输入字段的稳定 ID（syncInput 的 fieldId，参与输入序号防回退）。 */
export const LOCK_COMMENT_FIELD_ID = 'lock-comment';

/**
 * 远端状态单元格：查询前只有 待查询 / 本地有锁，待核实 / 查询中 / 尚未提交
 * 四种初值；查询返回后改写为 后四种结论（或 待重试 / 目标已不存在）。
 */
export type RemoteLockCell =
  | 'unqueried'
  | 'localPending'
  | 'querying'
  | 'notApplicable'
  | 'own'
  | 'other'
  | 'unlocked'
  | 'retry'
  | 'gone';

/** 列表中的一个直属文件条目（id 即 SVN 回显 path，稳定行标识）。 */
export interface LockFileEntry {
  id: string;
  /** SVN 回显 path（相对入口目录的名字）。 */
  path: string;
  /** 相对副本根的执行路径（读取远端、写入与磁盘判定共用）。 */
  relPath: string;
  /** 仓库真实 URL（编码形态），远端锁查询按它执行。 */
  url: string;
  schedule: string;
  /** 本副本记录的锁令牌；没有则 undefined。 */
  localToken?: string;
  /** 磁盘上文件已缺失（info 仍是 normal 的手工删除也要标出）。 */
  localMissing: boolean;
  remote: RemoteLockCell;
  /** 查询返回的远端锁（own/other 时有值）。 */
  remoteLock?: SvnLockInfo;
  /** retry 时的失败消息。 */
  remoteError?: string;
}

export interface LockSession {
  sessionId: string;
  /** 副本根（realpath 后），svn 调用的工作目录。 */
  wcRoot: string;
  /** 目标绝对路径（目录入口或文件入口）。 */
  targetAbsPath: string;
  /** 相对副本根的入口目标（'.' 表示根）。 */
  targetRelPath: string;
  /** 入口形态：目录列出直属文件，文件单独成一条。 */
  entryKind: 'file' | 'dir';
  phase: LockPhase;
  /**
   * 锁动作受理后、登记前的在途标志（确认、远端重读与派发前快照）。这几步
   * 是异步的，计入忙碌后再次发起会被守卫拒绝，不会出现两个流程争同一次
   * 登记、后到者把正在写入的面板误标为只读。
   */
  actionPending: boolean;
  /** 直属文件条目（按名称排序）；文件入口恒为单条。 */
  files: LockFileEntry[];
  /** 选中的行 id；null 表示未选中（详情给引导文案）。 */
  selectedId: string | null;
  /** 加锁备注草稿。 */
  draftComment: string;
  /** 横幅错误（读取失败、写入失败、锁已变化）。 */
  error: string | null;
  /** 错误分类（横幅标题派生）；读取失败按 phase 判定，不进该字段。 */
  errorKind?: 'write' | 'query';
  /** info 提示（已加锁/已解锁/已重新读取/已查询）。 */
  notice: string | null;
  /** 同资源存在写限制记录（其他操作未决）：锁操作禁用，只放行重读。 */
  restricted: boolean;
}

/* --------------------------- 会话派生 --------------------------- */

/** 面板是否处于不可打断阶段（列表读取、锁动作受理后的准备或锁写入在途）。 */
export function busyOf(session: LockSession): boolean {
  return session.phase === 'loading' || session.phase === 'saving' || session.actionPending;
}

export function selectedEntryOf(session: LockSession): LockFileEntry | undefined {
  return session.files.find((entry) => entry.id === session.selectedId);
}

/**
 * 远端锁查询结果的归类：远端令牌与本地令牌相同为本副本持锁，远端有锁而
 * 令牌不同或本地没有令牌为其他副本持锁，远端明确无锁为未锁定；查询失败
 * 待重试，远端节点已不存在单独标注。返回 null 表示结果不落地（missing）。
 */
export function classifyRemoteResult(
  entry: Pick<LockFileEntry, 'localToken'>,
  result: RemoteLockResult,
): Pick<LockFileEntry, 'remote' | 'remoteLock' | 'remoteError'> | null {
  if (result.status === 'missing') {
    return { remote: 'gone', remoteError: format(t.remoteGoneNote, {}) };
  }
  if (result.status === 'error') {
    return { remote: 'retry', remoteError: result.message };
  }
  if (result.lock === undefined) {
    return { remote: 'unlocked' };
  }
  if (entry.localToken !== undefined && result.lock.token === entry.localToken) {
    return { remote: 'own', remoteLock: result.lock };
  }
  return { remote: 'other', remoteLock: result.lock };
}

/** 从目录条目构造会话条目（磁盘缺失由控制器判定后传入）。 */
export function entryOfDirectoryItem(item: DirectoryFileEntry, dirRel: string, localMissing: boolean): LockFileEntry {
  return {
    id: item.path,
    path: item.path,
    relPath: dirRel === '.' ? item.path : `${dirRel}/${item.path}`,
    url: item.url,
    schedule: item.schedule,
    localToken: item.localToken,
    localMissing,
    remote: item.schedule === 'add' ? 'notApplicable' : item.localToken !== undefined ? 'localPending' : 'unqueried',
  };
}

/* --------------------------- 动作可用性 --------------------------- */

/** 详情与列表动作的可用性集合（查询返回之前不提供任何锁操作）。 */
export interface LockActionAvailability {
  canQuery: boolean;
  canLock: boolean;
  canSteal: boolean;
  canUnlock: boolean;
  canForceUnlock: boolean;
}

/**
 * 按条目状态派生动作可用性：
 * - schedule=add（尚未提交）：全部禁用，也不查询远端；
 * - 查询返回之前（待查询/待核实/查询中）：只有自动触发的查询，无操作；
 * - 查询失败（待重试）或远端节点已不存在：只允许重新查询；
 * - 正常条目：未锁定可加锁；其他副本持锁可夺锁与强制解锁；本副本持锁可
 *   普通解锁与强制解锁；
 * - 待删除/被替换/本地缺失：不提供加锁与夺锁，解锁与强制解锁照常。
 */
export function availabilityOf(entry: LockFileEntry): LockActionAvailability {
  const none: LockActionAvailability = {
    canQuery: false, canLock: false, canSteal: false, canUnlock: false, canForceUnlock: false,
  };
  if (entry.schedule === 'add') {
    return none;
  }
  if (entry.remote === 'unqueried' || entry.remote === 'localPending' || entry.remote === 'querying') {
    return none;
  }
  if (entry.remote === 'retry' || entry.remote === 'gone') {
    return { ...none, canQuery: true };
  }
  const abnormal = entry.schedule === 'delete' || entry.schedule === 'replace' || entry.localMissing;
  const canLock = entry.remote === 'unlocked' && !abnormal;
  return {
    canQuery: true,
    canLock,
    canSteal: entry.remote === 'other' && !abnormal,
    canUnlock: entry.remote === 'own',
    canForceUnlock: entry.remote === 'own' || entry.remote === 'other',
  };
}

/** 动作的禁用原因（可访问名称与 title）；可用时返回 undefined。 */
export function actionDisabledReason(
  entry: LockFileEntry,
  session: LockSession,
  action: 'query' | 'lock' | 'unlock' | 'steal' | 'forceUnlock',
): string | undefined {
  if (busyOf(session)) {
    return t.actionBlockedBusy;
  }
  if (session.restricted) {
    return t.actionBlockedRestricted;
  }
  switch (action) {
    case 'query':
      // 查询失败与远端不存在时只能重新查询：原因用于说明，按钮本身可点。
      if (entry.remote === 'retry') return t.actionBlockedQueryFailed;
      if (entry.remote === 'gone') return t.actionBlockedGone;
      return undefined;
    case 'lock':
      if (entry.schedule === 'add') return t.actionBlockedNotCommitted;
      if (entry.remote === 'retry') return t.actionBlockedQueryFailed;
      if (entry.remote === 'gone') return t.actionBlockedGone;
      if (abnormalEntry(entry)) return t.actionBlockedAbnormal;
      if (entry.remote === 'own' || entry.remote === 'other') return t.actionBlockedRemoteLocked;
      // 未锁定可用；其余是查询返回之前的初值。
      return entry.remote === 'unlocked' ? undefined : t.actionBlockedNotQueried;
    case 'steal':
      if (entry.schedule === 'add') return t.actionBlockedNotCommitted;
      if (abnormalEntry(entry)) return t.actionBlockedAbnormal;
      if (entry.remote === 'unlocked') return t.actionBlockedNothingToSteal;
      return entry.remote === 'other' ? undefined : t.actionBlockedNotQueried;
    case 'unlock':
      if (entry.remote === 'retry') return t.actionBlockedQueryFailed;
      if (entry.remote === 'gone') return t.actionBlockedGone;
      if (entry.remote === 'unlocked') return t.actionBlockedNotLocked;
      if (entry.remote === 'other') return t.actionBlockedNotOwn;
      return entry.remote === 'own' ? undefined : t.actionBlockedNotQueried;
    case 'forceUnlock':
      if (entry.remote === 'retry') return t.actionBlockedQueryFailed;
      if (entry.remote === 'gone') return t.actionBlockedGone;
      if (entry.remote === 'unlocked') return t.actionBlockedNotLocked;
      return entry.remote === 'own' || entry.remote === 'other' ? undefined : t.actionBlockedNotQueried;
  }
}

/** 待删除 / 被替换 / 本地缺失三类异常条目（不提供加锁与夺锁）。 */
export function abnormalEntry(entry: LockFileEntry): boolean {
  return entry.schedule === 'delete' || entry.schedule === 'replace' || entry.localMissing;
}

/* --------------------------- 展示派生 --------------------------- */

/** 远端状态单元格文本。 */
export function remoteStatusLabel(entry: LockFileEntry): string {
  switch (entry.remote) {
    case 'unqueried': return t.remotePendingQuery;
    case 'localPending': return t.remoteLocalPending;
    case 'querying': return t.remoteQuerying;
    case 'notApplicable': return t.remoteNotApplicable;
    case 'own': return t.remoteOwn;
    case 'other': return t.remoteOther;
    case 'unlocked': return t.remoteUnlocked;
    case 'retry': return t.remoteRetry;
    case 'gone': return t.remoteGone;
  }
}

/** 详情里的本地令牌说明：含本地残留失效令牌的注明。 */
export function localTokenDetailOf(entry: LockFileEntry): string {
  if (entry.localToken === undefined) {
    return t.detailLocalTokenNone;
  }
  const held = format(t.detailLocalTokenHeld, { token: entry.localToken });
  const stale = entry.remote === 'other' || entry.remote === 'unlocked' || entry.remote === 'gone';
  return stale ? format(t.detailLocalTokenStale, { token: entry.localToken }) : held;
}

/** 左侧表格：行 id 为条目 id，单选选中发 selectLockFile（rowSelectIntent 机制）。 */
export function lockTableOf(session: LockSession): TableSpec {
  const rows: TableRowSpec[] = session.files.map((entry) => {
    return {
      id: entry.id,
      cells: {
        name: entry.path,
        localToken: entry.localToken !== undefined ? t.localTokenYes : t.localTokenNone,
        remote: remoteStatusLabel(entry),
      },
      selected: entry.id === session.selectedId,
      selectionLabel: format(t.rowSelectLabel, { name: entry.path }),
      disabledReason: entry.schedule === 'add' ? t.actionBlockedNotCommitted : undefined,
    };
  });
  return {
    id: 'lock-file-list',
    columns: [
      { key: 'name', label: t.columnName },
      { key: 'localToken', label: t.columnLocalToken },
      { key: 'remote', label: t.columnRemote },
    ],
    sort: { key: 'name', direction: 'asc' },
    pagination: {
      page: 1,
      pageSize: Math.max(1, rows.length),
      total: rows.length,
      pageCount: 1,
    },
    rows,
    rowSelectIntent: 'selectLockFile',
    empty: {
      title: t.emptyTitle,
      detail: t.emptyDetail,
    },
  };
}

/** 详情动作集：按可用性渲染（详情层动作经 data-intent 转发，目标由宿主映射）。 */
export function detailActionsOf(session: LockSession): ActionSpec[] {
  const entry = selectedEntryOf(session);
  if (!entry) {
    return [];
  }
  const availability = availabilityOf(entry);
  const actions: ActionSpec[] = [];
  if (availability.canQuery) {
    actions.push({
      id: 'queryLock',
      label: t.actionQuery,
      disabled: busyOf(session) || session.restricted,
      disabledReason: actionDisabledReason(entry, session, 'query'),
    });
  }
  if (availability.canLock) {
    actions.push({
      id: 'lockFile',
      label: t.actionLock,
      disabled: busyOf(session) || session.restricted,
      disabledReason: actionDisabledReason(entry, session, 'lock'),
    });
  }
  if (availability.canUnlock) {
    actions.push({
      id: 'unlockFile',
      label: t.actionUnlock,
      disabled: busyOf(session) || session.restricted,
      disabledReason: actionDisabledReason(entry, session, 'unlock'),
    });
  }
  if (availability.canSteal) {
    actions.push({
      id: 'stealLock',
      label: t.actionSteal,
      disabled: busyOf(session) || session.restricted,
      disabledReason: actionDisabledReason(entry, session, 'steal'),
    });
  }
  if (availability.canForceUnlock) {
    actions.push({
      id: 'forceUnlock',
      label: t.actionForceUnlock,
      disabled: busyOf(session) || session.restricted,
      disabledReason: actionDisabledReason(entry, session, 'forceUnlock'),
    });
  }
  return actions;
}

/** 详情区：键值段（路径/URL/锁信息）+ 备注表单段 + 动作段。 */
export function detailOf(session: LockSession): PanelState['detail'] {
  const entry = selectedEntryOf(session);
  if (!entry) {
    return {
      title: t.detailLabel,
      sections: [{ kind: 'text', paragraphs: [session.phase === 'loading' ? t.summaryLoading : t.emptyDetail] }],
    };
  }
  const availability = availabilityOf(entry);
  const entries: Array<{ label: string; value: string; mono?: boolean }> = [
    { label: t.detailPath, value: entry.relPath, mono: true },
    { label: t.detailUrl, value: entry.url, mono: true },
    { label: t.detailRemoteStatus, value: remoteStatusLabel(entry) },
  ];
  const lock = entry.remoteLock;
  if (lock) {
    if (lock.owner !== undefined) {
      entries.push({ label: t.detailOwner, value: lock.owner });
    }
    if (lock.created !== undefined) {
      entries.push({ label: t.detailCreated, value: lock.created, mono: true });
    }
    if (lock.comment !== undefined && lock.comment !== '') {
      entries.push({ label: t.detailComment, value: lock.comment });
    }
  }
  entries.push({ label: t.detailLocalToken, value: localTokenDetailOf(entry), mono: true });
  if (entry.remoteError !== undefined) {
    entries.push({ label: t.remoteQueryFailed, value: entry.remoteError });
  }
  const sections: DetailSectionSpec[] = [
    { kind: 'kv', entries },
    {
      kind: 'form',
      form: {
        id: 'lock-comment-editor',
        busy: busyOf(session),
        fields: [
          {
            id: LOCK_COMMENT_FIELD_ID,
            label: t.commentFieldLabel,
            value: session.draftComment,
            type: 'textarea',
            disabled: busyOf(session) || session.restricted || !availability.canLock,
            placeholder: '',
            help: t.commentFieldHelp,
          },
        ],
      },
    },
  ];
  const actions = detailActionsOf(session);
  if (actions.length > 0) {
    sections.push({ kind: 'actions', actions });
  }
  return {
    title: entry.path,
    id: entry.id,
    sections,
  };
}

/** 页脚：摘要（读取/写入/失败/文件计数）。 */
export function footerOf(session: LockSession): FooterSpec {
  const summary = session.phase === 'loading'
    ? t.summaryLoading
    : session.phase === 'saving' || session.actionPending
      ? t.summarySaving
      : session.phase === 'loadError'
        ? t.summaryLoadError
        : format(t.summaryCount, { count: String(session.files.length) });
  return { summary };
}

function bannersOf(session: LockSession): BannerSpec[] {
  const banners: BannerSpec[] = [];
  if (session.restricted) {
    banners.push({
      id: 'restricted',
      level: 'warn',
      title: t.restrictionTitle,
      detail: t.restrictionDetail,
      dismissable: false,
      actions: [{ id: 'refresh', label: t.reload }],
    });
  }
  if (session.error) {
    const title = session.phase === 'loadError'
      ? t.loadErrorTitle
      : session.errorKind === 'query'
        ? t.queryErrorTitle
        : t.writeErrorTitle;
    banners.push({
      id: 'error',
      level: 'error',
      title,
      detail: session.error,
      preformatted: true,
      actions: session.phase === 'loadError' ? [{ id: 'refresh', label: t.reload }] : undefined,
    });
  }
  if (session.notice) {
    banners.push({ id: 'notice', level: 'info', title: session.notice });
  }
  return banners;
}

/** 目标展示名：副本根目录名 + 相对路径（复用通用 targetLabel 模板）。 */
export function targetLabelOf(session: LockSession): string {
  const rel = session.targetRelPath === '.' ? '' : session.targetRelPath;
  const rootName = session.wcRoot.split('/').filter(Boolean).slice(-1)[0] ?? session.wcRoot;
  return rel === ''
    ? format(strings.panel.targetLabelRoot, { name: rootName })
    : format(strings.panel.targetLabelPath, { name: rootName, rel });
}

/** 锁写命令失败归类 → 横幅文案（基线落后提示先更新、被他人持有带持有人等）。 */
export function lockFailureMessage(failure: LockFailure): string {
  switch (failure.kind) {
    case 'staleBase': return t.failStaleBase;
    case 'alreadyLocked': return format(t.failAlreadyLocked, {
      owner: failure.owner ?? t.confirmOwnerUnknown,
    });
    case 'notAuthorized': return t.failNotAuthorized;
    case 'tokenReplaced': return t.failTokenReplaced;
    case 'invalidTarget': return t.failInvalidTarget;
    case 'missingNode': return t.failMissingNode;
    default: return t.failOther;
  }
}

/** 未归类失败的原始文本（与其他失败文案一起进横幅 detail）。 */
export function lockFailureDetail(failure: LockFailure, rawMessage: string): string {
  return failure.kind === 'other' ? rawMessage : `${lockFailureMessage(failure)}\n${rawMessage}`;
}

/** 会话状态 → 面板渲染态（表格、详情、页脚与横幅全量派生）。 */
export function buildLockPanelState(session: LockSession): PanelState {
  return {
    sessionId: session.sessionId,
    title: t.panelTitle,
    targetLabel: targetLabelOf(session),
    revision: 0,
    formRevision: 0,
    busy: busyOf(session),
    writeLocked: session.restricted,
    banners: bannersOf(session),
    headerActions: [{ id: 'refresh', label: t.reload, disabled: busyOf(session) }],
    layout: {
      layout: 'master-detail',
      masterLabel: t.masterLabel,
      detailLabel: t.detailLabel,
      masterScrollKey: 'lock-file-list',
      detailScrollKey: 'lock-detail',
    },
    table: lockTableOf(session),
    detail: detailOf(session),
    footer: footerOf(session),
  };
}

/** classifyLockFailure 的模型侧再导出（控制器与测试共用一条归类路径）。 */
export { classifyLockFailure };
