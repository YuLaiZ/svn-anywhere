/**
 * 属性编辑面板的会话状态与渲染态派生（纯函数，不依赖 vscode）。
 *
 * 会话只保存一份磁盘快照（entries，读取/刷新时整体替换）与编辑草稿
 * （draftName/draftValue）；「待写入动作」由草稿相对选中条目实时派生，
 * 不保留第二份待保存状态。值的换行归一与还原由 core/properties 承担：
 * 发给面板的文本已归一为 \n，回传时按原值的换行风格转回字节。
 *
 * 写入意图只携带稳定标识（属性名、动作与字节摘要），路径由控制器从
 * 会话映射；属性名作为表格行 id，选中与校验都按名称定位。
 */
import {
  isToggleProperty,
  propertyBytes,
  propertyText,
  TOGGLE_VALUE,
  type PropertyEntry,
} from '../../core/properties';
import { format, strings } from '../i18n';
import type {
  ActionSpec,
  BannerSpec,
  DetailSectionSpec,
  FooterSpec,
  FormFieldSpec,
  PanelState,
  TableSpec,
  TableRowSpec,
} from './state';

const t = strings.propertyPanel;

export type PropertyPhase = 'loading' | 'loadError' | 'ready' | 'saving';

/** 名称与值两个输入字段的稳定 ID（syncInput 的 fieldId，参与输入序号防回退）。 */
export const PROPERTY_NAME_FIELD_ID = 'prop-name';
export const PROPERTY_VALUE_FIELD_ID = 'prop-value';

export interface PropertySession {
  sessionId: string;
  /** 副本根（realpath 后），svn 调用的工作目录。 */
  wcRoot: string;
  /** 目标绝对路径（与会话同代的展示名来源）。 */
  targetAbsPath: string;
  /** 相对副本根的执行目标（'.' 表示根），读取与写入共用。 */
  targetRelPath: string;
  nodeKind: 'file' | 'dir';
  phase: PropertyPhase;
  /** 读取到的属性条目（按名称升序），刷新时整体替换。 */
  entries: PropertyEntry[];
  /** 选中查看的属性名；null 表示没有选中行（无属性或读取失败）。 */
  selectedName: string | null;
  /** 编辑形态：view=查看/编辑既有属性；new=新增表单。 */
  editing: 'view' | 'new';
  draftName: string;
  /**
   * 值草稿：文本属性为归一后的文本；开关属性为 'true'/'false'；
   * 二进制属性不使用（不渲染值字段）。
   */
  draftValue: string;
  /** 名称字段的错误（新增为空/同名、SVN 名称非法）。 */
  nameError: string | null;
  /** 值字段的错误（如 svn:eol-style 非法值被 SVN 拒绝）。 */
  valueError: string | null;
  /** 横幅错误（读取失败、写入失败、外部修改）。 */
  error: string | null;
  /** 错误分类（横幅标题派生）；读取失败按 phase 判定，不进该字段。 */
  errorKind?: 'write' | 'external';
  /** info 提示（已保存/已删除/已重新读取等）。 */
  notice: string | null;
  /** 同资源存在写限制记录（其他操作未决）：面板只读，只允许重读。 */
  restricted: boolean;
  /**
   * 保存或删除动作受理后、登记前的在途标志（确认、写入前复核与登记）。
   * 这几步是异步的，计入忙碌后再次发起会被守卫拒绝，不会出现两个流程争
   * 同一次登记、被拒的一方把正在写入的面板标成只读。
   */
  actionPending: boolean;
}

/** 草稿相对既有值的待写入动作；null 表示没有可写的改动。 */
export type PropertyPendingAction =
  | { kind: 'set'; name: string; value: Buffer }
  | { kind: 'del'; name: string };

/**
 * 由草稿派生的待写入动作：
 * - 新增表单：名称非空才可写；开关属性勾选才写 `*`（不勾选等于什么都不做）；
 *   新增属性的值一律按 `\n`（draftValue 即归一文本，直接编码）。
 * - 编辑既有：开关属性开启写 `*`、关闭等同删除；二进制属性不提供编辑，
 *   不派生写入动作；文本属性的草稿与原值的归一文本相同即未改动，不同时
 *   按原值的换行风格转回字节。
 */
export function pendingActionOf(session: PropertySession): PropertyPendingAction | null {
  if (session.phase !== 'ready' || session.restricted) {
    return null;
  }
  if (session.editing === 'new') {
    const name = session.draftName;
    if (name.length === 0) {
      return null;
    }
    if (isToggleProperty(name)) {
      return session.draftValue === 'true'
        ? { kind: 'set', name, value: Buffer.from(TOGGLE_VALUE) }
        : null;
    }
    return { kind: 'set', name, value: Buffer.from(session.draftValue, 'utf8') };
  }
  const entry = session.entries.find((candidate) => candidate.name === session.selectedName);
  if (!entry) {
    return null;
  }
  // 二进制属性不提供编辑，不派生写入动作：它的草稿恒为空串，按草稿转回
  // 字节会得出「改成了空值」。
  if (entry.binary) {
    return null;
  }
  if (isToggleProperty(entry.name)) {
    if (session.draftValue === 'true') {
      return entry.value.equals(TOGGLE_VALUE) ? null : { kind: 'set', name: entry.name, value: Buffer.from(TOGGLE_VALUE) };
    }
    return { kind: 'del', name: entry.name };
  }
  // 草稿与原值的归一文本相同即未编辑：原值混用多种换行时，按整体风格
  // 转回的字节不等于原值，只比字节会把未编辑误判成改动。
  const text = propertyText(entry);
  if (text !== undefined && text === session.draftValue) {
    return null;
  }
  const bytes = propertyBytes(session.draftValue, entry);
  return bytes.equals(entry.value) ? null : { kind: 'set', name: entry.name, value: bytes };
}

/** 草稿相对既有值是否有待写入改动（新增表单本身也算未保存改动）。 */
export function dirtyOf(session: PropertySession): boolean {
  return pendingActionOf(session) !== null;
}

/** 是否存在会被目标切换/重读丢弃的编辑现场（新增表单或待写入改动）。 */
export function hasUnsavedChanges(session: PropertySession): boolean {
  return session.editing === 'new' || dirtyOf(session);
}

/** 面板是否处于不可打断阶段（属性读取、动作受理后的准备或属性写入在途）。 */
export function busyOf(session: PropertySession): boolean {
  return session.phase === 'loading' || session.phase === 'saving' || session.actionPending;
}

/** 保存按钮的禁用原因；可保存时返回 undefined。 */
export function saveDisabledReason(session: PropertySession): string | undefined {
  if (busyOf(session)) {
    return t.saveBlockedBusy;
  }
  if (session.phase === 'loadError') {
    return t.summaryLoadError;
  }
  if (session.restricted) {
    return t.saveBlockedRestricted;
  }
  const entry = session.editing === 'view'
    ? session.entries.find((candidate) => candidate.name === session.selectedName)
    : undefined;
  if (session.editing === 'view' && entry?.binary) {
    return t.saveBlockedBinary;
  }
  if (session.editing === 'new' && newNameError(session)) {
    return t.saveBlockedName;
  }
  if (!dirtyOf(session)) {
    return t.saveBlockedNoChange;
  }
  return undefined;
}

/** 新增表单的名称校验（保存前调用）：空名或同名返回错误文案。 */
export function newNameError(session: PropertySession): string | null {
  if (session.editing !== 'new') {
    return null;
  }
  if (session.draftName.length === 0) {
    return t.nameEmptyError;
  }
  if (session.entries.some((entry) => entry.name === session.draftName)) {
    return t.nameDuplicateError;
  }
  return null;
}

/* --------------------------- 展示派生 --------------------------- */

/** 开头至多 16 字节的十六进制（空格分隔，超出补省略号）。 */
export function hexPreview(value: Buffer, maxBytes = 16): string {
  const hex = [...value.subarray(0, maxBytes)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join(' ');
  return value.length > maxBytes ? `${hex} …` : hex;
}

/** 表格摘要列：文本取首行（过长截断），二进制与开关取字节/`*` 摘要。 */
export function summaryOf(entry: PropertyEntry): string {
  if (isToggleProperty(entry.name)) {
    return entry.value.toString('utf8');
  }
  if (entry.binary) {
    return format(t.summaryBinary, { bytes: String(entry.value.length), hex: hexPreview(entry.value) });
  }
  const firstLine = (propertyText(entry) ?? '').split('\n')[0] ?? '';
  const limit = 120;
  return firstLine.length > limit ? `${firstLine.slice(0, limit)}…` : firstLine;
}

function typeLabelOf(entry: PropertyEntry): string {
  if (isToggleProperty(entry.name)) {
    return t.typeToggle;
  }
  return entry.binary ? t.typeBinary : t.typeText;
}

/** 属性表格：行为属性名，单选选中发 selectProperty（rowSelectIntent 机制）。 */
export function propertyTableOf(session: PropertySession): TableSpec {
  const rows: TableRowSpec[] = session.entries.map((entry) => ({
    id: entry.name,
    cells: {
      name: entry.name,
      type: typeLabelOf(entry),
      summary: summaryOf(entry),
    },
    selected: session.editing === 'view' && entry.name === session.selectedName,
    selectionLabel: format(t.rowSelectLabel, { name: entry.name }),
  }));
  return {
    id: 'property-list',
    columns: [
      { key: 'name', label: t.columnName },
      { key: 'type', label: t.columnType },
      { key: 'summary', label: t.columnSummary },
    ],
    sort: { key: 'name', direction: 'asc' },
    pagination: {
      page: 1,
      pageSize: Math.max(1, rows.length),
      total: rows.length,
      pageCount: 1,
    },
    rows,
    rowSelectIntent: 'selectProperty',
    empty: {
      title: t.emptyTitle,
      detail: t.emptyDetail,
      action: { id: 'newProperty', label: t.emptyAddAction, disabled: session.restricted },
    },
  };
}

/** 查看态选中的既有条目；新增表单与未选中时为 undefined。 */
export function selectedEntry(session: PropertySession): PropertyEntry | undefined {
  if (session.editing !== 'view') {
    return undefined;
  }
  return session.entries.find((entry) => entry.name === session.selectedName);
}

/** 编辑表单字段：查看态名称禁用；二进制不渲染值字段（说明由详情段承载）。 */
export function formFieldsOf(session: PropertySession): FormFieldSpec[] {
  const locked = busyOf(session) || session.phase === 'loadError' || session.restricted;
  const entry = selectedEntry(session);
  // 查看态没有选中行（无属性/读取失败）时没有可编辑表单。
  if (session.editing === 'view' && !entry) {
    return [];
  }
  const nameField: FormFieldSpec = {
    id: PROPERTY_NAME_FIELD_ID,
    label: t.nameFieldLabel,
    value: session.editing === 'new' ? session.draftName : session.selectedName ?? '',
    type: 'text',
    disabled: session.editing === 'view' || locked,
    error: session.nameError ?? undefined,
  };
  const toggleName = session.editing === 'new'
    ? session.draftName
    : entry?.name ?? '';
  if (session.editing === 'view' && entry?.binary) {
    return [nameField];
  }
  if (isToggleProperty(toggleName)) {
    return [
      nameField,
      {
        id: PROPERTY_VALUE_FIELD_ID,
        label: t.toggleFieldLabel,
        value: session.draftValue === 'true' ? 'true' : 'false',
        type: 'checkbox',
        disabled: locked,
        help: t.toggleNote,
      },
    ];
  }
  return [
    nameField,
    {
      id: PROPERTY_VALUE_FIELD_ID,
      label: t.valueFieldLabel,
      value: session.draftValue,
      type: 'textarea',
      disabled: locked,
      error: session.valueError ?? undefined,
      placeholder: '',
      help: session.editing === 'view' && entry && (entry.value.includes('\r\n') || entry.value.includes('\r'))
        ? t.crlfHelp
        : undefined,
    },
  ];
}

/** 详情区：编辑表单段；二进制属性追加只读说明段（只能删除）。 */
export function detailOf(session: PropertySession): PanelState['detail'] {
  const entry = selectedEntry(session);
  const sections: DetailSectionSpec[] = [
    {
      kind: 'form',
      heading: session.editing === 'new' ? t.newFormHeading : t.editFormHeading,
      form: {
        id: 'property-editor',
        busy: busyOf(session),
        fields: formFieldsOf(session),
      },
    },
  ];
  if (session.editing === 'view' && entry?.binary) {
    sections.push({
      kind: 'text',
      heading: t.binaryHeading,
      paragraphs: [
        format(t.binaryNote, { bytes: String(entry.value.length), hex: hexPreview(entry.value) }),
      ],
    });
  }
  return {
    title: session.editing === 'new' ? t.newFormHeading : session.selectedName ?? t.detailLabel,
    sections,
  };
}

/** 页脚：摘要 + 保存主按钮 + 删除/新增/取消次按钮（出现条件见任务口径）。 */
export function footerOf(session: PropertySession): FooterSpec {
  const busy = busyOf(session);
  const summary = session.phase === 'loading'
    ? t.summaryLoading
    : session.phase === 'saving'
      ? t.summarySaving
      : session.phase === 'loadError'
        ? t.summaryLoadError
        : format(t.summaryCount, { count: String(session.entries.length) });
  const saveDisabled = saveDisabledReason(session) !== undefined;
  const saveReason = saveDisabledReason(session);
  const secondary: ActionSpec[] = [];
  if (session.editing === 'view' && session.selectedName !== null) {
    secondary.push({ id: 'deleteProperty', label: t.deleteButton, disabled: busy || session.restricted });
  }
  secondary.push({
    id: 'newProperty',
    label: t.addButton,
    disabled: busy || session.restricted || hasUnsavedChanges(session),
    disabledReason: session.editing === 'new' ? t.addBlockedEditing : t.addBlockedDirty,
  });
  if (hasUnsavedChanges(session)) {
    secondary.push({ id: 'cancelEdit', label: t.cancelButton, disabled: busy || session.restricted });
  }
  return {
    summary,
    primary: { id: 'saveProperty', label: t.saveButton, disabled: saveDisabled, disabledReason: saveReason },
    secondary,
  };
}

function bannersOf(session: PropertySession): BannerSpec[] {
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
      : session.errorKind === 'external'
        ? t.externalModifiedTitle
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
export function targetLabelOf(session: PropertySession): string {
  const rel = session.targetRelPath === '.' ? '' : session.targetRelPath;
  const rootName = session.wcRoot.split('/').filter(Boolean).slice(-1)[0] ?? session.wcRoot;
  return rel === ''
    ? format(strings.panel.targetLabelRoot, { name: rootName })
    : format(strings.panel.targetLabelPath, { name: rootName, rel });
}

/** 会话状态 → 面板渲染态（表格、编辑详情、页脚与横幅全量派生）。 */
export function buildPropertyPanelState(session: PropertySession): PanelState {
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
      masterScrollKey: 'property-list',
      detailScrollKey: 'property-editor',
    },
    table: propertyTableOf(session),
    detail: detailOf(session),
    footer: footerOf(session),
  };
}
