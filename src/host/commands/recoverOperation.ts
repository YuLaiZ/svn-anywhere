import * as vscode from 'vscode';
import { readdir, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { SvnError } from '../../core/errors';
import { parseLogXml } from '../../core/history';
import { mergeRequestFromArgs } from '../../core/merging';
import { readNodeIdentity } from '../../core/nodeIdentity';
import { getOperationRegistry, kindOf, lockKeyOf, type OperationRecord } from '../../core/operations';
import { propertyDigest, propertyText, readNodeProperties } from '../../core/properties';
import { parseRemoteInfoXml, type RemoteNodeInfo } from '../../core/remoteBrowse';
import { runStatus } from '../../core/status';
import { authScopeOfUrl, runOrThrow, urlWithPeg, type RunOptions } from '../../core/svnCli';
import { escapePeg, findWorkingCopy } from '../../core/workspace';
import { workspaceContains } from '../../core/workspaceLock';
import { authRunOptions } from '../auth';
import { readSvnPath, readTimeoutMs } from '../config';
import { decodingRunOptions, logCommand, logLine, showOutput } from '../output';
import { openDepthPanel } from '../panel/panels/depth';
import { openLocksPanel } from '../panel/panels/locks';
import { openPropertiesPanel } from '../panel/panels/properties';
import { openMergePanel } from '../panel/panels/merge';
import { openBrowseTarget } from './browse';
import { openConflictTarget, type ConflictOpenTarget } from './conflicts';

/**
 * 恢复记录的三个类别，决定右键入口是否列出、回扫读取什么、结束后去哪里：
 * - working-copy：在工作副本内写入，键是副本内的路径；
 * - repository：直接写版本库，键是仓库键，记录的 wcRoot 字段同样写入仓库键；
 * - export： 导出到工作副本之外，键是目的路径。
 */
type RecoveryClass = 'working-copy' | 'repository' | 'export';

function classOf(record: OperationRecord): RecoveryClass {
  switch (kindOf(record)) {
    case 'repo-write': return 'repository';
    case 'export': return 'export';
    default: return 'working-copy';
  }
}

const KEEP_CURRENT = '保留现状并结束恢复';

/**
 * `svn info` 报告节点在所请求的修订不存在时的输出：URL 对应节点不存在是
 * 警告码 W170000，修订里没有该路径是 E160013。错误码提取只认 E 开头的
 * 码，警告码在这里直接匹配文本。
 */
const NODE_NOT_FOUND = /\bW170000\b|\bE160013\b/;

/** 导出回扫列出的最大条数；超出时确认存在溢出后提前终止。 */
const EXPORT_LISTING_LIMIT = 200;

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

/**
 * 右键入口的列出规则。右键路径在某副本内时只列该副本内的工作副本记录；
 * 仓库类记录不在任何副本里，只在命令面板入口或右键路径不在副本内时列出；
 * 导出记录在右键路径位于目的路径内时列出。
 */
function listedUnder(record: OperationRecord, clicked: string | undefined, selectedRoot: string | undefined): boolean {
  if (selectedRoot === undefined) return true;
  switch (classOf(record)) {
    case 'working-copy': return lockKeyOf(record) === selectedRoot;
    case 'repository': return false;
    case 'export': return record.exportIntent !== undefined && workspaceContains(record.exportIntent.destinationPath, clicked!);
  }
}

export async function commandRecoverOperation(uri?: vscode.Uri): Promise<void> {
  const registry = getOperationRegistry();
  const clicked = uri?.scheme === 'file' ? uri.fsPath : undefined;
  const selectedRoot = clicked !== undefined ? findWorkingCopy(clicked) : undefined;
  const all = await registry.loadAllRecords();
  const relevant = all.filter((record) => record.phase !== 'done' && record.phase !== 'failed-unconfirmed' &&
    listedUnder(record, clicked, selectedRoot));
  if (!relevant.length) {
    void vscode.window.showInformationMessage('没有待恢复的 SVN 操作。');
    return;
  }
  const choice = await vscode.window.showQuickPick(relevant.map((record) => ({
    label: record.writeAction ?? kindOf(record),
    description: describe(record),
    detail: record.targetRelPath + ' · ' + (record.phase === 'residue-pending' ? '有剩余步骤' : '待检查'),
    record,
  })), { placeHolder: '选择要查看或恢复的操作' });
  if (!choice) return;
  await continueRecovery(choice.record);
}

/**
 * 从「已选定记录」开始的恢复回扫：按记录自己的键刷新、转发归属面板、
 * 租约内按类别读回现状。右键恢复入口与错误弹窗的专用恢复引导共用，
 * 引导方拿到的是产生错误的操作记录本身。request.cleanupRequested 表示
 * 用户已在错误弹窗上明确请求清理（svn 已断言副本有锁），回扫不再只依赖
 * status 的锁状态启发式；右键入口不传该标志，回扫口径与既有行为一致。
 */
export async function continueRecovery(
  record: OperationRecord,
  request?: { cleanupRequested?: boolean },
): Promise<void> {
  const registry = getOperationRegistry();
  // 按所选记录自己的键刷新：仓库类是仓库键，导出类是目的路径，都与右键命中的副本无关。
  const key = lockKeyOf(record);
  await registry.refreshWorkspace(key);
  const latest = registry.pendingForWcRoot(key).find((item) => item.operationId === record.operationId);
  if (!latest) {
    void vscode.window.showInformationMessage('该操作已结束，请刷新状态。');
    return;
  }
  if (kindOf(latest) === 'depth-edit' && latest.depthIntent) {
    await openDepthPanel({ wcRoot: key, targetPath: latest.depthIntent.scopePath });
    return;
  }
  const command = ownerCommand(latest);
  if (command) {
    const target = latest.historyUpdateIntent?.targetRelPath ?? latest.targetRelPath;
    const uri2 = vscode.Uri.file(resolve(latest.targetPath ?? key, target));
    await vscode.commands.executeCommand(command, uri2);
    return;
  }
  if (latest.phase !== 'unknown') {
    void vscode.window.showWarningMessage('该操作仍在执行，结束后可重新检查。');
    return;
  }
  const settled = await registry.withRecoveryLease(latest.operationId, (current) => reviewRecord(current, request));
  if (settled === undefined) void vscode.window.showWarningMessage('暂时无法取得回扫权限，请稍后重试。');
}

/** QuickPick 右侧说明：仓库类显示仓库根 URL，导出类显示目的路径，其余与既有类别相同。 */
function describe(record: OperationRecord): string {
  switch (classOf(record)) {
    case 'repository': return record.repoWriteIntent?.repositoryRootUrl ?? record.wcRoot;
    case 'export': return record.exportIntent?.destinationPath ?? record.wcRoot;
    default: return record.wcRoot;
  }
}

/** 按类别回扫：各回扫只在持有对应租约时进行，不自动重发原命令。
 * cleanupRequested 只对工作副本类有意义，仓库类与导出类不涉及副本锁。 */
function reviewRecord(record: OperationRecord, request?: { cleanupRequested?: boolean }): Promise<boolean> {
  switch (classOf(record)) {
    case 'repository': return reviewRepositoryWrite(record);
    case 'export': return reviewExport(record);
    default: return reviewCurrentState(record, request);
  }
}

function ownerCommand(record: OperationRecord): string | undefined {
  switch (kindOf(record)) {
    case 'commit': return 'svnAnywhere.commit';
    case 'ignore': return 'svnAnywhere.editIgnore';
    case 'checkout': return 'svnAnywhere.checkout';
    case 'import': return 'svnAnywhere.importLocal';
    case 'vacuum': return 'svnAnywhere.diskUsage';
    case 'history-update': return 'svnAnywhere.showHistory';
    case 'resolve': return 'svnAnywhere.scanConflicts';
    default: return undefined;
  }
}

/**
 * 仓库类记录的回扫：读取目标节点在最新修订的状态，以及基线之后触及目标的
 * 修订。日志按目标节点（目标已不存在时按其父节点）限定路径，不读仓库根
 * 的日志，无权读取根日志不被当成提交不存在。
 */
async function reviewRepositoryWrite(record: OperationRecord): Promise<boolean> {
  const intent = record.repoWriteIntent;
  if (!intent) throw new Error('仓库写入记录缺少固定意图，写入限制仍保留');
  const rootUrl = intent.repositoryRootUrl.replace(/\/+$/, '') || intent.repositoryRootUrl;
  const targetPath = repositoryPathOf(intent.targetUrl, rootUrl);
  const parentUrl = parentUrlOf(intent.targetUrl, rootUrl);
  const svn = readSvnPath();
  const scope = authScopeOfUrl(intent.targetUrl);
  const options: RunOptions = {
    timeoutMs: readTimeoutMs(),
    ...decodingRunOptions('browse'),
    ...authRunOptions(scope, undefined, 'browse'),
    onCredentialRetry: (args) => logCommand(svn, args, undefined, 'browse'),
  };
  logLine('操作回扫 · 版本库 · ' + intent.repositoryRootUrl);
  const target = await readNode(svn, intent.targetUrl, options);
  let head: number;
  if (target) {
    head = target.node.snapshotRevision;
    logLine(`目标当前存在 · ${targetPath} · 最后修改 r${target.node.lastChangedRevision}`);
  } else {
    logLine(`目标当前不存在 · ${targetPath}`);
    // 最新修订取自父节点：目标已不存在时自身读不到 entry 的 revision。
    const parent = await readNode(svn, parentUrl, options);
    if (!parent) throw new Error('目标的父节点也无法读取，写入限制仍保留');
    head = parent.node.snapshotRevision;
  }
  if (head <= intent.baseRevision) {
    logLine(`基线 r${intent.baseRevision} 之后版本库没有新修订`);
  } else {
    // 目标已不存在时只能从父节点的日志里看到它的删除记录。
    const logUrl = target ? intent.targetUrl : parentUrl;
    const logArgs = ['log', '--xml', '-v', '--non-interactive', '-r', `${intent.baseRevision + 1}:${head}`, '--', urlWithPeg(logUrl)];
    const entries = parseLogXml((await runOrThrow(svn, logArgs, options)).stdout);
    const changes = entries.flatMap((entry) => entry.paths
      .filter((change) => change.path === targetPath || change.path.startsWith(targetPath + '/'))
      .map((change) => ({ revision: entry.revision, author: entry.author, change })));
    if (!changes.length) {
      logLine(`基线 r${intent.baseRevision} 之后没有触及目标的修订`);
    }
    for (const { revision, author, change } of changes) {
      const copied = change.copyfromPath === undefined ? '' : `（复制自 ${change.copyfromPath}@r${change.copyfromRevision}）`;
      logLine(`r${revision} · ${change.action} ${change.path}${copied}${author ? ' · ' + author : ''}`);
    }
  }
  showOutput(true);
  const proceed = await vscode.window.showWarningMessage(
    '版本库当前状态已读取，原操作结果仍无法判定。确认后保留现状并结束恢复。',
    { modal: true }, KEEP_CURRENT);
  if (proceed !== KEEP_CURRENT) return false;
  await getOperationRegistry().finalizeOperation(record.operationId, 'done');
  // 打开仓库浏览器定位：目标存在时定位到目标，否则定位到父节点。
  const locate = target ? intent.targetUrl : parentUrl;
  if (authScopeOfUrl(locate) !== undefined) await openBrowseTarget({ source: 'remote', url: locate });
  return true;
}

/** 目标 URL 对应的仓库绝对路径（以 `/` 开头，与 `svn log` 的 path 同一形态）。rootUrl 不带尾部斜杠。 */
function repositoryPathOf(url: string, rootUrl: string): string {
  if (url === rootUrl) return '/';
  if (!url.startsWith(rootUrl + '/')) {
    throw new Error('目标 URL 不在记录的仓库根之下，写入限制仍保留');
  }
  // 记录里的目标 URL 逐段做了百分号编码，而 `svn log` 回显的 path 是原始
  // UTF-8 文本，按段解码后再比对；整体解码会把段内的 `/` 也解开，所以先按
  // `/` 切分。段内出现非法转义时保持原样，不当作错误。
  return url.slice(rootUrl.length).split('/').map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  }).join('/');
}

/** 上一级节点的 URL。目标就是仓库根时没有上一级，返回仓库根本身。 */
function parentUrlOf(url: string, rootUrl: string): string {
  return url === rootUrl ? rootUrl : url.slice(0, url.lastIndexOf('/'));
}

/** 读取节点在最新修订的信息；节点不存在时返回 undefined，其余失败原样抛出。 */
async function readNode(svn: string, url: string, options: RunOptions): Promise<RemoteNodeInfo | undefined> {
  try {
    const result = await runOrThrow(svn, ['info', '--xml', '--non-interactive', '--', urlWithPeg(url)], options);
    const node = parseRemoteInfoXml(result.stdout);
    if (!node) throw new Error('节点信息无法解析，写入限制仍保留');
    return node;
  } catch (error) {
    if (error instanceof SvnError && NODE_NOT_FOUND.test(`${error.stderr}\n${error.message}`)) return undefined;
    throw error;
  }
}

/**
 * 导出类记录的回扫：目的目录的实际内容就是全部现状。中断时已写入的内容
 * 保留，导出可以重新发起，所以只提供保留现状并结束恢复。
 */
async function reviewExport(record: OperationRecord): Promise<boolean> {
  const destination = record.exportIntent?.destinationPath ?? record.wcRoot;
  logLine(`操作回扫 · 导出 · ${record.exportIntent?.sourcePath ?? '未知来源'} → ${destination}`);
  const listing = await listDirectory(destination, EXPORT_LISTING_LIMIT);
  if (listing === undefined) {
    logLine('目的目录不存在，没有留下内容。');
  } else {
    for (const entry of listing.entries) logLine(entry);
    if (listing.truncated) logLine(`… 超过 ${EXPORT_LISTING_LIMIT} 项，仅列出前 ${listing.entries.length} 项`);
    else if (listing.total === 0) logLine('目的目录为空。');
    else logLine(`共 ${listing.total} 项`);
  }
  showOutput(true);
  const proceed = await vscode.window.showWarningMessage(
    '导出中断时已写入目的目录的内容会保留。确认后保留现状并结束恢复，导出可以重新发起。',
    { modal: true }, KEEP_CURRENT);
  if (proceed !== KEEP_CURRENT) return false;
  await getOperationRegistry().finalizeOperation(record.operationId, 'done');
  return true;
}

export interface DirectoryListing {
  entries: string[];
  truncated: boolean;
  /** 实际总数；截断后总数未知，不给估算值。 */
  total?: number;
}

interface DirectoryFrame {
  absDir: string;
  prefix: string;
  names?: Array<{ name: string; isDirectory(): boolean }>;
  index: number;
}

/**
 * 列出目录的全部内容（相对路径，目录以 `/` 结尾，不跟随符号链接）。
 * 达到 limit 后最多只探测下一项确认溢出，随后立即终止遍历；目录不存在
 * 或是文件时返回 undefined，其余错误原样抛出。
 */
export async function listDirectory(root: string, limit: number): Promise<DirectoryListing | undefined> {
  let rootStat;
  try {
    rootStat = await stat(root);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
  if (!rootStat.isDirectory()) return undefined;

  const entries: string[] = [];
  let truncated = false;
  // 惰性展开的 DFS 栈：先按序检查当前层，目录作为下一候选展开，保证
  // “最多探测 1 项”时访问的也是既有 DFS 顺序中的真实下一项。
  const stack: DirectoryFrame[] = [{ absDir: root, prefix: '', index: 0 }];
  while (stack.length > 0) {
    const frame = stack.at(-1)!;
    if (frame.names === undefined) {
      frame.names = (await readdir(frame.absDir, { withFileTypes: true }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      frame.index = 0;
      continue;
    }
    if (frame.index >= frame.names.length) {
      stack.pop();
      continue;
    }
    const entry = frame.names[frame.index];
    frame.index += 1;
    if (entries.length >= limit) {
      truncated = true;
      break;
    }
    const path = frame.prefix + entry.name;
    entries.push(entry.isDirectory() ? path + '/' : path);
    if (entry.isDirectory()) {
      stack.push({ absDir: join(frame.absDir, entry.name), prefix: path + '/', index: 0 });
    }
  }
  return truncated ? { entries, truncated } : { entries, truncated, total: entries.length };
}

/**
 * 属性写入记录的回扫：比较该属性当前是否存在、是否与记录的目标值一致，
 * 不一致时列出当前值供核实。只读取现状，不重发命令。
 */
async function logPropertyComparison(record: OperationRecord, svn: string, options: RunOptions): Promise<void> {
  const intent = record.propertyIntent;
  if (!intent) return;
  const result = await readNodeProperties(svn, intent.targetRelPath, options);
  if (result.status === 'error') {
    logLine(`属性 ${intent.name} 的当前值无法读取：${result.message}`);
    return;
  }
  const current = result.target?.properties.find((item) => item.name === intent.name);
  if (!current) {
    logLine(`属性 ${intent.name} 当前不存在`);
    return;
  }
  if (intent.action === 'set' && current.value.length === intent.valueBytes && propertyDigest(current.value) === intent.valueDigest) {
    logLine(`属性 ${intent.name} 的当前值与记录的目标值一致（${intent.valueBytes} 字节）`);
    return;
  }
  const shown = propertyText(current) ?? `${current.value.length} 字节的二进制值`;
  logLine(`属性 ${intent.name} 的当前值与记录不一致（记录为${intent.action === 'del' ? '删除' : '设置另一个值'}）：${shown}`);
}

async function reviewCurrentState(record: OperationRecord, request?: { cleanupRequested?: boolean }): Promise<boolean> {
  const root = record.wcRoot;
  if (findWorkingCopy(root) !== root) throw new Error('原工作副本身份无法确认，写入限制仍保留');
  const targets = (record.explicitPaths?.length ? record.explicitPaths : [record.targetRelPath])
    .map((path) => resolve(root, path));
  if (targets.some((target) => !within(root, target))) throw new Error('原操作目标超出工作副本');
  const svn = readSvnPath();
  const options = { cwd: root, timeoutMs: readTimeoutMs(), ...decodingRunOptions('other'), ignoreExternals: true };
  // 从副本根读取完整状态，包含已删除的目标，避免用一次无输出推断未生效。
  let identity = await readNodeIdentity(svn, root, options);
  if (record.repositoryUuid && identity.repositoryUuid !== record.repositoryUuid) throw new Error('原仓库身份已变化');
  let status = await runStatus(svn, root, options);
  if (request?.cleanupRequested || status.entries.some((entry) => entry.wcLocked || entry.wcStatus === 'incomplete')) {
    const repair = await vscode.window.showWarningMessage(
      '工作副本有残留锁或未完成状态。确认外部 SVN 进程已退出后，可以在当前恢复操作中执行普通清理。',
      { modal: true }, '清理后重新回扫');
    if (repair !== '清理后重新回扫') return false;
    await runOrThrow(svn, ['cleanup', '--', escapePeg(root)], options);
    status = await runStatus(svn, root, options);
    // 普通清理只能解除锁。旧记录未保存目标版本，补完必须单独确认 HEAD。
    const incomplete = status.entries.filter((entry) => entry.wcStatus === 'incomplete');
    if (kindOf(record) === 'update' && incomplete.length && !status.entries.some((entry) => entry.wcLocked)
        && incomplete.every((entry) => targets.some((target) => within(target, resolve(root, entry.path))))) {
      const resume = '更新至 HEAD 并回扫';
      const choice = await vscode.window.showWarningMessage(
        '清理后仍有 ' + incomplete.length + ' 个不完整节点。是否将原更新范围更新至最新版本？',
        { modal: true, detail: '可能合入新变更或产生冲突，不更新外部副本。取消将保留写入限制。' }, resume);
      if (choice !== resume) return false;
      const args = ['update', '--non-interactive', '--ignore-externals', '-r', 'HEAD', '--', ...targets.map(escapePeg)];
      const result = await runOrThrow(svn, args, {
        cwd: root, timeoutMs: readTimeoutMs(), ...decodingRunOptions('update'),
        ...authRunOptions(authScopeOfUrl(identity.url), undefined, 'update'),
        onExit: logCommand(svn, args, root, 'update'),
      });
      logLine(result.stdout.trimEnd(), 'update');
      identity = await readNodeIdentity(svn, root, options);
      status = await runStatus(svn, root, options);
    }
    if (status.entries.some((entry) => entry.wcLocked || entry.wcStatus === 'incomplete')) {
      throw new Error('清理后仍有未完成状态，写入限制仍保留');
    }
  }
  const touched = status.entries.filter((entry) => targets.some((target) => within(target, resolve(root, entry.path))));
  logLine('操作回扫 · ' + root + ' · r' + identity.revision);
  for (const entry of touched) logLine(entry.wcStatus + ' · ' + entry.path);
  await logPropertyComparison(record, svn, options);
  showOutput(true);
  const proceed = await vscode.window.showWarningMessage(
    '工作副本当前状态已读取，原操作结果仍无法判定。确认后保留现状并结束恢复，已生效的变更会保留。',
    { modal: true }, KEEP_CURRENT);
  if (proceed !== KEEP_CURRENT) return false;
  await getOperationRegistry().finalizeOperation(record.operationId, 'done');
  if (touched.some((entry) => entry.treeConflicted || entry.wcStatus === 'conflicted' || entry.props === 'conflicted')) {
    void openConflictTarget(conflictTargetOfRecord(root, record));
    return true;
  }
  // 没有冲突时回到原面板：属性写入记录重新打开属性编辑面板，文件锁记录
  // 重新打开文件锁面板，合并记录重新打开合并预览面板（目标已不存在时由
  // 面板入口提示）。
  if (record.propertyIntent) {
    void openPropertiesPanel({ wcRoot: root, targetPath: resolve(root, record.propertyIntent.targetRelPath) });
  }
  if (record.lockIntent) {
    void openLocksPanel({ wcRoot: root, targetPath: resolve(root, record.lockIntent.targetRelPath) });
  }
  if (record.mergeIntent) {
    void openMergePanel({ wcRoot: root, targetPath: resolve(root, record.mergeIntent.targetRelPath) });
  }
  return true;
}

/**
 * 回扫发现冲突时按记录类别选择冲突面板来源与展示上下文：切换记录带
 * switch 上下文（原 URL、目标 URL、固定 revision），合并记录带 merge
 * 上下文（来源 URL、按保存的参数还原的合并方式；回扫没有段输出，各段
 * 范围固定为空，参数还原不出时不带上下文），其余按更新来源打开。冲突
 * 集合一律由冲突面板自行扫描。
 */
function conflictTargetOfRecord(root: string, record: OperationRecord): ConflictOpenTarget {
  const switchIntent = record.switchIntent;
  if (switchIntent !== undefined) {
    return {
      source: 'switch',
      wcRoot: root,
      scopeRelPath: '.',
      context: {
        sourceUrl: switchIntent.sourceUrl,
        targetUrl: switchIntent.targetUrl,
        revision: switchIntent.pinnedRevision,
      },
    };
  }
  const mergeIntent = record.mergeIntent;
  if (mergeIntent !== undefined) {
    const request = mergeRequestFromArgs(mergeIntent.rangeArgs);
    return {
      source: 'merge',
      wcRoot: root,
      scopeRelPath: '.',
      // 回扫刚发现的冲突要按现状扫描，不能被该作用域上次的扫描快照掩盖。
      forceScan: true,
      ...(request !== undefined
        ? { context: { sourceUrl: mergeIntent.sourceUrl, request, sections: [] } }
        : {}),
    };
  }
  return { source: 'update', wcRoot: root, scopeRelPath: '.' };
}
