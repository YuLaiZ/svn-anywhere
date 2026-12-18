/**
 * P1 提交面板的渲染态构建与选择规则测试（commitModel 纯函数）：
 * 分组推导、默认勾选、目录联动、筛选值编码（真实值与哨兵不冲突）、
 * 树形嵌套、changelist 整组选择语义、前缀不叠加。
 */
import { describe, expect, it } from 'vitest';
import type { StatusEntry } from '../src/core/status';
import type { RemoteStatusEntry } from '../src/core/remoteStatus';
import {
  applyDirectoryLinkage,
  applyPrefixToMessage,
  buildGroupRows,
  buildPanelState,
  CHANGELIST_UNASSIGNED,
  CHANGELIST_VALUE_PREFIX,
  defaultSelectedPaths,
  entryMatchesFilters,
  extFilterValue,
  GROUP_PAGE_SIZE,
  isCommitGroup,
  isSelectableEntry,
  mergeStatusEntries,
  statusFilterValue,
  visibleMetas,
  type CommitEntryMeta,
  type CommitSessionState,
} from '../src/host/panel/commitModel';
import { collectLeafRows } from '../src/host/panel/state';

function meta(path: string, patch: Partial<CommitEntryMeta> = {}): CommitEntryMeta {
  return {
    path,
    wcStatus: 'modified',
    kind: 'file',
    props: 'none',
    changelist: null,
    group: 'local',
    isSymlink: false,
    isNestedWc: false,
    ...patch,
  };
}

function sessionOf(metas: CommitEntryMeta[], patch: Partial<CommitSessionState> = {}): CommitSessionState {
  return {
    sessionId: 's1',
    wcRoot: '/wc',
    targetPaths: ['/wc'],
    targetArgs: ['.'],
    metas,
    selectedPaths: new Set(),
    viewMode: 'tree',
    filters: { status: 'all', ext: 'all', changelist: 'all' },
    message: '',
    allowEmpty: true,
    prefixes: [],
    history: [],
    phase: 'ready',
    error: null,
    result: null,
    addedPrepared: [],
    missingPrepared: [],
    initialMessage: '',
    initialSelectionKey: '',
    remoteIncluded: false,
    externalPrefixes: [],
    unversionedTruncated: false,
    ...patch,
  };
}

describe('mergeStatusEntries 分组推导', () => {
  const local: StatusEntry[] = [
    { path: 'm.txt', wcStatus: 'modified', props: 'none', changelist: null },
    { path: 'u.txt', wcStatus: 'unversioned', props: 'none', changelist: null },
    { path: 'c.txt', wcStatus: 'conflicted', props: 'none', changelist: null },
    { path: '.', wcStatus: 'normal', props: 'modified', changelist: null },
  ];
  const remote: RemoteStatusEntry[] = [
    { path: 'incoming.ts', wcStatus: 'none', reposStatus: 'added' },
    { path: 'm.txt', wcStatus: 'modified', reposStatus: 'modified' },
    { path: 'clean.txt', wcStatus: 'normal', reposStatus: 'none' },
  ];

  it('本地可提交 → local；unversioned/conflicted 独立分组；仅远端 → remote；无变化不进面板', () => {
    const metas = mergeStatusEntries(local, remote);
    const byPath = new Map(metas.map((item) => [item.path, item]));
    expect(byPath.get('m.txt')?.group).toBe('local');
    expect(byPath.get('m.txt')?.reposStatus).toBe('modified');
    expect(byPath.get('u.txt')?.group).toBe('unversioned');
    expect(byPath.get('c.txt')?.group).toBe('conflict');
    expect(byPath.get('.')?.group).toBe('local');
    expect(byPath.get('incoming.ts')?.group).toBe('remote');
    expect(byPath.has('clean.txt')).toBe(false);
  });
});

describe('默认选择与目录联动', () => {
  it('本地可提交默认全选；unversioned 默认不选、可勾选；嵌套副本不可勾选', () => {
    const metas = [
      meta('a.txt'),
      meta('b.txt', { wcStatus: 'unversioned', group: 'unversioned' }),
      meta('nested', { wcStatus: 'unversioned', kind: 'dir', group: 'unversioned', isNestedWc: true }),
    ];
    const selected = defaultSelectedPaths(metas);
    expect(selected.has('a.txt')).toBe(true);
    expect(selected.has('b.txt')).toBe(false);
    expect(isSelectableEntry(metas[1]!)).toBe(true);
    expect(isSelectableEntry(metas[2]!)).toBe(false);
  });

  it('删除/missing 目录勾选联动完整子树；unversioned 子项勾选联动必要父目录', () => {
    const metas = [
      meta('old', { kind: 'dir', wcStatus: 'deleted' }),
      meta('old/keep.txt'),
      meta('old/skip.txt', { wcStatus: 'unversioned', group: 'unversioned' }),
      meta('newdir', { kind: 'dir', wcStatus: 'unversioned', group: 'unversioned' }),
      meta('newdir/main.ts', { wcStatus: 'unversioned', group: 'unversioned' }),
      meta('newdir/other.ts', { wcStatus: 'unversioned', group: 'unversioned' }),
    ];
    const selected = applyDirectoryLinkage(metas, new Set(['old', 'newdir/main.ts']));
    // 删除目录：子树内可选行全部选中（含 unversioned，与原型一致；
    // 真实数据中 missing 目录下的子项只会是版本控制缺失项）。
    expect(selected.has('old/keep.txt')).toBe(true);
    expect(selected.has('old/skip.txt')).toBe(true);
    // 必要父目录自动选中；未选兄弟文件不带入选择。
    expect(selected.has('newdir')).toBe(true);
    expect(selected.has('newdir/other.ts')).toBe(false);
  });
});

describe('筛选值编码与叠加', () => {
  it('后缀/changelist 真实值带前缀，与哨兵不冲突（真实名可以是 all/<none>）', () => {
    expect(extFilterValue('a.ts', 'file')).toBe('value:ts');
    expect(extFilterValue('noext', 'file')).toBe('none');
    expect(extFilterValue('src', 'dir')).toBe('directory');
    const clAll = meta('x', { changelist: 'all' });
    const clNone = meta('y', { changelist: '<none>' });
    expect(statusFilterValue(clAll)).toBe('modified');
    expect(buildPanelState(sessionOf([clAll, clNone])).list!.filters![2]!.options.map((o) => o.value)).toContain(
      `${CHANGELIST_VALUE_PREFIX}all`,
    );
  });

  it('纯属性条目的状态筛选值是 props 伪值；三条件叠加只改可见性', () => {
    const propOnly = meta('.', { wcStatus: 'normal', props: 'modified', kind: 'dir' });
    const file = meta('a.ts', { changelist: 'mylist' });
    expect(statusFilterValue(propOnly)).toBe('props');
    const session = sessionOf([propOnly, file], {
      filters: { status: 'props', ext: 'all', changelist: `${CHANGELIST_VALUE_PREFIX}mylist` },
    });
    // 状态 props + changelist mylist 叠加：无命中（propOnly 未分组）。
    expect(visibleMetas(session)).toHaveLength(0);
    session.filters = { status: 'all', ext: 'all', changelist: CHANGELIST_UNASSIGNED };
    expect(visibleMetas(session).map((item) => item.path)).toEqual(['.']);
    expect(entryMatchesFilters(file, session.filters)).toBe(false);
  });
});

describe('buildGroupRows 树形构建', () => {
  it('导航目录组织路径，目录条目行挂自身路径下；根条目置顶', () => {
    const metas = [
      meta('src/core/a.ts'),
      meta('src', { kind: 'dir', props: 'modified' }),
      meta('.', { wcStatus: 'normal', props: 'modified', kind: 'dir' }),
    ];
    const rows = buildGroupRows('local', metas, new Set(['src/core/a.ts']));
    expect(rows[0]?.id).toBe('.');
    const nav = rows[1];
    expect(nav?.nav?.path).toBe('src');
    // src 导航下：先子导航 core，再 src 自身的目录属性行。
    const coreNav = nav?.children?.[0];
    expect(coreNav?.nav?.path).toBe('src/core');
    const leaf = coreNav?.children?.[0];
    expect(leaf?.id).toBe('src/core/a.ts');
    expect(leaf?.selected).toBe(true);
    const dirRow = nav?.children?.[1];
    expect(dirRow?.id).toBe('src');
    expect(dirRow?.cells.path).toBe('src');
  });

  it('渲染态含分组头、半选标记、待添加徽标与提交页脚', () => {
    const metas = [
      meta('a.txt', { changelist: 'mylist' }),
      meta('u.txt', { wcStatus: 'unversioned', group: 'unversioned' }),
    ];
    const session = sessionOf(metas, { selectedPaths: new Set(['a.txt', 'u.txt']) });
    const state = buildPanelState(session);
    const html = JSON.stringify(state);
    expect(state.list!.groups?.map((g) => g.id)).toEqual(['local', 'unversioned']);
    expect(state.footer?.primary?.label).toContain('2');
    expect(state.footer?.summary).toContain('待添加 1 项');
    expect(state.form?.fields[0]?.help).toBe('允许留空；未填写说明将直接提交');
    // unversioned 勾选 → 待添加徽标。
    expect(html).toContain('待添加');
    // changelist 徽标按原值。
    expect(html).toContain('mylist');
  });

  it('空说明必填时提交按钮禁用；冲突存在时同样禁用', () => {
    const withConflict = sessionOf([meta('c', { wcStatus: 'conflicted', group: 'conflict' })], {
      selectedPaths: new Set(),
    });
    expect(buildPanelState(withConflict).footer?.primary?.disabled).toBe(true);

    const emptyBlocked = sessionOf([meta('a.txt')], {
      selectedPaths: new Set(['a.txt']),
      allowEmpty: false,
      message: '',
    });
    expect(buildPanelState(emptyBlocked).footer?.primary?.disabled).toBe(true);
    expect(buildPanelState(emptyBlocked).footer?.primary?.disabledReason).toContain('说明');
  });

  it('未版本控制子项枚举超限时展示截断提示横幅（含上限值）', () => {
    const truncated = sessionOf([meta('u', { wcStatus: 'unversioned', group: 'unversioned' })], {
      unversionedTruncated: true,
    });
    const banner = buildPanelState(truncated).banners.find((item) => item.id === 'unversionedTruncated');
    expect(banner?.level).toBe('warn');
    expect(banner?.title).toContain('未版本控制子项枚举已达上限 500');
    // 未超限时不出现提示。
    expect(
      buildPanelState(sessionOf([meta('u', { wcStatus: 'unversioned', group: 'unversioned' })])).banners.some(
        (item) => item.id === 'unversionedTruncated',
      ),
    ).toBe(false);
  });

  it('changelist 整组选择动作只在筛选为具体分组时出现', () => {
    const metas = [meta('a.txt', { changelist: 'mylist' })];
    const all = buildPanelState(sessionOf(metas));
    expect(all.list!.selectionActions?.some((a) => a.id === 'selectChangelist')).toBe(false);
    const filtered = buildPanelState(sessionOf(metas, { filters: { status: 'all', ext: 'all', changelist: 'name:mylist' } }));
    const action = filtered.list!.selectionActions?.find((a) => a.id === 'selectChangelist');
    expect(action?.label).toContain('mylist');
  });
});

describe('前缀应用', () => {
  it('前缀替换开头已有前缀，不叠加相同前缀', () => {
    const prefixes = ['修复', '功能'];
    expect(applyPrefixToMessage('修复：旧说明', prefixes, '功能')).toBe('功能：旧说明');
    expect(applyPrefixToMessage('功能:英文冒号', prefixes, '修复')).toBe('修复:英文冒号');
    expect(applyPrefixToMessage('无前缀', prefixes, '修复')).toBe('修复：无前缀');
    expect(applyPrefixToMessage('修复：一次', prefixes, '修复')).toBe('修复：一次');
  });
});

describe('提交面板分组折叠与单组切片（M7 3C-1）', () => {
  const manyLocal = (count: number): CommitEntryMeta[] =>
    Array.from({ length: count }, (_, i) => meta(`src/f${String(i).padStart(3, '0')}.ts`));

  it('默认每组渲染前 200 条叶子：tree 与 list 模式一致，组计数与 more 为真实值', () => {
    expect(GROUP_PAGE_SIZE).toBe(200);
    for (const viewMode of ['tree', 'list'] as const) {
      const state = buildPanelState(sessionOf(manyLocal(450), { viewMode }));
      const group = state.list!.groups?.[0];
      expect(state.list!.entryCount).toBe(450);
      expect(state.list!.groups).toHaveLength(1);
      expect(group?.id).toBe('local');
      expect(group?.totalCount).toBe(450);
      expect(group?.eligibleCount).toBe(450);
      expect(group?.selectedCount).toBe(0);
      expect(group?.collapsed).toBe(false);
      expect(group?.more).toEqual({ remaining: 250, nextSize: 200 });
      expect(collectLeafRows(state.list!.rows)).toHaveLength(200);
    }
  });

  it('筛选后 totalCount/eligibleCount/selectedCount 是过滤后真实计数；hidden 只统计被筛选隐藏的已选项，与切片无关', () => {
    const metas = manyLocal(450).map((item, i) =>
      i % 2 === 0 ? item : meta(item.path, { wcStatus: 'added' }),
    );
    const last = metas[449]!;
    const session = sessionOf(metas, {
      selectedPaths: new Set([last.path]),
      filters: { status: 'added', ext: 'all', changelist: 'all' },
    });
    const state = buildPanelState(session);
    const group = state.list!.groups?.[0];
    expect(group?.totalCount).toBe(225);
    expect(group?.eligibleCount).toBe(225);
    expect(group?.selectedCount).toBe(1);
    // 第 450 条（index 449）在 added 组切片之外（added 顺序第 225 条），仍不计入 hidden。
    expect(collectLeafRows(state.list!.rows)).toHaveLength(200);
    expect(state.list!.selection).toEqual({ total: 1, visible: 1, hidden: 0 });
  });

  it('折叠组只保留组头：rows 为空、collapsed=true、无 more，selection 口径不变', () => {
    const metas = manyLocal(450);
    const session = sessionOf(metas, {
      selectedPaths: new Set([metas[0]!.path]),
      collapsedGroups: new Set(['local']),
    });
    const state = buildPanelState(session);
    const group = state.list!.groups?.[0];
    expect(state.list!.rows).toEqual([]);
    expect(group?.collapsed).toBe(true);
    expect(group?.totalCount).toBe(450);
    expect(group?.more).toBeUndefined();
    expect(state.list!.selection.total).toBe(1);
    expect(state.list!.entryCount).toBe(450);
  });

  it('groupLimits 提高展开上限后整组渲染且无 more', () => {
    const session = sessionOf(manyLocal(450), { groupLimits: { local: 450 } });
    const state = buildPanelState(session);
    expect(collectLeafRows(state.list!.rows)).toHaveLength(450);
    expect(state.list!.groups?.[0]?.more).toBeUndefined();
  });

  it('过滤后为 0 的分组仍出现在 groups 中，totalCount 为 0', () => {
    const metas = [meta('a.txt'), meta('u.txt', { wcStatus: 'unversioned', group: 'unversioned' })];
    const session = sessionOf(metas, {
      filters: { status: 'unversioned', ext: 'all', changelist: 'all' },
    });
    const groups = buildPanelState(session).list!.groups!;
    expect(groups.map((group) => group.id)).toEqual(['local', 'unversioned']);
    expect(groups[0]?.totalCount).toBe(0);
    expect(groups[1]?.totalCount).toBe(1);
  });

  it('深层路径在切片建树后沿祖先链展示：200+1 场景 tree/list 均渲染 200 行，组尾剩余 1', () => {
    const metas = [
      ...Array.from({ length: 200 }, (_, i) => meta(`a/b/c/f${String(i).padStart(3, '0')}.ts`)),
      meta('a/z.txt'),
    ];
    for (const viewMode of ['tree', 'list'] as const) {
      const state = buildPanelState(sessionOf(metas, { viewMode }));
      expect(collectLeafRows(state.list!.rows)).toHaveLength(200);
      expect(state.list!.groups?.[0]?.more).toEqual({ remaining: 1, nextSize: 1 });
      expect(state.list!.entryCount).toBe(201);
    }
    // tree 模式导航链保留到叶子（a → b → c），目录计数按完整过滤结果
    // （勾选前 200 个 f 文件、z.txt 未选 → selected=200，与切片无关）。
    const tree = buildPanelState(sessionOf(metas, {
      selectedPaths: new Set(metas.slice(0, 200).map((item) => item.path)),
    }));
    const top = tree.list!.rows[0]!;
    expect(top.nav?.path).toBe('a');
    expect(top.nav?.total).toBe(201);
    expect(top.nav?.eligible).toBe(201);
    expect(top.nav?.selected).toBe(200);
    expect(top.children?.[0]?.nav?.path).toBe('a/b');
    expect(top.children?.[0]?.children?.[0]?.nav?.path).toBe('a/b/c');
    expect(collectLeafRows([top])).toHaveLength(200);
  });

  it('仅深层文件（无浅层变更）单条也渲染 1 行（修正两层 hasContent 旧缺陷）', () => {
    const state = buildPanelState(sessionOf([meta('src/app/components/x.ts')]));
    expect(collectLeafRows(state.list!.rows)).toHaveLength(1);
    const top = state.list!.rows[0]!;
    expect(top.nav?.path).toBe('src');
    expect(top.children?.[0]?.nav?.path).toBe('src/app');
    expect(top.children?.[0]?.children?.[0]?.nav?.path).toBe('src/app/components');
    expect(top.nav?.total).toBe(1);
  });

  it('夹具不填 collapsedGroups/groupLimits 时行为与现状一致（缺省上限 200、不折叠）', () => {
    const state = buildPanelState(sessionOf([meta('a.txt'), meta('b.txt')]));
    expect(collectLeafRows(state.list!.rows)).toHaveLength(2);
    const group = state.list!.groups?.[0];
    expect(group?.collapsed).toBe(false);
    expect(group?.more).toBeUndefined();
  });
});

describe('isCommitGroup 意图分组守卫', () => {
  it('四个真实分组放行；其它字符串拒绝（控制器不维护第二份分组清单）', () => {
    for (const group of ['local', 'unversioned', 'conflict', 'remote']) {
      expect(isCommitGroup(group)).toBe(true);
    }
    expect(isCommitGroup('evil')).toBe(false);
    expect(isCommitGroup('')).toBe(false);
    expect(isCommitGroup('Local')).toBe(false);
  });
});
