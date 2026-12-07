/**
 * 属性编辑面板纯模型测试：渲染态派生（空态、选中表单形态、二进制/开关、
 * CRLF 提示）、待写入动作判定（未改动/混用换行未编辑/开关删除语义）、
 * 保存禁用原因（含动作在途）与新增名称校验。不依赖 vscode。
 */
import { describe, expect, it } from 'vitest';
import {
  buildPropertyPanelState,
  dirtyOf,
  formFieldsOf,
  hasUnsavedChanges,
  newNameError,
  pendingActionOf,
  PROPERTY_NAME_FIELD_ID,
  PROPERTY_VALUE_FIELD_ID,
  saveDisabledReason,
  summaryOf,
  type PropertySession,
} from '../src/host/panel/propertyModel';
import { TOGGLE_VALUE, type PropertyEntry } from '../src/core/properties';
import { strings } from '../src/host/i18n';

const t = strings.propertyPanel;

function entry(name: string, value: string | Buffer, binary = false): PropertyEntry {
  return { name, value: Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8'), binary };
}

function session(patch: Partial<PropertySession> = {}): PropertySession {
  return {
    sessionId: 's1',
    wcRoot: '/tmp/wc',
    targetAbsPath: '/tmp/wc/src',
    targetRelPath: 'src',
    nodeKind: 'dir',
    phase: 'ready',
    entries: [],
    selectedName: null,
    editing: 'view',
    draftName: '',
    draftValue: '',
    nameError: null,
    valueError: null,
    error: null,
    notice: null,
    restricted: false,
    actionPending: false,
    ...patch,
  };
}

/** 选中一个既有文本属性的基础会话（草稿已对齐原值）。 */
function viewSession(entries: PropertyEntry[], selected: string, draftValue?: string): PropertySession {
  const base = session({ entries, selectedName: selected });
  const current = entries.find((item) => item.name === selected)!;
  base.draftName = current.name;
  base.draftValue = draftValue ?? (current.binary
    ? ''
    : current.value.toString('utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n'));
  return base;
}

/** 选中一个开关属性且草稿对齐勾选态的会话。 */
function toggleSession(name: string, on: boolean): PropertySession {
  const base = viewSession([entry(name, '*')], name);
  base.draftValue = on ? 'true' : 'false';
  return base;
}

describe('属性面板：无属性空态', () => {
  it('空列表渲染空态并提供「新增属性」动作，页脚计数为 0', () => {
    const state = buildPropertyPanelState(session());
    expect(state.table?.rows).toEqual([]);
    expect(state.table?.empty.title).toBe(t.emptyTitle);
    expect(state.table?.empty.action?.id).toBe('newProperty');
    expect(state.table?.empty.action?.label).toBe(t.emptyAddAction);
    expect(state.footer?.summary).toContain('0');
    // 无选中行时编辑表单没有字段，详情标题回退到区名。
    expect(formFieldsOf(session())).toEqual([]);
    expect(state.detail?.sections[0].kind).toBe('form');
    // 行选中意图声明为 selectProperty。
    expect(state.table?.rowSelectIntent).toBe('selectProperty');
    expect(state.layout?.layout).toBe('master-detail');
  });
});

describe('属性面板：选中项的表单形态', () => {
  it('文本属性：名称禁用、值为多行文本框，表格行选中且摘要取首行', () => {
    const s = viewSession([entry('svn:ignore', '*.log\nbuild\n')], 'svn:ignore');
    const fields = formFieldsOf(s);
    expect(fields).toHaveLength(2);
    expect(fields[0].id).toBe(PROPERTY_NAME_FIELD_ID);
    expect(fields[0].value).toBe('svn:ignore');
    expect(fields[0].disabled).toBe(true);
    expect(fields[1].id).toBe(PROPERTY_VALUE_FIELD_ID);
    expect(fields[1].type).toBe('textarea');
    expect(fields[1].value).toBe('*.log\nbuild\n');
    const state = buildPropertyPanelState(s);
    expect(state.table?.rows[0].selected).toBe(true);
    expect(state.table?.rows[0].cells.type).toBe(t.typeText);
    expect(state.table?.rows[0].cells.summary).toBe('*.log');
    expect(state.detail?.title).toBe('svn:ignore');
  });

  it('空值文本属性：值字段为空但仍可编辑，未改动时保存禁用', () => {
    const s = viewSession([entry('p-empty', '')], 'p-empty');
    const fields = formFieldsOf(s);
    expect(fields[1].value).toBe('');
    expect(saveDisabledReason(s)).toBe(t.saveBlockedNoChange);
    // 改动一个字符后可以保存。
    const edited = { ...s, draftValue: 'x' };
    expect(saveDisabledReason(edited)).toBeUndefined();
  });

  it('二进制属性：只有名称字段，值以字节数与十六进制说明，只能删除', () => {
    const binary = entry('p-bin', Buffer.from([0x61, 0x00, 0x62, 0xff]), true);
    const s = viewSession([binary], 'p-bin');
    const fields = formFieldsOf(s);
    expect(fields).toHaveLength(1);
    expect(fields[0].id).toBe(PROPERTY_NAME_FIELD_ID);
    const state = buildPropertyPanelState(s);
    const note = state.detail?.sections.find((section) => section.kind === 'text');
    expect(note).toBeDefined();
    const paragraphs = note && note.kind === 'text' ? note.paragraphs.join('') : '';
    expect(paragraphs).toContain('4');
    expect(paragraphs).toContain('61 00 62 ff');
    // 保存禁用（二进制只能删除），删除按钮存在。
    expect(saveDisabledReason(s)).toBe(t.saveBlockedBinary);
    const secondary = (state.footer?.secondary ?? []).map((action) => action.id);
    expect(secondary).toContain('deleteProperty');
    // 表格摘要显示字节数与开头十六进制。
    expect(summaryOf(binary)).toContain('4');
    expect(summaryOf(binary)).toContain('61 00');
  });

  it('开关属性：以「启用」复选框表达且无值文本框，关闭等同删除', () => {
    const s = toggleSession('svn:needs-lock', true);
    const fields = formFieldsOf(s);
    expect(fields).toHaveLength(2);
    expect(fields[1].type).toBe('checkbox');
    expect(fields[1].value).toBe('true');
    expect(fields[1].label).toBe(t.toggleFieldLabel);
    // 表格类型列为「开关」。
    expect(buildPropertyPanelState(s).table?.rows[0].cells.type).toBe(t.typeToggle);
    // 关闭复选框后的待写入动作是删除。
    const off = toggleSession('svn:needs-lock', false);
    expect(pendingActionOf(off)).toEqual({ kind: 'del', name: 'svn:needs-lock' });
    expect(dirtyOf(off)).toBe(true);
    // 开启（已是 *）不产生改动。
    expect(pendingActionOf(s)).toBeNull();
  });
});

describe('属性面板：待写入动作与保存门控', () => {
  it('CRLF 原值不改直接保存判为未改动；修改一行后其余换行还原 CRLF', () => {
    const original = entry('p-crlf', 'a\r\nb\r\n');
    const s = viewSession([original], 'p-crlf');
    // 归一文本回传与原字节相同：无待写入动作。
    expect(s.draftValue).toBe('a\nb\n');
    expect(pendingActionOf(s)).toBeNull();
    // 改一行后按原换行风格还原。
    const edited = { ...s, draftValue: 'a\nB\n' };
    const pending = pendingActionOf(edited);
    expect(pending?.kind).toBe('set');
    if (pending?.kind === 'set') {
      expect(pending.value.toString('utf8')).toBe('a\r\nB\r\n');
    }
    // 原值以 CRLF 换行时值字段带保持换行的帮助说明。
    expect(formFieldsOf(s)[1].help).toBe(t.crlfHelp);
  });

  it.each([
    ['CRLF 与 LF', 'a\r\nb\nc'],
    ['CRLF 与孤立 CR', 'a\r\nb\rc'],
    ['孤立 CR 与 LF', 'a\rb\nc'],
  ])('原值混用%s：不编辑没有待写入动作，改掉其中一个换行才算改动', (_label, value) => {
    const original = entry('p-mixed', value);
    const s = viewSession([original], 'p-mixed');
    // 草稿是原值的归一文本：用户没有编辑就没有未保存改动。
    expect(s.draftValue).toBe('a\nb\nc');
    expect(pendingActionOf(s)).toBeNull();
    expect(dirtyOf(s)).toBe(false);
    expect(hasUnsavedChanges(s)).toBe(false);
    expect(saveDisabledReason(s)).toBe(t.saveBlockedNoChange);
    // 改掉其中一个换行（合并前两行或后两行）才有待写入动作。
    expect(pendingActionOf({ ...s, draftValue: 'ab\nc' })?.kind).toBe('set');
    expect(pendingActionOf({ ...s, draftValue: 'a\nbc' })?.kind).toBe('set');
    expect(saveDisabledReason({ ...s, draftValue: 'a\nbc' })).toBeUndefined();
  });

  it('新增表单：本身就是未保存现场，名称为空禁用保存，开关不勾选无可写改动', () => {
    const s = session({ editing: 'new', entries: [entry('svn:ignore', '*.log')], draftName: '', draftValue: '' });
    expect(hasUnsavedChanges(s)).toBe(true);
    expect(saveDisabledReason(s)).toBe(t.saveBlockedName);
    // 非空名称即可写（值按 \n 编码）；同名被名称校验拦截。
    const named = { ...s, draftName: 'p-new', draftValue: '一\n\n' };
    expect(pendingActionOf(named)).toEqual({
      kind: 'set', name: 'p-new', value: Buffer.from('一\n\n', 'utf8'),
    });
    const duplicate = { ...s, draftName: 'svn:ignore' };
    expect(newNameError(duplicate)).toBe(t.nameDuplicateError);
    expect(saveDisabledReason(duplicate)).toBe(t.saveBlockedName);
    // 新增开关属性：不勾选时没有可写的改动，勾选写 *。
    const toggleOff = { ...s, draftName: 'svn:executable', draftValue: 'false' };
    expect(pendingActionOf(toggleOff)).toBeNull();
    const toggleOn = { ...s, draftName: 'svn:executable', draftValue: 'true' };
    expect(pendingActionOf(toggleOn)).toEqual({ kind: 'set', name: 'svn:executable', value: TOGGLE_VALUE });
  });

  it.each([
    ['值非空', Buffer.from([0x61, 0x00, 0x62, 0xff])],
    ['值为空', Buffer.alloc(0)],
  ])('二进制属性（%s）：不提供编辑，没有待写入动作也不算未保存改动', (_label, value) => {
    const s = viewSession([entry('p-bin', value, true)], 'p-bin');
    // 二进制不渲染值字段，草稿恒为空串：不能拿空串与原值比较出「改动」。
    expect(s.draftValue).toBe('');
    expect(pendingActionOf(s)).toBeNull();
    expect(dirtyOf(s)).toBe(false);
    expect(hasUnsavedChanges(s)).toBe(false);
    expect(saveDisabledReason(s)).toBe(t.saveBlockedBinary);
    // 页脚没有「取消编辑」，「新增属性」可用。
    const secondary = buildPropertyPanelState(s).footer?.secondary ?? [];
    expect(secondary.some((action) => action.id === 'cancelEdit')).toBe(false);
    expect(secondary.find((action) => action.id === 'newProperty')?.disabled).toBe(false);
  });

  it('忙碌与受限：保存/删除/新增/取消全部禁用并给出原因，重读入口保留', () => {
    const base = viewSession([entry('svn:ignore', '*.log')], 'svn:ignore');
    const saving = buildPropertyPanelState({ ...base, phase: 'saving' });
    expect(saving.busy).toBe(true);
    expect(saving.footer?.primary?.disabled).toBe(true);
    expect(saving.footer?.primary?.disabledReason).toBe(t.saveBlockedBusy);
    for (const action of saving.footer?.secondary ?? []) {
      expect(action.disabled, action.id).toBe(true);
    }
    expect(saving.headerActions?.[0].disabled).toBe(true);
    // 写限制（restricted）：只读并保留「重新读取」横幅动作。
    const restricted = buildPropertyPanelState({ ...base, restricted: true });
    expect(restricted.writeLocked).toBe(true);
    expect(restricted.banners.some((banner) => banner.actions?.some((action) => action.id === 'refresh'))).toBe(true);
    expect(saveDisabledReason({ ...base, restricted: true })).toBe(t.saveBlockedRestricted);
  });

  it('动作在途（受理后、登记前）计入忙碌：保存与次按钮禁用，重读入口和表单字段一并禁用', () => {
    const base = viewSession([entry('svn:ignore', '*.log')], 'svn:ignore');
    const pending = { ...base, actionPending: true };
    expect(pending.phase).toBe('ready');
    const state = buildPropertyPanelState(pending);
    expect(state.busy).toBe(true);
    expect(state.footer?.primary?.disabled).toBe(true);
    expect(state.footer?.primary?.disabledReason).toBe(t.saveBlockedBusy);
    for (const action of state.footer?.secondary ?? []) {
      expect(action.disabled, action.id).toBe(true);
    }
    expect(state.headerActions?.[0].disabled).toBe(true);
    expect(formFieldsOf(pending).every((field) => field.disabled)).toBe(true);
    expect(saveDisabledReason(pending)).toBe(t.saveBlockedBusy);
  });

  it('读取失败：错误横幅带「重新读取」，页脚摘要说明不能编辑', () => {
    const state = buildPropertyPanelState(session({ phase: 'loadError', error: 'svn: E155007: 失败' }));
    const errorBanner = state.banners.find((banner) => banner.id === 'error');
    expect(errorBanner?.level).toBe('error');
    expect(errorBanner?.title).toBe(t.loadErrorTitle);
    expect(errorBanner?.actions?.[0].id).toBe('refresh');
    expect(state.footer?.summary).toBe(t.summaryLoadError);
  });
});
