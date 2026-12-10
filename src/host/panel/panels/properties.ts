/**
 * 属性编辑面板控制器：节点属性的读取、新增、修改与删除（宿主侧业务决策）。
 *
 * - 目标为已纳管的文件或目录：以副本根为工作目录、传相对路径读取
 *   `svn proplist --xml --verbose --depth empty`；未纳管提示后结束，
 *   其余读取错误在面板内呈现错误横幅与「重新读取」。
 * - 每次写入经 beginRecordedWrite 登记操作（kind 'property'，固定意图只记
 *   名称、动作与字节摘要），再经 executeReviewedWrite 派发与回读结算：
 *   写入前复核该属性仍是会话快照中的状态（外部修改不覆盖），命令失败后
 *   重读比较该属性是否与写入前相同——相同按未生效结算（记录移除、限制
 *   解除），不同按结果未知转 unknown。
 * - 开关属性（svn:needs-lock / svn:executable）开启写 `*`、关闭等同删除
 *   （同样先确认）；二进制值不做文本编辑，只能删除。
 * - 保存与删除动作受理即置在途并计入忙碌，到流程结束才清除：确认、写入前
 *   复核与登记都在异步窗口里，期间重复发起、切换选中行与重读都被拒绝。
 * - 面板关闭即丢弃草稿，重开从磁盘现状读取；同目标重入复用面板并重读
 *   （忙碌时只显示面板），新目标切换会话（有未保存修改先确认）。
 */
import * as vscode from 'vscode';
import { statSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { extractSvnErrorCodes, SvnError } from '../../../core/errors';
import { getOperationRegistry } from '../../../core/operations';
import {
  buildPropertyWriteArgs,
  isToggleProperty,
  propertyDigest,
  propertyText,
  readNodeProperties,
  TOGGLE_VALUE,
  writeNodeProperty,
  type PropertyEntry,
  type PropertyWrite,
} from '../../../core/properties';
import { beginRecordedWrite, executeReviewedWrite } from '../../commands/reviewedWrite';
import { resolveWorkingCopyTarget, type WcTarget } from '../../commands/target';
import { readSvnPath, readTimeoutMs } from '../../config';
import { format, strings } from '../../i18n';
import { decodingRunOptions, logCommand, logExitCode, showOutputOnError } from '../../output';
import { confirmModal } from '../../ui/confirm';
import { createPanel, type PanelHandle } from '../host';
import { createPropertiesPanelGates } from '../gates';
import type { Intent } from '../protocol';
import {
  buildPropertyPanelState,
  busyOf,
  hasUnsavedChanges,
  newNameError,
  pendingActionOf,
  PROPERTY_NAME_FIELD_ID,
  PROPERTY_VALUE_FIELD_ID,
  targetLabelOf,
  type PropertyPendingAction,
  type PropertySession,
} from '../propertyModel';

const PANEL_ID = 'properties';
const t = strings.propertyPanel;

let panelContext: vscode.ExtensionContext | undefined;
let handle: PanelHandle | undefined;
let session: PropertySession | undefined;
let formRevision = 0;

/** activate 时注入宿主上下文（照深度面板的写法）。 */
export function setPropertyPanelContext(context: vscode.ExtensionContext): void {
  panelContext = context;
}

/** 编程打开入口：给定的副本目标直接进入面板（供其他模块注入使用）。 */
export async function openPropertiesPanel(target: WcTarget): Promise<void> {
  if (!panelContext) {
    throw new Error('属性面板尚未初始化');
  }
  let nodeKind: 'file' | 'dir';
  try {
    nodeKind = statSync(target.targetPath).isDirectory() ? 'dir' : 'file';
  } catch {
    void vscode.window.showInformationMessage(t.targetMissing);
    return;
  }
  const targetRelPath = relative(target.wcRoot, target.targetPath).split(sep).join('/') || '.';
  // 预检已纳管：未纳管目标读取属性即报错，提示后结束（不打开面板）。
  // 其余读取错误仍打开面板，由错误横幅与「重新读取」呈现。
  const probe = await readNodeProperties(readSvnPath(), targetRelPath, runOptions(target.wcRoot));
  if (probe.status === 'error' && /\bW200005\b|\bE200005\b/.test(probe.message)) {
    void vscode.window.showInformationMessage(t.notVersioned);
    return;
  }
  await openSession(target.wcRoot, target.targetPath, targetRelPath, nodeKind);
}

/** 「编辑属性」命令入口：解析目标、预检已纳管后打开面板。 */
export async function commandEditProperties(uri?: vscode.Uri): Promise<void> {
  const target = await resolveWorkingCopyTarget(uri, strings.command.editProperties, 'property');
  if (!target || !panelContext) {
    return;
  }
  await openPropertiesPanel(target);
}

/** 测试辅助：重置模块级面板状态（真实宿主不需要）。 */
export function resetPropertiesPanelForTest(): void {
  handle = undefined;
  session = undefined;
  panelContext = undefined;
  formRevision = 0;
}

/* ------------------------------ 面板会话 ------------------------------ */

function runOptions(cwd: string) {
  return {
    cwd,
    timeoutMs: readTimeoutMs(),
    // 命令回显逐条写入属性频道：core 原语执行前回调真实 args。
    onLog: (args: string[], at?: string) => logCommand(readSvnPath(), args, at ?? cwd, 'property'),
    onExit: (code: number) => logExitCode(code, 'property'),
    ...decodingRunOptions('property'),
  };
}

function pushRender(): void {
  if (!session || !handle) {
    return;
  }
  handle.update({ ...buildPropertyPanelState(session), formRevision }, handle.sessionId);
}

/** 以流程启动时捕获的局部会话/面板推帧：面板销毁后 update 空转吞掉。 */
function pushRenderFor(s: PropertySession, panel: PanelHandle): void {
  panel.update({ ...buildPropertyPanelState(s), formRevision }, panel.sessionId);
}

function sortEntries(entries: PropertyEntry[]): PropertyEntry[] {
  return [...entries].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
}

/** 草稿对齐选中条目的原值（开关属性换算为 'true'/'false'）。 */
function syncDraftToSelection(s: PropertySession): void {
  const entry = s.entries.find((candidate) => candidate.name === s.selectedName);
  if (!entry) {
    s.draftName = '';
    s.draftValue = '';
    return;
  }
  s.draftName = entry.name;
  s.draftValue = isToggleProperty(entry.name)
    ? (entry.value.equals(TOGGLE_VALUE) ? 'true' : 'false')
    : propertyText(entry) ?? '';
}

async function openSession(
  wcRoot: string,
  targetAbsPath: string,
  targetRelPath: string,
  nodeKind: 'file' | 'dir',
): Promise<void> {
  if (!panelContext) {
    return;
  }
  const sameTarget = session?.wcRoot === wcRoot && session?.targetAbsPath === targetAbsPath;
  if (handle && sameTarget && session) {
    handle.reveal();
    // 同目标重入：非忙碌（含动作在途）时重读刷新；忙碌时只 reveal。
    if (!busyOf(session)) {
      await loadProperties(handle.sessionId);
    }
    return;
  }
  if (handle && session) {
    // 确认框是异步窗口：记下进入时的会话，确认后据此判断会话是否已被换掉。
    const s = session;
    // 读取、写入与动作在途都拒绝切换：在途动作的目标不能在确认、复核或
    // 登记期间被换成新会话。
    if (busyOf(session)) {
      void vscode.window.showWarningMessage(
        format(strings.panel.panelBusySwitchRejected, { target: targetAbsPath }),
      );
      return;
    }
    if (hasUnsavedChanges(session)) {
      const ok = await confirmModal(t.switchDiscardTitle, t.switchDiscardButton);
      if (!ok) {
        return;
      }
    }
    // 面板还在才切换：确认期间会话已被别的请求换掉，或面板忙碌使切换被拒，
    // 都提示后结束；面板已关闭则不在此返回，落到下方按新打开处理。
    if (handle && (session !== s || !handle.switchSession())) {
      void vscode.window.showWarningMessage(
        format(strings.panel.panelBusySwitchRejected, { target: targetAbsPath }),
      );
      return;
    }
  }
  session = {
    sessionId: '',
    wcRoot,
    targetAbsPath,
    targetRelPath,
    nodeKind,
    phase: 'loading',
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
  };
  handle ??= createPanel(
    PANEL_ID,
    { title: t.panelTitle, retainContextWhenHidden: false, gates: createPropertiesPanelGates() },
    { onIntent, onViewReady, onDispose: onPanelDispose },
    panelContext,
  );
  await loadProperties(handle.sessionId);
}

/** webview 重建握手：视图输入序号从零重启，宿主确认序号同步归零并重推。 */
function onViewReady(): void {
  formRevision = 0;
  pushRender();
}

function onPanelDispose(): void {
  // 面板关闭即丢弃草稿（不暂存）：重开从磁盘现状读取。
  handle = undefined;
  session = undefined;
}

/**
 * 读取目标属性并推送渲染。同资源存在其他操作的写限制记录时面板转只读
 * （restricted），只放行重读；读取失败呈现错误横幅与「重新读取」。
 */
async function loadProperties(sessionId: string): Promise<void> {
  const s = session;
  if (!s) {
    return;
  }
  // 会话 ID 与面板当前会话对齐：渲染状态携带它，宿主据此拒绝旧会话帧。
  s.sessionId = sessionId;
  s.phase = 'loading';
  s.entries = [];
  s.selectedName = null;
  s.editing = 'view';
  s.draftName = '';
  s.draftValue = '';
  s.nameError = null;
  s.valueError = null;
  s.error = null;
  s.notice = null;
  s.errorKind = undefined;
  s.restricted = getOperationRegistry().writeRestriction(s.wcRoot) !== undefined;
  // 会话读取重置输入草稿：递增输入序号让 webview 的未确认本地输入被覆盖。
  formRevision += 1;
  pushRender();

  const result = await readNodeProperties(readSvnPath(), s.targetRelPath, runOptions(s.wcRoot));
  if (!handle || handle.sessionId !== sessionId || session !== s) {
    return;
  }
  if (result.status === 'error') {
    s.phase = 'loadError';
    s.error = result.message;
    pushRender();
    showOutputOnError('property');
    return;
  }
  s.phase = 'ready';
  s.entries = sortEntries(result.target?.properties ?? []);
  s.selectedName = s.entries[0]?.name ?? null;
  syncDraftToSelection(s);
  pushRender();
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
      if (s.phase === 'saving' || s.phase === 'loading') {
        return;
      }
      await loadProperties(context.sessionId);
      if (session === s && s.phase === 'ready') {
        s.notice = t.reloadedNotice;
        pushRender();
      }
      return;
    case 'syncInput': {
      if (s.phase !== 'ready' || s.restricted) {
        return;
      }
      if (intent.inputRevision > formRevision) {
        formRevision = intent.inputRevision;
      }
      if (intent.fieldId === PROPERTY_NAME_FIELD_ID && s.editing === 'new') {
        s.draftName = intent.value;
        s.nameError = null;
        // 名称变成开关属性时值草稿换算为开关语义（旧文本不残留）。
        if (isToggleProperty(intent.value)) {
          s.draftValue = s.draftValue === 'true' ? 'true' : 'false';
        }
      } else if (intent.fieldId === PROPERTY_VALUE_FIELD_ID) {
        const entry = s.entries.find((candidate) => candidate.name === s.selectedName);
        const toggle = s.editing === 'new'
          ? isToggleProperty(s.draftName)
          : entry !== undefined && isToggleProperty(entry.name);
        s.draftValue = toggle ? (intent.value === 'true' ? 'true' : 'false') : intent.value;
        s.valueError = null;
      }
      // 派生展示（保存按钮、页脚摘要、CRLF 提示）随输入即时更新。
      pushRender();
      return;
    }
    case 'selectProperty': {
      // 读取、写入与动作在途期间选中项保持不变：在途动作的目标（选中行与
      // 编辑形态）不能在确认、复核或登记期间被切走。
      if (s.phase !== 'ready' || s.actionPending) {
        return;
      }
      if (!s.entries.some((entry) => entry.name === intent.id)) {
        return;
      }
      s.selectedName = intent.id;
      s.editing = 'view';
      s.nameError = null;
      s.valueError = null;
      // 宿主重置了表单内容：递增序号让渲染值覆盖 webview 的未确认输入。
      // 只读受限态照常放行：选中行变了草稿就必须跟着变（放行表把它列为
      // 只读查看意图），受限会话本身派生不出待写入动作。
      formRevision += 1;
      syncDraftToSelection(s);
      pushRender();
      return;
    }
    case 'newProperty': {
      if (s.phase !== 'ready' || s.restricted) {
        return;
      }
      s.editing = 'new';
      s.draftName = '';
      s.draftValue = '';
      s.nameError = null;
      s.valueError = null;
      formRevision += 1;
      pushRender();
      return;
    }
    case 'cancelEdit': {
      if (s.phase !== 'ready' || s.restricted) {
        return;
      }
      s.editing = 'view';
      s.nameError = null;
      s.valueError = null;
      syncDraftToSelection(s);
      formRevision += 1;
      pushRender();
      return;
    }
    case 'saveProperty':
      await saveProperty(context.sessionId);
      return;
    case 'deleteProperty':
      await deleteProperty(context.sessionId);
      return;
    case 'bannerAction':
      // 横幅按钮以 bannerAction 发送：受限与加载失败横幅的「重新读取」
      // 等同直接重读（动作名按 actionId 查同一张放行表）。
      if (intent.actionId === 'refresh') {
        await onIntent({ kind: 'refresh' }, context);
      }
      return;
    case 'dismissBanner':
      if (intent.bannerId === 'error') {
        s.error = null;
        s.errorKind = undefined;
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

/* ------------------------------ 写入 ------------------------------ */

/**
 * 保存当前草稿：新增先校验名称，未改动提示后返回；其余经在途包装受理
 * （开关关闭等同删除，先确认），写入前复核外部修改，登记操作后按回读结算，
 * 成功后重读刷新。
 */
async function saveProperty(sessionId: string): Promise<void> {
  const s = session;
  if (!s || !handle || s.phase !== 'ready' || s.restricted || s.actionPending) {
    return;
  }
  if (s.editing === 'new') {
    const issue = newNameError(s);
    if (issue) {
      s.nameError = issue;
      pushRenderFor(s, handle);
      return;
    }
  }
  const pending = pendingActionForSave(s);
  if (!pending) {
    s.notice = t.unchangedNotice;
    pushRenderFor(s, handle);
    return;
  }
  await runPropertyAction(async (current, panel) => {
    // 开关属性关闭等同删除：先确认，取消即不写入。
    if (pending.kind === 'del' && isToggleProperty(pending.name)) {
      const ok = await confirmModal(
        format(t.toggleOffConfirmTitle, { name: pending.name }),
        t.toggleOffConfirmButton,
      );
      if (!ok) {
        return;
      }
    }
    await writePending(sessionId, current, panel, pending);
  });
}

/** 删除当前选中的属性：受理后在宿主侧弹模态确认，确认后才登记写入。 */
async function deleteProperty(sessionId: string): Promise<void> {
  const s = session;
  if (!s || !handle || s.phase !== 'ready' || s.restricted || s.editing !== 'view' || s.actionPending) {
    return;
  }
  const entry = s.entries.find((candidate) => candidate.name === s.selectedName);
  if (!entry) {
    return;
  }
  await runPropertyAction(async (current, panel) => {
    const ok = await confirmModal(
      `${format(t.deleteConfirmTitle, { name: entry.name })}\n${format(t.deleteConfirmDetail, { target: targetLabelOf(current) })}`,
      t.deleteConfirmButton,
    );
    if (!ok) {
      return;
    }
    await writePending(sessionId, current, panel, { kind: 'del', name: entry.name });
  });
}

/**
 * 受理一个保存或删除动作。动作一经受理即置在途并计入忙碌，到流程结束才
 * 清除（含取消确认与登记被拒）：确认、写入前复核与登记都在异步窗口里，
 * 这期间再次发起会被忙碌守卫拒绝，不会出现两个流程争同一次登记、被拒的
 * 一方把正在写入的会话标成只读。
 */
async function runPropertyAction(
  run: (s: PropertySession, panel: PanelHandle) => Promise<void>,
): Promise<void> {
  const s = session;
  if (!s || !handle || s.phase !== 'ready' || s.restricted || s.actionPending) {
    return;
  }
  const panel = handle;
  s.actionPending = true;
  pushRenderFor(s, panel);
  try {
    await run(s, panel);
  } finally {
    // 面板关闭或切换会话后旧会话不再推帧。
    if (session === s) {
      s.actionPending = false;
      pushRenderFor(s, panel);
    }
  }
}

/** 保存入口的待写入动作（restricted/busy 已由调用方拦截）。 */
function pendingActionForSave(s: PropertySession): PropertyPendingAction | null {
  // 复用模型派生：此时会话为 ready 且未受限，派生只依赖草稿。
  return pendingActionOf(s);
}

/**
 * 登记并执行一次属性写入：
 * 1. 写入前重读复核：修改/删除要求该属性仍是会话快照中的字节；新增要求
 *    同名属性仍不存在——外部修改不覆盖；
 * 2. beginRecordedWrite 登记（同资源在途时它已提示，本面板转只读）；
 * 3. executeReviewedWrite 派发并按回读结算：命令退出码 0 为成功；失败后
 *    重读比较该属性（存在性与字节摘要）与写入前相同为未生效（记录移除）；
 * 4. 写入结束后重读属性并刷新面板，错误按码落字段（E135001 落值字段、
 *    E195011 落名称字段），其余进横幅。
 */
async function writePending(
  sessionId: string,
  s: PropertySession,
  panel: PanelHandle,
  pending: PropertyPendingAction,
): Promise<void> {
  const svnPath = readSvnPath();
  // 写入前复核（外部修改防护）。
  const fresh = await readNodeProperties(svnPath, s.targetRelPath, runOptions(s.wcRoot));
  if (!handle || handle.sessionId !== sessionId || session !== s) {
    return;
  }
  if (fresh.status === 'error') {
    s.error = fresh.message;
    s.errorKind = 'write';
    pushRenderFor(s, panel);
    showOutputOnError('property');
    return;
  }
  const freshEntries = sortEntries(fresh.target?.properties ?? []);
  const freshEntry = freshEntries.find((candidate) => candidate.name === pending.name);
  const original = s.entries.find((candidate) => candidate.name === pending.name);
  if (s.editing === 'new') {
    if (freshEntry) {
      s.nameError = t.nameDuplicateError;
      pushRenderFor(s, panel);
      return;
    }
  } else if (!original || !freshEntry || !freshEntry.value.equals(original.value)) {
    s.error = t.externalModifiedDetail;
    s.errorKind = 'external';
    s.notice = null;
    pushRenderFor(s, panel);
    showOutputOnError('property');
    return;
  }
  const beforeEntry = freshEntry;

  const write: PropertyWrite = pending.kind === 'set'
    ? { action: 'set', name: pending.name, value: pending.value }
    : { action: 'del', name: pending.name };
  const operationId = await beginRecordedWrite({
    wcRoot: s.wcRoot,
    targetRelPath: s.targetRelPath,
    nodeKind: s.nodeKind,
    kind: 'property',
    propertyIntent: {
      targetRelPath: s.targetRelPath,
      name: pending.name,
      action: pending.kind,
      ...(pending.kind === 'set'
        ? { valueBytes: pending.value.length, valueDigest: propertyDigest(pending.value) }
        : {}),
    },
  });
  if (!operationId) {
    // 同资源被在途/受限操作拒绝：beginRecordedWrite 已提示，面板转只读
    // 并放行「重新读取」（writeLocked 行的放行规则）。
    s.restricted = true;
    pushRenderFor(s, panel);
    return;
  }

  s.phase = 'saving';
  s.error = null;
  s.errorKind = undefined;
  s.notice = null;
  s.nameError = null;
  s.valueError = null;
  pushRenderFor(s, panel);

  try {
    await executeReviewedWrite(operationId, {
      run: () => writeNodeProperty(svnPath, write, s.targetRelPath, {
        ...runOptions(s.wcRoot),
        leaseOperationId: operationId,
      }),
      succeeded: (result) => result.exitCode === 0,
      review: async () => {
        const after = await readNodeProperties(svnPath, s.targetRelPath, runOptions(s.wcRoot));
        // 回读自身失败时无法判断是否生效，按结果未知处理，保持写入限制。
        if (after.status !== 'ok') {
          return 'changed';
        }
        const afterEntry = after.target?.properties.find((candidate) => candidate.name === pending.name);
        // 比较该属性的存在性与字节摘要：与写入前相同即未生效。
        const stateOf = (entry: PropertyEntry | undefined): string =>
          entry ? `${entry.value.length}:${propertyDigest(entry.value)}` : 'absent';
        return stateOf(afterEntry) === stateOf(beforeEntry) ? 'unchanged' : 'changed';
      },
      failure: (result) => new SvnError({
        message: result.stderr.trim() || `svn ${write.action === 'set' ? 'propset' : 'propdel'} 退出码 ${result.exitCode}`,
        command: buildPropertyWriteArgs(write, s.targetRelPath),
        exitCode: result.exitCode,
        stderr: result.stderr,
        code: extractSvnErrorCodes(result.stderr)[0],
      }),
    });
  } catch (err) {
    s.phase = 'ready';
    s.restricted = getOperationRegistry().writeRestriction(s.wcRoot) !== undefined;
    applyWriteError(s, err);
    pushRenderFor(s, panel);
    showOutputOnError('property');
    return;
  }
  await reloadAfterWrite(sessionId, s, panel, pending);
}

/** 把写入失败的错误呈现到横幅与字段：按首个错误码归类落位。 */
function applyWriteError(s: PropertySession, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  const code = err instanceof SvnError
    ? err.code ?? extractSvnErrorCodes(message)[0]
    : extractSvnErrorCodes(message)[0];
  s.error = message;
  s.errorKind = 'write';
  // svn:eol-style 等值校验错误落在值字段；属性名非法（E195011）落在名称字段。
  if (code === 'E135001') {
    s.valueError = message;
  } else if (code === 'E195011') {
    s.nameError = message;
  }
}

/** 写入结束后重读属性并刷新面板；新增成功选中新属性，删除成功撤离选中。 */
async function reloadAfterWrite(
  sessionId: string,
  s: PropertySession,
  panel: PanelHandle,
  pending: PropertyPendingAction,
): Promise<void> {
  const result = await readNodeProperties(readSvnPath(), s.targetRelPath, runOptions(s.wcRoot));
  const stillCurrent = handle?.sessionId === sessionId && session === s;
  if (result.status === 'error') {
    s.phase = 'loadError';
    s.error = result.message;
    s.errorKind = undefined;
    if (stillCurrent) {
      pushRenderFor(s, panel);
    }
    showOutputOnError('property');
    return;
  }
  s.phase = 'ready';
  s.entries = sortEntries(result.target?.properties ?? []);
  s.restricted = getOperationRegistry().writeRestriction(s.wcRoot) !== undefined;
  const exists = s.entries.some((entry) => entry.name === pending.name);
  if (s.editing === 'new') {
    // 新增成功：回到查看态并选中新属性。
    s.editing = 'view';
    s.selectedName = exists ? pending.name : s.entries[0]?.name ?? null;
  } else if (!exists && s.selectedName === pending.name) {
    s.selectedName = s.entries[0]?.name ?? null;
  }
  syncDraftToSelection(s);
  s.notice = pending.kind === 'del'
    ? format(t.deletedNotice, { name: pending.name })
    : format(t.savedNotice, { name: pending.name });
  if (stillCurrent) {
    // 宿主重置了表单内容：递增序号让渲染值覆盖 webview 的未确认输入。
    formRevision += 1;
    pushRenderFor(s, panel);
  }
}
