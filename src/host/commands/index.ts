/**
 * 命令注册总表。命令 ID 与 package.json 贡献点一一对应，
 * 菜单分组由 package.json 定义。
 */
import type * as vscode from 'vscode';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { commandAdd } from './add';
import { commandCheckout } from './checkout';
import { commandCleanup } from './cleanup';
import { commandCommit } from './commit';
import { commandDelete } from './delete';
import { commandDiskUsage } from './diskUsage';
import { commandExportDirectory } from './exportDir';
import { commandTestCredentials } from './credentials';
import { commandClearSessionCredentials } from './clearSessionCredentials';
import { commandRecoverOperation, continueRecovery } from './recoverOperation';
import { commandDepth, setDepthPanelContext } from '../panel/panels/depth';
import { commandMergePreview, setMergePanelContext } from '../panel/panels/merge';
import { commandEditProperties, setPropertyPanelContext } from '../panel/panels/properties';
import { commandShowLocks, setLockPanelContext } from '../panel/panels/locks';
import { commandEditIgnore } from './ignore';
import { commandImportLocal } from './importDir';
import { commandMove } from './move';
import { setCleanupRecoveryContinuation, type CommandHandler, registerCommand } from './registry';
import { commandRelocate } from './relocate';
import { commandSwitchWorkingCopy } from './switch';
import { commandCopyRemoteUrl, commandShowRemoteInfo } from './remoteInfo';
import { commandRefreshStatus } from './refreshStatus';
import { commandReveal } from './reveal';
import { commandRevert } from './revert';
import { commandShowOutput } from './showOutput';
import { commandShowStatus } from './showStatus';
import { commandUpdate, commandUpdateToRevision } from './update';
import { setCommitPanelContext } from '../panel/panels/commit';
import { setIgnorePanelContext } from '../panel/panels/ignore';
import { setCheckoutPanelContext } from '../panel/panels/checkout';
import { setDiskPanelContext } from '../panel/panels/disk';
import { setDraftStorage } from '../panel/drafts';
import { setDiskMarkerStorage } from '../panel/diskTask';
import { setImportSnapshotDir } from '../panel/importTask';
import { initializeOperationStore, setOperationTriageLogSink } from '../../core/operations';
import { cleanupOrphanSnapshots } from '../orphanSnapshots';
import { logLine } from '../output';
import type { OutputKind } from '../output';

/** 命令的输出频道分类：状态 / 更新 / 提交（含 P1/P2 面板入口）/ 其它。 */
const COMMANDS: ReadonlyArray<{ id: string; handler: CommandHandler; kind: OutputKind }> = [
  { id: 'svnAnywhere.showStatus', handler: commandShowStatus, kind: 'status' },
  { id: 'svnAnywhere.showRemoteInfo', handler: commandShowRemoteInfo, kind: 'other' },
  { id: 'svnAnywhere.copyRemoteUrl', handler: commandCopyRemoteUrl, kind: 'other' },
  { id: 'svnAnywhere.editProperties', handler: commandEditProperties, kind: 'property' },
  { id: 'svnAnywhere.showLocks', handler: commandShowLocks, kind: 'lock' },
  { id: 'svnAnywhere.commit', handler: commandCommit, kind: 'commit' },
  { id: 'svnAnywhere.update', handler: commandUpdate, kind: 'update' },
  { id: 'svnAnywhere.updateToRevision', handler: commandUpdateToRevision, kind: 'update' },
  { id: 'svnAnywhere.editDepth', handler: commandDepth, kind: 'other' },
  { id: 'svnAnywhere.recoverOperation', handler: commandRecoverOperation, kind: 'other' },
  { id: 'svnAnywhere.refreshStatus', handler: commandRefreshStatus, kind: 'status' },
  { id: 'svnAnywhere.cleanup', handler: commandCleanup, kind: 'other' },
  { id: 'svnAnywhere.relocate', handler: commandRelocate, kind: 'other' },
  { id: 'svnAnywhere.editIgnore', handler: commandEditIgnore, kind: 'commit' },
  { id: 'svnAnywhere.switchWorkingCopy', handler: commandSwitchWorkingCopy, kind: 'merge' },
  { id: 'svnAnywhere.mergePreview', handler: commandMergePreview, kind: 'merge' },
  { id: 'svnAnywhere.showOutput', handler: commandShowOutput, kind: 'other' },
  { id: 'svnAnywhere.add', handler: commandAdd, kind: 'other' },
  { id: 'svnAnywhere.delete', handler: commandDelete, kind: 'other' },
  { id: 'svnAnywhere.revert', handler: commandRevert, kind: 'other' },
  { id: 'svnAnywhere.move', handler: commandMove, kind: 'other' },
  { id: 'svnAnywhere.revealInFinder', handler: commandReveal, kind: 'other' },
  { id: 'svnAnywhere.checkout', handler: commandCheckout, kind: 'checkout' },
  { id: 'svnAnywhere.importLocal', handler: commandImportLocal, kind: 'import' },
  { id: 'svnAnywhere.exportDirectory', handler: commandExportDirectory, kind: 'checkout' },
  { id: 'svnAnywhere.diskUsage', handler: commandDiskUsage, kind: 'disk' },
  { id: 'svnAnywhere.testCredentials', handler: commandTestCredentials, kind: 'other' },
  { id: 'svnAnywhere.clearSessionCredentials', handler: commandClearSessionCredentials, kind: 'other' },
];

/**
 * 同一宿主实例内二次 activate（调试、自动化场景）时，先释放上一次注册的
 * 命令句柄再重新注册——VSCode 对已注册 ID 的 registerCommand 会抛
 * already exists，重复注册会让 activate 失败。
 */
let registeredDisposables: vscode.Disposable[] = [];

/**
 * 注册全部命令。async 化（M3 §2.2 首载时序）：先 await 操作记录首载
 * （loadPending 的陈旧化折算/终态残留清理/M1 记录移除都写盘，未完成前
 * 命令拿到的限制集合是陈旧的），随后 await 孤儿快照清理（异常降级为日志
 * 一行、不阻塞注册），两者完成后才进入命令注册循环——清理完成之前无任何
 * 命令可发起，「begin 前落盘的新快照被误判删除」的竞态由该时序消除。
 */
export async function registerAllCommands(context: vscode.ExtensionContext): Promise<void> {
  for (const disposable of registeredDisposables) {
    disposable.dispose();
  }
  registeredDisposables = [];
  // 面板创建需要 extensionUri / subscriptions / globalState；activate 注入一次。
  setCommitPanelContext(context);
  setIgnorePanelContext(context);
  // P3 检出/导入面板（URL 历史 globalState 与面板创建上下文；命令入口在 M3 阶段 1 任务 9 接入）。
  setCheckoutPanelContext(context);
  // P4 磁盘治理面板（面板创建上下文；命令入口在阶段 3 任务 6 接入）。
  setDiskPanelContext(context);
  setDepthPanelContext(context);
  // 属性编辑面板与文件锁面板（面板创建上下文；命令入口在命令总表登记）。
  setPropertyPanelContext(context);
  setLockPanelContext(context);
  setMergePanelContext(context);
  // P3 草稿存储（检出/导入面板共用，执行器预命令出口与面板恢复同源）。
  setDraftStorage(context.globalState);
  // P4 扫描中断持久化标记（扫描开始写入、结算清除、重启读取消费）。
  setDiskMarkerStorage(context.globalState);
  // 导入快照落盘目录（导入执行器与孤儿快照清理同一 globalStorageUri 根）。
  setImportSnapshotDir(context.globalStorageUri?.fsPath);
  // 未完成操作记录跨会话恢复限制（写锁在面板打开时生效）。
  // M1 分诊日志接入 update 频道（core 不依赖 vscode，经注入钩子输出）。
  setOperationTriageLogSink((line) => logLine(line, 'update'));
  // E155004 弹窗「执行清理」的专用恢复接续（恢复模块经面板依赖 registry，
  // 反向静态引用会循环，所以由命令总表注入；二次 activate 幂等覆盖）。
  setCleanupRecoveryContinuation(continueRecovery);
  // 每次 activate 都重载：记录可能被另一窗口写入同一 globalState，
  // 重跑 loadPending 是幂等的（active 收窄幂等、对运行登记中的键跳过陈旧化）。
  const helper = context.extensionUri?.fsPath && join(context.extensionUri.fsPath, 'out', 'workspace-lock');
  const shared = process.env.SVN_ANYWHERE_TEST_IN_MEMORY !== '1' && helper && existsSync(helper)
    ? { helper, directory: process.env.SVN_ANYWHERE_STATE_DIR || join(homedir(), '.svn-anywhere') }
    : undefined;
  await initializeOperationStore(context.globalState, shared);
  try {
    await cleanupOrphanSnapshots(context.globalStorageUri);
  } catch (err) {
    // 清理失败只是晚一次回收，不影响正确性；降级为日志一行。
    logLine(`[svn-anywhere] 孤儿快照清理失败：${err instanceof Error ? err.message : String(err)}`, 'other');
  }
  for (const { id, handler, kind } of COMMANDS) {
    registeredDisposables.push(registerCommand(context, id, handler, kind));
  }
}
