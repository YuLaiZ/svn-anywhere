/**
 * 合并预览面板的纯模型测试：三种方式的表单形态与输入错误、预览失效
 * 标记、变更与跳过的展示行、反向标明、空输出的两种说明、未解析标注、
 * 忙碌与受限时的禁用。不依赖 vscode，预览数据用真实 `svn merge` 输出
 * 的形态构造（解析样例沿用 core 侧测试的同一批夹具）。
 */
import { describe, expect, it } from 'vitest';
import { parseMergeOutput, type MergeRequest } from '../src/core/merging';
import type { NodeIdentity } from '../src/core/nodeIdentity';
import {
  buildMergePanelState,
  busyOf,
  confirmDisabledReason,
  confirmMessageOf,
  conflictCountOf,
  fixedParamsOf,
  formFieldsOf,
  mergeArgsOf,
  markStaleIfChanged,
  MERGE_MODE_FIELD_ID,
  MERGE_RANGE_FIELD_ID,
  MERGE_SOURCE_FIELD_ID,
  modeLabelOf,
  newMergeSession,
  previewDisabledReason,
  previewTableOf,
  type MergeSession,
} from '../src/host/panel/mergeModel';
import { strings } from '../src/host/i18n';

const t = strings.mergePanel;

const IDENTITY: NodeIdentity = {
  url: 'file:///repo/trunk',
  repositoryUuid: 'uuid-1',
  repositoryRootUrl: 'file:///repo',
  revision: 7,
  kind: 'dir',
};

function makeSession(overrides: Partial<MergeSession> = {}): MergeSession {
  return newMergeSession({
    sessionId: 's1',
    wcRoot: '/tmp/wc',
    targetAbsPath: '/tmp/wc/trunk',
    targetRelPath: 'trunk',
    identity: IDENTITY,
    ...overrides,
  });
}

/** 给会话挂上一次有效预览（固定参数与解析后的输出）。 */
function withPreview(
  session: MergeSession,
  outputText: string,
  request: MergeRequest = { kind: 'revision', revision: 3 },
): MergeSession {
  session.fixed = fixedParamsOf('file:///repo/branches/dev', 7, request);
  session.preview = { output: parseMergeOutput(outputText), stdout: outputText, stale: false };
  return session;
}

function fieldOf(session: MergeSession, id: string) {
  return formFieldsOf(session).find((field) => field.id === id);
}

describe('合并面板表单形态与输入校验', () => {
  it('自动合并：表单只有来源与方式两个字段，范围字段不渲染，预览可用', () => {
    const session = makeSession();
    session.draftSource = '^/branches/dev';
    const ids = formFieldsOf(session).map((field) => field.id);
    expect(ids).toEqual([MERGE_SOURCE_FIELD_ID, MERGE_MODE_FIELD_ID]);
    expect(previewDisabledReason(session)).toBeUndefined();
    const state = buildMergePanelState(session);
    expect(state.form?.fields.map((field) => field.type)).toEqual(['text', 'select']);
  });

  it('指定范围：范围字段出现；起止相同、写法非法与零值都被拒绝并禁用预览', () => {
    const session = makeSession();
    session.draftSource = '^/branches/dev';
    session.draftMode = 'range';
    expect(formFieldsOf(session).map((field) => field.id)).toEqual([
      MERGE_SOURCE_FIELD_ID, MERGE_MODE_FIELD_ID, MERGE_RANGE_FIELD_ID,
    ]);
    expect(fieldOf(session, MERGE_RANGE_FIELD_ID)?.placeholder).toBe('3:5');
    for (const invalid of ['4:4', 'abc', '0:3', '-1:5', '']) {
      session.draftRange = invalid;
      const reason = previewDisabledReason(session);
      expect(reason, invalid).toBe(t.blockedRangeInvalid);
      expect(rangeErrorText(session)).toBeTruthy();
    }
  });

  it('单修订：只接受正整数，负数与 0 拒绝', () => {
    const session = makeSession();
    session.draftSource = '^/branches/dev';
    session.draftMode = 'revision';
    expect(fieldOf(session, MERGE_RANGE_FIELD_ID)?.placeholder).toBe('7');
    for (const invalid of ['-4', '0', 'x', '', '3:5']) {
      session.draftRange = invalid;
      expect(previewDisabledReason(session), invalid).toBe(t.blockedRangeInvalid);
    }
    session.draftRange = ' 7 ';
    expect(previewDisabledReason(session)).toBeUndefined();
  });

  it('来源为空或无法解析时预览禁用并给原因', () => {
    const session = makeSession();
    expect(previewDisabledReason(session)).toBe(t.blockedSourceEmpty);
    session.draftSource = '^/a b';
    expect(previewDisabledReason(session)).toBe(t.blockedSourceInvalid);
    session.draftSource = 'ftp://other/repo';
    expect(previewDisabledReason(session)).toBe(t.blockedSourceInvalid);
  });
});

function rangeErrorText(session: MergeSession): string | undefined {
  return buildMergePanelState(session).form?.fields
    .find((field) => field.id === MERGE_RANGE_FIELD_ID)?.error;
}

describe('预览失效标记', () => {
  const previewText = "--- Merging r3 into '.':\nU    a.txt\n";

  it('来源变化后预览失效，确认禁用；恢复原输入也不自动恢复确认（必须重新预览）', () => {
    const session = withPreview(makeSession(), previewText);
    session.draftSource = '^/branches/dev';
    expect(confirmDisabledReason(session)).toBeUndefined();
    session.draftSource = 'file:///repo/branches/other';
    expect(session.preview?.stale).toBe(false);
    markInput(session, MERGE_SOURCE_FIELD_ID, 'file:///repo/branches/other');
    expect(session.preview?.stale).toBe(true);
    expect(confirmDisabledReason(session)).toBe(t.blockedStale);
    // 恢复原输入：失效标记不复位（旧预览不可信），须重新预览。
    markInput(session, MERGE_SOURCE_FIELD_ID, '^/branches/dev');
    expect(session.preview?.stale).toBe(true);
    expect(confirmDisabledReason(session)).toBe(t.blockedStale);
  });

  it('方式与范围变化后预览失效；输入写坏（解析不出请求）同样失效', () => {
    const session = withPreview(makeSession(), previewText, { kind: 'revision', revision: 3 });
    session.draftSource = '^/branches/dev';
    session.draftMode = 'revision';
    session.draftRange = '3';
    markInput(session, MERGE_MODE_FIELD_ID, 'range');
    expect(session.preview?.stale).toBe(true);
    expect(confirmDisabledReason(session)).toBe(t.blockedStale);

    const revision = withPreview(makeSession(), previewText, { kind: 'revision', revision: 3 });
    revision.draftSource = '^/branches/dev';
    revision.draftRange = '3';
    markInput(revision, MERGE_RANGE_FIELD_ID, 'bogus');
    expect(revision.preview?.stale).toBe(true);
  });

  /** 按控制器同步输入的口径改草稿并重算失效标记。 */
  function markInput(session: MergeSession, fieldId: string, value: string): void {
    if (fieldId === MERGE_SOURCE_FIELD_ID) {
      session.draftSource = value;
    } else if (fieldId === MERGE_MODE_FIELD_ID) {
      if (value === 'auto' || value === 'range' || value === 'revision') {
        session.draftMode = value;
      }
    } else {
      session.draftRange = value;
    }
    markStaleIfChanged(session);
  }
});

describe('预览展示派生', () => {
  const AUTO_TEXT = [
    "--- Merging r3 into '.':",
    'U    a.txt',
    'A    new.txt',
    ' U   sub',
    'Skipped missing target: \'sub/gone.txt\'',
    "Skipped 'block.txt' -- obstructed by unversioned node",
    'Summary of conflicts:',
    '  Text conflicts: 1',
    '  Skipped paths: 2',
    '',
  ].join('\n');

  it('变更表格列出路径、内容动作、属性动作与树冲突；只有属性变更的行内容列标注仅属性，树冲突行不标注', () => {
    const session = withPreview(makeSession(), AUTO_TEXT);
    const table = previewTableOf(session.preview);
    expect(table.columns.map((column) => column.label))
      .toEqual([t.columnPath, t.columnContent, t.columnProperties, t.columnTree]);
    expect(table.rows.map((row) => [row.cells.path, row.cells.content, row.cells.properties])).toEqual([
      ['a.txt', 'U', ''],
      ['new.txt', 'A', ''],
      ['sub', t.actionPropertyOnly, 'U'],
    ]);
    // svn 对树冲突行输出第四列 C、第一列为空：它不是「仅属性变更」。
    const withTree = withPreview(makeSession(), "--- Merging r6 into '.':\n   C del.txt\nC    conflict.txt\n U   sub\n");
    expect(previewTableOf(withTree.preview).rows.map((row) => [row.cells.path, row.cells.content, row.cells.tree]))
      .toEqual([['del.txt', '', t.treeConflictYes], ['conflict.txt', 'C', ''], ['sub', t.actionPropertyOnly, '']]);
  });

  it('执行结果区列出实际输出里的跳过路径并注明原因；没有跳过时不出现该条目', () => {
    const session = withPreview(makeSession(), AUTO_TEXT);
    session.result = {
      output: parseMergeOutput(AUTO_TEXT),
      stdout: AUTO_TEXT,
      conflicts: 0,
      mergeinfo: '/branches/dev:3',
    };
    const resultSection = (state: MergeSession) => buildMergePanelState(state).detail?.sections
      .find((section) => section.kind === 'kv' && section.heading === t.resultHeading);
    const entries = resultSection(session);
    expect(entries && entries.kind === 'kv' && entries.entries.filter((entry) => entry.label === t.resultSkipped).map((entry) => entry.value))
      .toEqual([
        formatExpect(t.skippedLine, { path: 'sub/gone.txt', reason: t.skippedMissing }),
        formatExpect(t.skippedLine, { path: 'block.txt', reason: t.skippedObstructed }),
      ]);
    const clean = withPreview(makeSession(), '--- Merging r3 into \'.\':\nU    a.txt\n');
    clean.result = { output: parseMergeOutput('--- Merging r3 into \'.\':\nU    a.txt\n'), stdout: '', conflicts: 0, mergeinfo: '' };
    const cleanEntries = resultSection(clean);
    expect(cleanEntries && cleanEntries.kind === 'kv' && cleanEntries.entries.some((entry) => entry.label === t.resultSkipped))
      .toBe(false);
  });

  it('跳过路径在详情段单独列出并注明原因；冲突汇总计数成行', () => {
    const session = withPreview(makeSession(), AUTO_TEXT);
    const text = buildMergePanelState(session).detail?.sections
      .find((section) => section.kind === 'text');
    expect(text && text.kind === 'text' && text.paragraphs.join('\n')).toContain(
      formatExpect(t.skippedLine, { path: 'sub/gone.txt', reason: t.skippedMissing }),
    );
    const paragraphs = text && text.kind === 'text' ? text.paragraphs.join('\n') : '';
    expect(paragraphs).toContain(
      formatExpect(t.skippedLine, { path: 'block.txt', reason: t.skippedObstructed }),
    );
    expect(paragraphs).toContain(formatExpect(t.summaryLine, {
      text: '1', property: '0', tree: '0', skipped: '2',
    }));
  });

  it('段行给出各段范围与方向；反向合并在参数区与段行标明方向', () => {
    const session = withPreview(makeSession(),
      "--- Reverse-merging r5 through r4 into '.':\nG    a.txt\n", { kind: 'range', start: 5, end: 3 });
    const entries = buildMergePanelState(session).detail?.sections
      .find((section) => section.kind === 'kv');
    const kv = entries && entries.kind === 'kv' ? entries : undefined;
    expect(kv?.entries.find((entry) => entry.label === t.detailDirection)?.value).toBe(t.directionReverse);
    const text = buildMergePanelState(session).detail?.sections.find((section) => section.kind === 'text');
    const paragraphs = text && text.kind === 'text' ? text.paragraphs.join('\n') : '';
    expect(paragraphs).toContain(formatExpect(t.sectionLine, {
      direction: t.directionReverse, range: 'r5–r4', target: '.',
    }));
    expect(modeLabelOf({ kind: 'range', start: 5, end: 3 }, 'reverse')).toContain(t.directionReverse);
    expect(modeLabelOf({ kind: 'auto' }, 'forward')).toBe(t.modeAuto);
  });

  it('空输出：反向说明没有可撤销的变更；正向说明可能更新合并记录且仍可确认', () => {
    const reverse = withPreview(makeSession(), '', { kind: 'range', start: 7, end: 2 });
    let paragraphs = emptyParagraphs(reverse);
    expect(paragraphs).toBe(t.emptyReverseNote);

    const forward = withPreview(makeSession(), '', { kind: 'revision', revision: 3 });
    paragraphs = emptyParagraphs(forward);
    expect(paragraphs).toBe(t.emptyForwardNote);
    expect(confirmDisabledReason(forward)).toBeUndefined();
  });

  it('unparsed 输出标注部分未解析', () => {
    const session = withPreview(makeSession(), "--- Merging r3 into '.':\nsome unforeseen line\n");
    const paragraphs = emptyParagraphs(session, true);
    expect(paragraphs).toContain(t.unparsedNote);
  });

  it('预计冲突数取汇总口径；没有汇总段时按冲突动作计数', () => {
    expect(conflictCountOf(parseMergeOutput(AUTO_TEXT))).toBe(1);
    expect(conflictCountOf(parseMergeOutput("--- Merging r6 into '.':\n   C del.txt\nC    conflict.txt\n"))).toBe(2);
    expect(conflictCountOf(parseMergeOutput(''))).toBe(0);
  });

  function emptyParagraphs(session: MergeSession, withRaw = false): string {
    const state = buildMergePanelState(session);
    const text = state.detail?.sections.find((section) => section.kind === 'text');
    if (!withRaw && !text) {
      // 反向空输出连段头都没有：说明段落一定存在。
      throw new Error('空输出说明缺失');
    }
    return text && text.kind === 'text' ? text.paragraphs.join('\n') : '';
  }
});

describe('忙碌与受限时的禁用', () => {
  const previewText = "--- Merging r3 into '.':\nU    a.txt\n";

  it('预览/复核/合并执行在途时 busy 为真，预览与确认禁用', () => {
    for (const phase of ['previewing', 'reviewing', 'merging'] as const) {
      const session = withPreview(makeSession(), previewText);
      session.phase = phase;
      expect(busyOf(session)).toBe(true);
      expect(previewDisabledReason(session)).toBe(t.blockedBusy);
      expect(confirmDisabledReason(session)).toBe(t.blockedBusy);
      expect(buildMergePanelState(session).busy).toBe(true);
    }
  });

  it('受限（其他操作未决）时预览与确认禁用，横幅放行重新读取', () => {
    const session = withPreview(makeSession(), previewText);
    session.draftSource = '^/branches/dev';
    session.restricted = true;
    expect(previewDisabledReason(session)).toBe(t.blockedRestricted);
    expect(confirmDisabledReason(session)).toBe(t.blockedRestricted);
    const state = buildMergePanelState(session);
    expect(state.writeLocked).toBe(true);
    expect(state.banners.some((banner) => banner.id === 'restricted' && banner.actions?.some((action) => action.id === 'refresh'))).toBe(true);
    expect(state.headerActions?.some((action) => action.id === 'refresh')).toBe(true);
  });

  it('没有预览时确认禁用并提示先预览；确认文案列出目标、来源、方式与计数', () => {
    const session = makeSession();
    session.draftSource = '^/branches/dev';
    expect(confirmDisabledReason(session)).toBe(t.blockedNoPreview);
    const withData = withPreview(makeSession(), previewText, { kind: 'range', start: 2, end: 5 });
    withData.targetAbsPath = '/tmp/wc/trunk';
    expect(confirmDisabledReason(withData)).toBeUndefined();
    const message = confirmMessageOf(withData);
    expect(message).toContain('file:///repo/branches/dev');
    expect(message).toContain('/tmp/wc/trunk');
    expect(message).toContain(formatExpect(t.modeRange, { range: '2:5' }));
    expect(message).toContain('1');
  });
});

describe('固定参数与命令形态', () => {
  it('rangeArgs 与方向按方式派生；执行参数去掉 --dry-run 且源 URL 固定 peg', () => {
    expect(fixedParamsOf('file:///repo/dev', 7, { kind: 'auto' })).toMatchObject({
      rangeArgs: [], direction: 'forward',
    });
    expect(fixedParamsOf('file:///repo/dev', 7, { kind: 'range', start: 5, end: 3 })).toMatchObject({
      rangeArgs: ['-r', '5:3'], direction: 'reverse',
    });
    expect(fixedParamsOf('file:///repo/dev', 7, { kind: 'revision', revision: 4 })).toMatchObject({
      rangeArgs: ['-c', '4'], direction: 'forward',
    });
    const fixed = fixedParamsOf('file:///repo/dev', 7, { kind: 'range', start: 2, end: 5 });
    expect(mergeArgsOf(fixed, true)).toEqual([
      'merge', '--dry-run', '--non-interactive', '-r', '2:5', '--', 'file:///repo/dev@7', '.',
    ]);
    expect(mergeArgsOf(fixed, false)).toEqual([
      'merge', '--non-interactive', '-r', '2:5', '--', 'file:///repo/dev@7', '.',
    ]);
  });
});

describe('确认动作受理后的在途标志', () => {
  const previewText = "--- Merging r3 into '.':\nU    a.txt\n";

  it('新建会话不在途；动作受理后计入忙碌：预览与确认禁用、面板忙碌、表单锁定、页脚说明在途', () => {
    const session = withPreview(makeSession(), previewText);
    session.draftSource = '^/branches/dev';
    // 新建会话不在途：可以预览，也可以确认。
    expect(busyOf(session)).toBe(false);
    expect(previewDisabledReason(session)).toBeUndefined();
    expect(confirmDisabledReason(session)).toBeUndefined();
    session.actionPending = true;
    expect(busyOf(session)).toBe(true);
    // 新建会话的在途标志缺省为不在途。
    expect(makeSession().actionPending).toBe(false);
    expect(previewDisabledReason(session)).toBe(t.blockedBusy);
    expect(confirmDisabledReason(session)).toBe(t.blockedBusy);
    const state = buildMergePanelState(session);
    expect(state.busy).toBe(true);
    expect(state.writeLocked).toBe(false);
    expect(state.form?.busy).toBe(true);
    expect(state.form?.fields.every((field) => field.disabled)).toBe(true);
    expect(state.headerActions?.find((action) => action.id === 'refresh')?.disabled).toBe(true);
    expect(state.footer?.primary?.disabled).toBe(true);
    expect(state.footer?.summary).toBe(t.summaryConfirming);
    // 在途但未进入复核：不出现取消复核按钮。
    expect(state.footer?.secondary?.some((action) => action.id === 'cancelMergeReview')).toBe(false);
    // 进入复核后摘要按阶段表达，不被在途说明覆盖。
    session.phase = 'reviewing';
    expect(buildMergePanelState(session).footer?.summary).toBe(t.summaryReviewing);
  });

  it('流程结束清除在途：面板回到可预览、可确认，页脚恢复预计变更摘要', () => {
    const session = withPreview(makeSession(), previewText);
    session.draftSource = '^/branches/dev';
    session.actionPending = true;
    session.actionPending = false;
    expect(busyOf(session)).toBe(false);
    expect(previewDisabledReason(session)).toBeUndefined();
    expect(confirmDisabledReason(session)).toBeUndefined();
    const state = buildMergePanelState(session);
    expect(state.busy).toBe(false);
    expect(state.footer?.primary?.disabled).toBe(false);
    expect(state.footer?.summary).toBe(formatExpect(t.summaryReady, { changes: '1', conflicts: '0' }));
  });

  it('在途与受限并存时受限仍生效：在途清除后面板保持只读并放行重新读取', () => {
    const session = withPreview(makeSession(), previewText);
    session.actionPending = true;
    session.restricted = true;
    session.actionPending = false;
    expect(busyOf(session)).toBe(false);
    expect(previewDisabledReason(session)).toBe(t.blockedRestricted);
    expect(confirmDisabledReason(session)).toBe(t.blockedRestricted);
    const state = buildMergePanelState(session);
    expect(state.writeLocked).toBe(true);
    expect(state.banners.some((banner) => banner.id === 'restricted' && banner.actions?.some((action) => action.id === 'refresh'))).toBe(true);
    expect(state.headerActions?.find((action) => action.id === 'refresh')?.disabled).toBe(false);
  });
});

function formatExpect(template: string, params: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => params[key] ?? match);
}
