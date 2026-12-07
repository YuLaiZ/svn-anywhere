/**
 * 文件锁面板纯模型的渲染态派生测试（不依赖 vscode 与 svn）：目录入口的
 * 列表状态（待查询/本地有锁待核实/尚未提交/查询结论）、异常条目（待删除、
 * 被替换、本地缺失）的动作可见性、详情形态、各动作禁用原因的文案口径、
 * 忙碌与写入受限时的禁用。
 */
import { describe, expect, it } from 'vitest';
import {
  abnormalEntry,
  actionDisabledReason,
  availabilityOf,
  buildLockPanelState,
  classifyRemoteResult,
  detailActionsOf,
  detailOf,
  entryOfDirectoryItem,
  localTokenDetailOf,
  lockFailureMessage,
  lockTableOf,
  type LockFileEntry,
  type LockSession,
} from '../src/host/panel/lockModel';
import { format, strings } from '../src/host/i18n';

const t = strings.lockPanel;

/** 目录入口的就绪会话基线（条目由用例自行替换）。 */
function dirSession(entries: ReturnType<typeof entryOfDirectoryItem>[], overrides: Partial<LockSession> = {}): LockSession {
  return {
    sessionId: 's1',
    wcRoot: '/wc',
    targetAbsPath: '/wc/trunk',
    targetRelPath: 'trunk',
    entryKind: 'dir',
    phase: 'ready',
    files: entries,
    selectedId: entries[0]?.id ?? null,
    draftComment: '',
    error: null,
    notice: null,
    restricted: false,
    actionPending: false,
    ...overrides,
  };
}

const normalEntry = entryOfDirectoryItem(
  { path: 'a.txt', url: 'file://r/trunk/a.txt', kind: 'file', schedule: 'normal' },
  'trunk',
  false,
);

describe('目录入口的列表状态', () => {
  it('无本地令牌的文件显示待查询，有本地令牌显示本地有锁，待核实；都不提前显示归属', () => {
    const queried = entryOfDirectoryItem(
      { path: 'a.txt', url: 'file://r/trunk/a.txt', kind: 'file', schedule: 'normal', localToken: 'opaquelocktoken:t1' },
      'trunk',
      false,
    );
    const session = dirSession([queried]);
    const table = lockTableOf(session);
    expect(table.rows[0].cells.remote).toBe(t.remoteLocalPending);
    // 查询前不提供锁操作，也没有「未锁定 / 本副本持锁」字样。
    expect(table.rows[0].cells.localToken).toBe(t.localTokenYes);
    expect(availabilityOf(queried)).toEqual({
      canQuery: false, canLock: false, canSteal: false, canUnlock: false, canForceUnlock: false,
    });
  });

  it('没有本地令牌的文件显示待查询', () => {
    const session = dirSession([normalEntry]);
    expect(lockTableOf(session).rows[0].cells.remote).toBe(t.remotePendingQuery);
    expect(lockTableOf(session).rows[0].cells.localToken).toBe(t.localTokenNone);
  });

  it('schedule=add 的条目显示尚未提交且不查询远端', () => {
    const added = entryOfDirectoryItem(
      { path: 'added.txt', url: 'file://r/trunk/added.txt', kind: 'file', schedule: 'add' },
      'trunk',
      false,
    );
    expect(lockTableOf(dirSession([added])).rows[0].cells.remote).toBe(t.remoteNotApplicable);
    expect(availabilityOf(added)).toEqual({
      canQuery: false, canLock: false, canSteal: false, canUnlock: false, canForceUnlock: false,
    });
  });

  it('查询返回后按远端与本地令牌对照改写为本副本持锁、其他副本持锁、未锁定与待重试', () => {
    const own = entryOfDirectoryItem(
      { path: 'a.txt', url: 'file://r/a', kind: 'file', schedule: 'normal', localToken: 't1' },
      'trunk',
      false,
    );
    expect(classifyRemoteResult(own, { status: 'ok', lock: { token: 't1', owner: 'u' } })?.remote).toBe('own');
    // 令牌不同：其他副本持锁（即使本地没有令牌）。
    expect(classifyRemoteResult(own, { status: 'ok', lock: { token: 't2', owner: 'u' } })?.remote).toBe('other');
    const noLocal = entryOfDirectoryItem(
      { path: 'b.txt', url: 'file://r/b', kind: 'file', schedule: 'normal' },
      'trunk',
      false,
    );
    expect(classifyRemoteResult(noLocal, { status: 'ok', lock: { token: 't9', owner: 'u' } })?.remote).toBe('other');
    expect(classifyRemoteResult(noLocal, { status: 'ok' })?.remote).toBe('unlocked');
    expect(classifyRemoteResult(noLocal, { status: 'error', message: 'boom' })?.remote).toBe('retry');
    expect(classifyRemoteResult(noLocal, { status: 'missing' })?.remote).toBe('gone');
  });

  it('表格行带行 ID、选中态与可访问名称', () => {
    const other = entryOfDirectoryItem(
      { path: 'b.txt', url: 'file://r/b', kind: 'file', schedule: 'normal' },
      'trunk',
      false,
    );
    const session = dirSession([normalEntry, other]);
    session.selectedId = 'b.txt';
    const table = lockTableOf(session);
    expect(table.rows.map((row) => row.id)).toEqual(['a.txt', 'b.txt']);
    expect(table.rows[1].selected).toBe(true);
    expect(table.rows[1].selectionLabel).toBe(formatRowLabel('b.txt'));
    expect(table.rowSelectIntent).toBe('selectLockFile');
  });

  it('空目录显示空态', () => {
    const session = dirSession([]);
    const table = lockTableOf(session);
    expect(table.empty.title).toBe(t.emptyTitle);
    expect(table.rows).toHaveLength(0);
  });
});

describe('异常条目的动作可见性', () => {
  it('待删除、被替换与本地缺失的条目可查询、解锁与强制解锁，不能加锁与夺锁', () => {
    for (const schedule of ['delete', 'replace']) {
      const entry = entryOfDirectoryItem(
        { path: 'x.txt', url: 'file://r/x', kind: 'file', schedule },
        'trunk',
        false,
      );
      const own = { ...entry, remote: 'own' as const, remoteLock: { token: 't', owner: 'u' } };
      const availability = availabilityOf(own);
      expect(abnormalEntry(own)).toBe(true);
      expect(availability.canQuery).toBe(true);
      expect(availability.canUnlock).toBe(true);
      expect(availability.canForceUnlock).toBe(true);
      expect(availability.canLock).toBe(false);
      expect(availability.canSteal).toBe(false);
    }
    const missing = { ...normalEntry, localMissing: true, remote: 'other' as const, remoteLock: { token: 't2', owner: 'u2' } };
    const availability = availabilityOf(missing);
    expect(abnormalEntry(missing)).toBe(true);
    expect(availability.canQuery).toBe(true);
    expect(availability.canUnlock).toBe(false);
    expect(availability.canForceUnlock).toBe(true);
    expect(availability.canLock).toBe(false);
    expect(availability.canSteal).toBe(false);
  });

  it('正常条目按查询结论派生：未锁定可加锁、其他副本持锁可夺锁与强制解锁、本副本持锁可解锁', () => {
    expect(availabilityOf({ ...normalEntry, remote: 'unlocked' })).toEqual({
      canQuery: true, canLock: true, canSteal: false, canUnlock: false, canForceUnlock: false,
    });
    expect(availabilityOf({ ...normalEntry, remote: 'other', remoteLock: { token: 't', owner: 'u' } })).toEqual({
      canQuery: true, canLock: false, canSteal: true, canUnlock: false, canForceUnlock: true,
    });
    expect(availabilityOf({ ...normalEntry, remote: 'own', remoteLock: { token: 't', owner: 'u' } })).toEqual({
      canQuery: true, canLock: false, canSteal: false, canUnlock: true, canForceUnlock: true,
    });
    // 查询失败只允许重试查询；查询前没有任何锁操作。
    expect(availabilityOf({ ...normalEntry, remote: 'retry' })).toEqual({
      canQuery: true, canLock: false, canSteal: false, canUnlock: false, canForceUnlock: false,
    });
  });
});

describe('详情形态', () => {
  it('其他副本持锁时显示持有人、创建时间、备注与本地残留失效令牌的注明', () => {
    const entry = { ...normalEntry, localToken: 'old-token', remote: 'other' as const, remoteLock: { token: 'new-token', owner: 'alice', created: '2026-12-03T00:00:00Z', comment: 'keep out' } };
    const session = dirSession([entry]);
    const detail = detailOf(session);
    expect(detail?.title).toBe('a.txt');
    const sections = detail?.sections ?? [];
    const kv = sections.find((section) => section.kind === 'kv');
    const entries = kv && kv.kind === 'kv' ? kv.entries : [];
    const valueOf = (label: string) => entries.find((item) => item.label === label)?.value;
    expect(valueOf(t.detailOwner)).toBe('alice');
    expect(valueOf(t.detailCreated)).toBe('2026-12-03T00:00:00Z');
    expect(valueOf(t.detailComment)).toBe('keep out');
    expect(valueOf(t.detailLocalToken)).toContain('old-token');
    expect(localTokenDetailOf(entry)).toContain('失效令牌');
  });

  it('未锁定的详情显示未锁定，本地令牌无残留注明', () => {
    const entry = { ...normalEntry, remote: 'unlocked' as const };
    const session = dirSession([entry]);
    const sections = detailOf(session)?.sections ?? [];
    const kv = sections.find((section) => section.kind === 'kv');
    const entries = kv && kv.kind === 'kv' ? kv.entries : [];
    expect(entries.find((item) => item.label === t.detailRemoteStatus)?.value).toBe(t.detailNoLock);
    expect(entries.find((item) => item.label === t.detailLocalToken)?.value).toBe(t.detailLocalTokenNone);
    // 「远端状态」只渲染一行：未锁定时没有第二行同名的重复项。
    expect(entries.filter((item) => item.label === t.detailRemoteStatus)).toHaveLength(1);
  });

  it('查询远端锁的禁用原因按查询动作判定：可点时不带其他动作的提示，失败与远端不存在时给出对应原因', () => {
    const other = { ...normalEntry, remote: 'other' as const };
    const session = dirSession([other]);
    expect(actionDisabledReason(other, session, 'query')).toBeUndefined();
    const query = detailActionsOf(session).find((action) => action.id === 'queryLock');
    expect(query?.disabled).toBe(false);
    expect(query?.disabledReason).toBeUndefined();
    expect(actionDisabledReason({ ...normalEntry, remote: 'retry' as const }, session, 'query'))
      .toBe(t.actionBlockedQueryFailed);
    expect(actionDisabledReason({ ...normalEntry, remote: 'gone' as const }, session, 'query')).toBe(t.actionBlockedGone);
    expect(actionDisabledReason(other, dirSession([other], { phase: 'saving' }), 'query')).toBe(t.actionBlockedBusy);
  });

  it('详情含备注表单段与按可用性派生的动作段', () => {
    const entry = { ...normalEntry, remote: 'unlocked' as const };
    const session = dirSession([entry]);
    const sections = detailOf(session)?.sections ?? [];
    expect(sections.some((section) => section.kind === 'form')).toBe(true);
    const actions = sections.find((section) => section.kind === 'actions');
    const ids = actions && actions.kind === 'actions' ? actions.actions.map((action) => action.id) : [];
    expect(ids).toContain('lockFile');
    expect(ids).not.toContain('unlockFile');
    expect(ids).not.toContain('stealLock');
    // 本副本持锁时出现解锁与强制解锁，没有锁定文件与夺锁。
    const ownSession = dirSession([{ ...normalEntry, remote: 'own', remoteLock: { token: 't', owner: 'u' } }]);
    const ownSections = detailOf(ownSession)?.sections ?? [];
    const ownActions = ownSections.find((section) => section.kind === 'actions');
    const ownIds = ownActions && ownActions.kind === 'actions' ? ownActions.actions.map((action) => action.id) : [];
    expect(ownIds).toContain('unlockFile');
    expect(ownIds).toContain('forceUnlock');
    expect(ownIds).not.toContain('lockFile');
    expect(ownIds).not.toContain('stealLock');
  });

  it('尚未提交的条目详情没有任何动作', () => {
    const added = entryOfDirectoryItem(
      { path: 'added.txt', url: 'file://r/added', kind: 'file', schedule: 'add' },
      'trunk',
      false,
    );
    const session = dirSession([added]);
    const sections = detailOf(session)?.sections ?? [];
    expect(sections.some((section) => section.kind === 'actions')).toBe(false);
  });
});

describe('动作禁用原因的文案口径', () => {
  const session = dirSession([normalEntry]);
  /** 按远端状态单元格取条目，可叠加计划状态、本地缺失与远端锁。 */
  const withRemote = (
    remote: LockFileEntry['remote'],
    extra: Partial<LockFileEntry> = {},
  ): LockFileEntry => ({ ...normalEntry, remote, ...extra });
  const added = entryOfDirectoryItem(
    { path: 'added.txt', url: 'file://r/trunk/added.txt', kind: 'file', schedule: 'add' },
    'trunk',
    false,
  );
  const pending = ['unqueried', 'localPending', 'querying', 'notApplicable'] as const;
  const held = { remoteLock: { token: 't', owner: 'u' } };

  it('锁定文件：远端已有锁（本副本或其他副本持锁）提示已有锁，查询返回之前与尚未提交提示先查询', () => {
    for (const remote of ['own', 'other'] as const) {
      expect(actionDisabledReason(withRemote(remote, held), session, 'lock')).toBe(t.actionBlockedRemoteLocked);
    }
    for (const remote of pending) {
      expect(actionDisabledReason(withRemote(remote), session, 'lock')).toBe(t.actionBlockedNotQueried);
    }
    // 未提交新增先按未提交提示；未锁定且无异常时没有禁用原因。
    expect(actionDisabledReason(added, session, 'lock')).toBe(t.actionBlockedNotCommitted);
    expect(actionDisabledReason(withRemote('unlocked'), session, 'lock')).toBeUndefined();
  });

  it('夺锁：未提交、异常条目、远端没有锁、本副本持锁与查询返回之前各有对应原因', () => {
    expect(actionDisabledReason(added, session, 'steal')).toBe(t.actionBlockedNotCommitted);
    for (const extra of [{ schedule: 'delete' }, { schedule: 'replace' }, { localMissing: true }]) {
      expect(actionDisabledReason(withRemote('unlocked', extra), session, 'steal')).toBe(t.actionBlockedAbnormal);
    }
    expect(actionDisabledReason(withRemote('unlocked'), session, 'steal')).toBe(t.actionBlockedNothingToSteal);
    for (const remote of ['own', ...pending] as const) {
      expect(actionDisabledReason(withRemote(remote), session, 'steal')).toBe(t.actionBlockedNotQueried);
    }
    expect(actionDisabledReason(withRemote('other', held), session, 'steal')).toBeUndefined();
  });

  it('解锁：远端没有锁、其他副本持锁、查询返回之前各有对应原因；本副本持锁没有禁用原因', () => {
    expect(actionDisabledReason(withRemote('unlocked'), session, 'unlock')).toBe(t.actionBlockedNotLocked);
    expect(actionDisabledReason(withRemote('other', held), session, 'unlock')).toBe(t.actionBlockedNotOwn);
    for (const remote of pending) {
      expect(actionDisabledReason(withRemote(remote), session, 'unlock')).toBe(t.actionBlockedNotQueried);
    }
    expect(actionDisabledReason(withRemote('own', held), session, 'unlock')).toBeUndefined();
  });

  it('强制解锁：远端没有锁与查询返回之前有对应原因；有锁时没有禁用原因', () => {
    expect(actionDisabledReason(withRemote('unlocked'), session, 'forceUnlock')).toBe(t.actionBlockedNotLocked);
    for (const remote of pending) {
      expect(actionDisabledReason(withRemote(remote), session, 'forceUnlock')).toBe(t.actionBlockedNotQueried);
    }
    for (const remote of ['own', 'other'] as const) {
      expect(actionDisabledReason(withRemote(remote, held), session, 'forceUnlock')).toBeUndefined();
    }
  });

  it('查询失败与远端已不存在时，锁定、解锁与强制解锁沿用原有的原因', () => {
    for (const action of ['lock', 'unlock', 'forceUnlock'] as const) {
      expect(actionDisabledReason(withRemote('retry'), session, action)).toBe(t.actionBlockedQueryFailed);
      expect(actionDisabledReason(withRemote('gone'), session, action)).toBe(t.actionBlockedGone);
    }
  });
});

describe('忙碌与写入受限时的禁用', () => {
  const unlocked = { ...normalEntry, remote: 'unlocked' as const };

  it('读取与写入在途时全部动作禁用且面板 busy', () => {
    for (const phase of ['loading', 'saving'] as const) {
      const session = dirSession([unlocked], { phase });
      const state = buildLockPanelState(session);
      expect(state.busy).toBe(true);
      expect(detailActionsOf(session).every((action) => action.disabled)).toBe(true);
    }
  });

  it('写入受限时全部动作禁用，面板 writeLocked 且横幅给重新读取入口', () => {
    const session = dirSession([unlocked], { restricted: true });
    const state = buildLockPanelState(session);
    expect(state.writeLocked).toBe(true);
    expect(detailActionsOf(session).every((action) => action.disabled)).toBe(true);
    expect(state.banners.some((banner) => banner.id === 'restricted' && banner.actions?.some((action) => action.id === 'refresh'))).toBe(true);
    // busy 禁用原因与受限禁用原因分别可解释。
    expect(actionDisabledReason(unlocked, dirSession([unlocked], { phase: 'saving' }), 'lock')).toBe(t.actionBlockedBusy);
    expect(actionDisabledReason(unlocked, session, 'lock')).toBe(t.actionBlockedRestricted);
  });

  it('动作在可用时没有禁用原因', () => {
    const session = dirSession([unlocked]);
    expect(actionDisabledReason(unlocked, session, 'lock')).toBeUndefined();
  });
});

describe('失败归类文案', () => {
  it('基线落后提示先更新、已被他人持有可能带持有人、无权限提示无权限', () => {
    expect(lockFailureMessage({ kind: 'staleBase' })).toBe(t.failStaleBase);
    expect(lockFailureMessage({ kind: 'alreadyLocked', owner: 'bob' })).toContain('bob');
    expect(lockFailureMessage({ kind: 'notAuthorized' })).toBe(t.failNotAuthorized);
    expect(lockFailureMessage({ kind: 'tokenReplaced' })).toBe(t.failTokenReplaced);
    expect(lockFailureMessage({ kind: 'other' })).toBe(t.failOther);
  });
});

/** 行可访问名称的期望值（与产品同一 i18n 模板拼装）。 */
function formatRowLabel(name: string): string {
  return format(t.rowSelectLabel, { name });
}
