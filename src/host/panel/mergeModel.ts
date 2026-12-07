/**
 * 合并预览面板的会话状态与渲染态派生（纯函数，不依赖 vscode）。
 *
 * 会话保存表单草稿（来源 / 方式 / 范围原文）与第一次预览固定的参数
 * （来源 URL、peg revision、合并方式与方向）；之后的确认与执行沿用
 * 固定参数。目标、来源或范围任一变化后旧预览失效（preview.stale），
 * 必须重新预览才能确认。
 *
 * 预览与执行的展示共用解析结构（core/merging 的 MergeOutput）：
 * - 变更表格按「路径 / 内容动作 / 属性动作 / 树冲突」列展示；
 * - 跳过路径单独列出（缺失目标 / 被未纳管节点阻挡）；
 * - 段头给出的范围与方向经 describeSectionRange 表达，反向合并在
 *   界面上标明方向；
 * - 输出完全为空时按固定方向区分「没有可撤销的变更」（反向）与
 *   「预览未列出文件变更，合并可能更新合并记录」（其余，仍可确认）；
 * - 出现无法归类的行时标注「部分输出未解析」。
 */
import {
  buildMergeArgs,
  describeSectionRange,
  isReverseMerge,
  parseMergeInput,
  type MergeOutput,
  type MergeRequest,
} from '../../core/merging';
import type { NodeIdentity } from '../../core/nodeIdentity';
import { resolveSwitchTarget } from '../../core/switching';
import { format, strings } from '../i18n';
import type {
  BannerSpec,
  DetailSectionSpec,
  FooterSpec,
  FormFieldSpec,
  PanelState,
  TableSpec,
  TableRowSpec,
} from './state';

const t = strings.mergePanel;

/** 合并方式草稿（select 的取值）。 */
export type MergeDraftMode = 'auto' | 'range' | 'revision';

/** 面板阶段：表单 / 预览执行中 / 确认后复核中 / 合并执行中。 */
export type MergePhase = 'form' | 'previewing' | 'reviewing' | 'merging';

/** 表单字段的稳定 ID（syncInput 的 fieldId，参与输入序号防回退）。 */
export const MERGE_SOURCE_FIELD_ID = 'merge-source';
export const MERGE_MODE_FIELD_ID = 'merge-mode';
export const MERGE_RANGE_FIELD_ID = 'merge-range';

/** 第一次预览时固定的参数；确认与执行沿用同一组。 */
export interface MergeFixedParams {
  /** 固定的来源 URL（不含 peg）。 */
  sourceUrl: string;
  /** 固定的 peg revision（第一次预览时来源节点的最新修订）。 */
  pegRevision: number;
  /** 用户选择的合并方式与范围。 */
  request: MergeRequest;
  /** 操作记录用：范围参数（auto 为空数组，范围 `-r N:M`，单修订 `-c R`）。 */
  rangeArgs: string[];
  /** 方向：范围的起始值大于结束值为 reverse，否则 forward。 */
  direction: 'forward' | 'reverse';
}

/** 一次预览的展示数据；stale 表示草稿已偏离固定参数，须重新预览。 */
export interface MergePreviewData {
  output: MergeOutput;
  /** 脱敏后的完整 stdout（原始输出段展示用）。 */
  stdout: string;
  stale: boolean;
}

/** 执行合并后的回读结果（结论以回读为准）。 */
export interface MergeResultData {
  /** 实际执行的输出解析（各段范围取自这里）。 */
  output: MergeOutput;
  /** 脱敏后的完整 stdout。 */
  stdout: string;
  /** 回读目标范围发现的实际冲突条目数。 */
  conflicts: number;
  /** 回读到的实际 svn:mergeinfo（无值为空串）。 */
  mergeinfo: string;
}

export interface MergeSession {
  sessionId: string;
  /** 副本根（realpath 后），svn 调用的工作目录。 */
  wcRoot: string;
  /** 目标绝对路径（会话身份的一部分）。 */
  targetAbsPath: string;
  /** 目标相对副本根的路径（'.' 表示根），预览的工作目录即目标目录。 */
  targetRelPath: string;
  /** 目标节点身份（打开与重新读取时整体替换）。 */
  identity: NodeIdentity;
  phase: MergePhase;
  /**
   * 确认动作受理后、登记前的在途标志（模态确认、登记与派发前现状捕获）。
   * 这几步是异步的，计入忙碌后再次发起会被守卫拒绝，不会出现两个流程争
   * 同一次登记、后到者把正在写入的面板误标为只读。
   */
  actionPending: boolean;
  /** 来源输入草稿（`^/…` 或完整 URL）。 */
  draftSource: string;
  /** 合并方式草稿。 */
  draftMode: MergeDraftMode;
  /** 范围 / 单修订输入草稿（原文）。 */
  draftRange: string;
  /** 来源字段错误（解析失败、跨仓库、来源是文件等）。 */
  sourceError: string | null;
  /** 范围字段错误（写法非法、起止相同等）。 */
  rangeError: string | null;
  /** 横幅错误（预览失败、执行失败等）。 */
  error: string | null;
  /** info 提示（已预览 / 合并完成等）。 */
  notice: string | null;
  /** 同副本存在写限制记录（其他操作未决）：面板只读，只允许重新读取。 */
  restricted: boolean;
  /** 第一次预览固定的参数；尚未预览时为 null。 */
  fixed: MergeFixedParams | null;
  /** 最近一次预览（重新预览时整体替换）。 */
  preview: MergePreviewData | null;
  /** 最近一次执行合并的回读结果。 */
  result: MergeResultData | null;
  /**
   * 确认后自登记成功起到复核结束的取消控制器（RunOptions.signal 的来源）：
   * 派发前现状捕获、身份重查与重跑预览共用，面板关闭时一并中止。
   */
  reviewAbort: AbortController | null;
  /** 会话结束时取消预览和等待中的凭据补录。 */
  closeAbort: AbortController;
}

/** 新建会话的初始草稿（来源、范围留空，方式自动合并）。 */
export function newMergeSession(
  base: Omit<MergeSession, 'draftSource' | 'draftMode' | 'draftRange' | 'sourceError' | 'rangeError'
    | 'error' | 'notice' | 'restricted' | 'fixed' | 'preview' | 'result' | 'reviewAbort' | 'phase'
    | 'actionPending' | 'closeAbort'>,
): MergeSession {
  return {
    ...base,
    phase: 'form',
    actionPending: false,
    draftSource: '',
    draftMode: 'auto',
    draftRange: '',
    sourceError: null,
    rangeError: null,
    error: null,
    notice: null,
    restricted: false,
    fixed: null,
    preview: null,
    result: null,
    reviewAbort: null,
    closeAbort: new AbortController(),
  };
}

/** 面板是否处于不可打断阶段（预览、确认动作受理后的准备、复核或合并执行在途）。 */
export function busyOf(session: MergeSession): boolean {
  return session.phase !== 'form' || session.actionPending;
}

/** 由草稿解析合并方式与范围；非法输入返回 null（错误文案见 parseMergeInput）。 */
export function requestOfDraft(session: MergeSession): MergeRequest | null {
  if (session.draftMode === 'auto') {
    return { kind: 'auto' };
  }
  const parsed = parseMergeInput(session.draftMode, session.draftRange);
  return parsed.ok ? parsed.request : null;
}

/** 由草稿解析来源 URL（`^/` 基于目标副本的仓库根展开，其余按完整 URL 校验）。 */
export function sourceUrlOfDraft(session: MergeSession): string | null {
  const resolution = resolveSwitchTarget(session.draftSource, session.identity.repositoryRootUrl);
  return resolution.ok ? resolution.url : null;
}

/** 来源输入框的即时错误（为空不报错，解析失败给出原因）。 */
export function sourceInputError(session: MergeSession): string | null {
  if (session.draftSource.trim() === '') {
    return null;
  }
  const resolution = resolveSwitchTarget(session.draftSource, session.identity.repositoryRootUrl);
  return resolution.ok ? null : resolution.message;
}

/** 范围输入框的即时错误（方式为范围/单修订时校验原文；自动合并没有该字段）。 */
export function rangeInputError(session: MergeSession): string | null {
  if (session.draftMode === 'auto') {
    return null;
  }
  const parsed = parseMergeInput(session.draftMode, session.draftRange);
  return parsed.ok ? null : parsed.message;
}

/** 预览按钮的禁用原因；可预览时返回 undefined。 */
export function previewDisabledReason(session: MergeSession): string | undefined {
  if (busyOf(session)) {
    return t.blockedBusy;
  }
  if (session.restricted) {
    return t.blockedRestricted;
  }
  if (session.draftSource.trim() === '') {
    return t.blockedSourceEmpty;
  }
  if (resolveSwitchTarget(session.draftSource, session.identity.repositoryRootUrl).ok !== true) {
    return t.blockedSourceInvalid;
  }
  if (rangeInputError(session)) {
    return t.blockedRangeInvalid;
  }
  return undefined;
}

/** 确认按钮的禁用原因；可确认时返回 undefined。 */
export function confirmDisabledReason(session: MergeSession): string | undefined {
  if (busyOf(session)) {
    return t.blockedBusy;
  }
  if (session.restricted) {
    return t.blockedRestricted;
  }
  if (!session.preview || !session.fixed) {
    return t.blockedNoPreview;
  }
  if (session.preview.stale) {
    return t.blockedStale;
  }
  return undefined;
}

/** 确认模态框的正文：目标、来源、方式与范围、预计变更数与冲突数。 */
export function confirmMessageOf(session: MergeSession): string {
  const fixed = session.fixed!;
  const changes = session.preview?.output.changes.length ?? 0;
  const conflicts = conflictCountOf(session.preview?.output);
  return format(t.confirmMessage, {
    target: session.targetRelPath === '.' ? session.targetAbsPath : session.targetAbsPath,
    source: fixed.sourceUrl,
    mode: modeLabelOf(fixed.request, fixed.direction),
    changes: String(changes),
    conflicts: String(conflicts),
  });
}

/** 输出的预计冲突数（汇总口径：文本 + 属性 + 树冲突）。 */
export function conflictCountOf(output: MergeOutput | undefined): number {
  if (!output?.summary) {
    // 没有汇总段时按状态行的冲突动作计数（C 动作与树冲突标记）。
    return (output?.changes ?? []).filter((change) => change.content === 'C' || change.properties === 'C' || change.treeConflict).length;
  }
  return output.summary.text + output.summary.property + output.summary.tree;
}

/** 方式与范围的展示文案（确认框与参数区共用）。 */
export function modeLabelOf(request: MergeRequest, direction: 'forward' | 'reverse'): string {
  if (request.kind === 'auto') {
    return t.modeAuto;
  }
  if (request.kind === 'revision') {
    return format(t.modeRevision, { revision: String(request.revision) });
  }
  const base = format(t.modeRange, { range: `${request.start}:${request.end}` });
  return direction === 'reverse' ? `${base}（${t.directionReverse}）` : base;
}

/** 由草稿构造固定参数（预览入口在来源节点校验通过后调用）。 */
export function fixedParamsOf(sourceUrl: string, pegRevision: number, request: MergeRequest): MergeFixedParams {
  const direction: 'forward' | 'reverse' = isReverseMerge(request) ? 'reverse' : 'forward';
  const rangeArgs = request.kind === 'range'
    ? ['-r', `${request.start}:${request.end}`]
    : request.kind === 'revision' ? ['-c', String(request.revision)] : [];
  return { sourceUrl, pegRevision, request, rangeArgs, direction };
}

/**
 * 草稿偏离固定参数时把预览标记为失效（目标、来源或范围任一变化后旧预览
 * 不可信，必须重新预览才能确认）。只置位不复位：恢复原输入也不解除失效，
 * 重新预览时整体替换预览对象自然清除。
 */
export function markStaleIfChanged(s: MergeSession): void {
  if (!s.fixed || !s.preview || s.preview.stale) {
    return;
  }
  const request = requestOfDraft(s);
  const sourceUrl = sourceUrlOfDraft(s);
  if (request === null || sourceUrl === null
    || sourceUrl !== s.fixed.sourceUrl
    || JSON.stringify(request) !== JSON.stringify(s.fixed.request)) {
    s.preview.stale = true;
  }
}

/** 预览命令参数（dryRun=true 预览 / false 执行）。 */
export function mergeArgsOf(fixed: MergeFixedParams, dryRun: boolean): string[] {
  return buildMergeArgs(fixed.request, fixed.sourceUrl, fixed.pegRevision, dryRun);
}

/* --------------------------- 展示派生 --------------------------- */

/** 表单字段：来源输入、方式下拉、范围输入（自动合并时不渲染范围字段）。 */
export function formFieldsOf(session: MergeSession): FormFieldSpec[] {
  const locked = busyOf(session) || session.restricted;
  const fields: FormFieldSpec[] = [
    {
      id: MERGE_SOURCE_FIELD_ID,
      label: t.sourceFieldLabel,
      value: session.draftSource,
      type: 'text',
      disabled: locked,
      // 控制器错误（来源节点被拒等）优先；否则按输入原文即时校验。
      error: session.sourceError ?? sourceInputError(session) ?? undefined,
      placeholder: '^/branches/dev 或完整 URL',
      help: t.sourceFieldHelp,
    },
    {
      id: MERGE_MODE_FIELD_ID,
      label: t.modeFieldLabel,
      value: session.draftMode,
      type: 'select',
      options: [
        { value: 'auto', label: t.modeAuto },
        { value: 'range', label: t.modeRangeChoice },
        { value: 'revision', label: t.modeRevisionChoice },
      ],
      disabled: locked,
    },
  ];
  if (session.draftMode !== 'auto') {
    fields.push({
      id: MERGE_RANGE_FIELD_ID,
      label: session.draftMode === 'range' ? t.rangeFieldLabel : t.revisionFieldLabel,
      value: session.draftRange,
      type: 'text',
      disabled: locked,
      // 控制器错误（预览被拒等）优先；否则按输入原文即时校验。
      error: session.rangeError ?? rangeInputError(session) ?? undefined,
      placeholder: session.draftMode === 'range' ? '3:5' : '7',
      help: session.draftMode === 'range' ? t.rangeFieldHelp : t.revisionFieldHelp,
    });
  }
  return fields;
}

/** 外部定义说明：svn merge 不处理外部定义，预览与执行都不触碰。 */
function externalsNote(): string {
  return t.externalsNote;
}

/** 预览区的详情段：合并参数、段范围与方向、说明与原始输出。 */
export function detailOf(session: MergeSession): PanelState['detail'] {
  const sections: DetailSectionSpec[] = [];
  const fixed = session.fixed;
  if (fixed) {
    const entries: Array<{ label: string; value: string; mono?: boolean }> = [
      { label: t.detailSource, value: fixed.sourceUrl, mono: true },
      { label: t.detailPeg, value: `r${fixed.pegRevision}`, mono: true },
      { label: t.detailMode, value: modeLabelOf(fixed.request, fixed.direction) },
    ];
    if (fixed.direction === 'reverse') {
      entries.push({ label: t.detailDirection, value: t.directionReverse });
    }
    sections.push({ kind: 'kv', heading: t.paramsHeading, entries });
    const preview = session.preview;
    if (preview) {
      const notes: string[] = [];
      if (preview.output.sections.length > 0) {
        for (const section of preview.output.sections) {
          notes.push(format(t.sectionLine, {
            direction: section.direction === 'reverse' ? t.directionReverse : t.directionForward,
            range: describeSectionRange(section),
            target: section.target,
          }));
        }
      }
      if (preview.output.unparsed) {
        notes.push(t.unparsedNote);
      }
      const summary = preview.output.summary;
      if (summary) {
        notes.push(format(t.summaryLine, {
          text: String(summary.text),
          property: String(summary.property),
          tree: String(summary.tree),
          skipped: String(summary.skipped),
        }));
      }
      if (preview.output.skipped.length > 0) {
        for (const skipped of preview.output.skipped) {
          notes.push(format(t.skippedLine, {
            path: skipped.path,
            reason: skipped.reason === 'missing-target' ? t.skippedMissing : t.skippedObstructed,
          }));
        }
      }
      const empty = preview.output.sections.length === 0
        && preview.output.changes.length === 0
        && preview.output.skipped.length === 0;
      if (empty) {
        notes.push(fixed.direction === 'reverse' ? t.emptyReverseNote : t.emptyForwardNote);
      }
      if (notes.length > 0) {
        sections.push({ kind: 'text', heading: t.previewHeading, paragraphs: notes });
      }
      sections.push({ kind: 'pre', heading: t.rawHeading, text: rawTextOf(preview) });
    }
  } else if (session.phase === 'form') {
    sections.push({ kind: 'text', heading: t.previewHeading, paragraphs: [t.previewEmptyNote, externalsNote()] });
  }
  const result = session.result;
  if (result) {
    const entries: Array<{ label: string; value: string; mono?: boolean }> = [
      { label: t.resultConflicts, value: String(result.conflicts) },
      { label: t.resultMergeinfo, value: result.mergeinfo === '' ? t.mergeinfoNone : result.mergeinfo, mono: true },
    ];
    for (const section of result.output.sections) {
      entries.push({
        label: t.resultSection,
        value: format(t.sectionLine, {
          direction: section.direction === 'reverse' ? t.directionReverse : t.directionForward,
          range: describeSectionRange(section),
          target: section.target,
        }),
      });
    }
    // 实际执行被跳过的路径逐条列出：新增目录下的文件被未纳管文件阻挡时
    // 预览仍列为新增，只有实际输出才报告跳过，不能只留在原始输出里。
    for (const skipped of result.output.skipped) {
      entries.push({
        label: t.resultSkipped,
        value: format(t.skippedLine, {
          path: skipped.path,
          reason: skipped.reason === 'missing-target' ? t.skippedMissing : t.skippedObstructed,
        }),
      });
    }
    sections.push({ kind: 'kv', heading: t.resultHeading, entries });
    sections.push({ kind: 'pre', heading: t.rawHeading, text: rawTextOf(result) });
    if (result.conflicts > 0) {
      sections.push({ kind: 'actions', actions: [{ id: 'openMergeConflicts', label: t.openConflictsButton }] });
    }
  }
  return { title: t.detailTitle, sections };
}

/** 原始输出段：raw 行 + 完整 stdout（宿主侧已脱敏）。 */
function rawTextOf(data: { output: MergeOutput; stdout: string }): string {
  const parts: string[] = [];
  if (data.output.raw.length > 0) {
    parts.push(...data.output.raw);
  }
  if (data.stdout.trim() !== '') {
    parts.push('', '[stdout]', data.stdout.replace(/\r/g, '\n'));
  }
  return parts.join('\n');
}

/** 预览变更表格：路径、内容动作、属性动作、树冲突（保持输出顺序）。 */
export function previewTableOf(preview: MergePreviewData | null): TableSpec {
  const rows: TableRowSpec[] = (preview?.output.changes ?? []).map((change, index) => ({
    id: `change-${change.section}-${index}`,
    cells: {
      path: change.path,
      // 第一列为空有两种行：只有属性变更（标注「仅属性」）与树冲突（svn 把
      // 动作写在第四列，内容列留空，由树冲突列标出）。
      content: change.content === '' ? (change.treeConflict ? '' : t.actionPropertyOnly) : change.content,
      properties: change.properties,
      tree: change.treeConflict ? t.treeConflictYes : '',
    },
  }));
  return {
    id: 'merge-preview',
    columns: [
      { key: 'path', label: t.columnPath },
      { key: 'content', label: t.columnContent },
      { key: 'properties', label: t.columnProperties },
      { key: 'tree', label: t.columnTree },
    ],
    sort: { key: 'path', direction: 'asc' },
    pagination: { page: 1, pageSize: Math.max(1, rows.length), total: rows.length, pageCount: 1 },
    rows,
    empty: { title: t.tableEmptyTitle, detail: preview?.stale ? t.tableStaleDetail : t.tableEmptyDetail },
  };
}

function bannersOf(session: MergeSession): BannerSpec[] {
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
  if (session.preview?.stale) {
    banners.push({ id: 'stale', level: 'warn', title: t.staleTitle, dismissable: false });
  }
  if (session.error) {
    banners.push({ id: 'error', level: 'error', title: t.errorTitle, detail: session.error, preformatted: true });
  }
  if (session.notice) {
    banners.push({ id: 'notice', level: 'info', title: session.notice });
  }
  return banners;
}

/** 页脚摘要：各执行阶段给阶段说明；确认已受理但尚未进入复核时说明在途。 */
export function summaryOf(session: MergeSession): string {
  switch (session.phase) {
    case 'previewing':
      return t.summaryPreviewing;
    case 'reviewing':
      return t.summaryReviewing;
    case 'merging':
      return t.summaryMerging;
    default:
      if (session.actionPending) {
        return t.summaryConfirming;
      }
      return session.preview?.stale
        ? t.summaryStale
        : format(t.summaryReady, {
          changes: String(session.preview?.output.changes.length ?? 0),
          conflicts: String(conflictCountOf(session.preview?.output)),
        });
  }
}

/** 页脚：摘要 + 确认合并主按钮 + 预览/处理冲突/取消复核次按钮。 */
export function footerOf(session: MergeSession): FooterSpec {
  const secondary: FooterSpec['secondary'] = [];
  const previewReason = previewDisabledReason(session);
  secondary.push({
    id: 'mergePreview',
    label: t.previewButton,
    disabled: previewReason !== undefined,
    disabledReason: previewReason,
  });
  if (session.result && session.result.conflicts > 0) {
    secondary.push({ id: 'openMergeConflicts', label: t.openConflictsButton });
  }
  if (session.phase === 'reviewing') {
    secondary.push({ id: 'cancelMergeReview', label: t.cancelReviewButton });
  }
  const confirmReason = confirmDisabledReason(session);
  return {
    summary: summaryOf(session),
    primary: {
      id: 'mergeConfirm',
      label: t.confirmButton,
      disabled: confirmReason !== undefined,
      disabledReason: confirmReason,
    },
    secondary,
  };
}

/** 目标展示名：副本根目录名 + 相对路径（复用通用 targetLabel 模板）。 */
export function targetLabelOf(session: MergeSession): string {
  const rel = session.targetRelPath === '.' ? '' : session.targetRelPath;
  const rootName = session.wcRoot.split('/').filter(Boolean).slice(-1)[0] ?? session.wcRoot;
  return rel === ''
    ? format(strings.panel.targetLabelRoot, { name: rootName })
    : format(strings.panel.targetLabelPath, { name: rootName, rel });
}

/** 会话状态 → 面板渲染态（顶部表单 + 预览表格 + 详情与页脚全量派生）。 */
export function buildMergePanelState(session: MergeSession): PanelState {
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
    hint: externalsNote(),
    form: {
      id: 'merge-form',
      busy: busyOf(session),
      fields: formFieldsOf(session),
    },
    table: previewTableOf(session.preview),
    layout: {
      layout: 'master-detail',
      masterLabel: t.masterLabel,
      detailLabel: t.detailLabel,
      masterScrollKey: 'merge-preview',
      detailScrollKey: 'merge-form',
    },
    detail: detailOf(session),
    footer: footerOf(session),
  };
}
