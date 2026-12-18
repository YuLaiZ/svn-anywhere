/**
 * 命令注册与统一错误处理。host 模块。
 * 所有命令的错误在此统一收口：
 * - 用户取消（CANCELLED）：直接返回，不输出错误；
 * - svn 缺失（ENOENT）：警告提示并指向 svnAnywhere.svnPath 配置项；
 * - 其余失败：完整 stderr 进输出频道（F70 不改写不吞掉）；可分类错误
 *   弹「中文摘要 + 原始错误」两行并按类别附引导按钮（M7 阶段 3），
 *   未分类错误维持首行摘要 + 「显示输出」。
 */
import * as vscode from 'vscode';
import { SvnError, classifySvnError } from '../../core/errors';
import type { AuthScope } from '../../core/svnCli';
import { getOperationRegistry, type OperationRecord } from '../../core/operations';
import { findWorkingCopy } from '../../core/workspace';
import { format, strings } from '../i18n';
import { errorSummary, failureText } from '../errorGuide';
import { hasCachedCredentials, clearSessionCredentials } from '../auth';
import { logExitCode, logLine, showOutput, showOutputOnError, type OutputKind } from '../output';
import { operationIdOfError } from './dailyCommon';

/**
 * 「执行清理」的专用恢复接续钩子：由命令注册入口注入（错误弹窗引导把
 * 产生该错误的操作记录转交恢复回扫，并带上用户在弹窗上的清理请求）。
 * 以注入而非静态依赖提供——恢复模块经面板入口依赖本模块，反向静态
 * 引用会形成循环依赖。
 */
type RecoveryContinuation = (
  record: OperationRecord,
  request?: { cleanupRequested?: boolean },
) => Promise<void>;

let cleanupRecoveryContinuation: RecoveryContinuation | undefined;

/** 注入/卸载接续钩子（命令注册总表在 activate 时注入）。 */
export function setCleanupRecoveryContinuation(continuation: RecoveryContinuation | undefined): void {
  cleanupRecoveryContinuation = continuation;
}

/**
 * 命令回调签名：资源管理器单选传 uri；多选时 VSCode 额外把完整选区作为
 * 第二个参数传入（Uri[]，含 uri 自身），需要批量的命令消费该数组。
 */
export type CommandHandler = (uri?: vscode.Uri, uris?: vscode.Uri[]) => unknown;

export function registerCommand(
  context: vscode.ExtensionContext,
  id: string,
  handler: CommandHandler,
  kind: OutputKind = 'other',
): vscode.Disposable {
  const disposable = vscode.commands.registerCommand(id, async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
    // 回调必须 async：同步抛错也要进统一收口，否则会绕过 showCommandError。
    try {
      await handler(uri, uris);
    } catch (err) {
      showCommandError(err, kind);
    }
  });
  context.subscriptions.push(disposable);
  return disposable;
}

export function showCommandError(
  err: unknown,
  kind: OutputKind = 'other',
  context?: { wcRoot?: string; scope?: AuthScope },
): void {
  if (err instanceof SvnError && err.code === 'CANCELLED') {
    return;
  }

  if (err instanceof SvnError) {
    // 频道写「摘要行 + 完整 stderr 一次」：业务失败时 message 就是 stderr 的
    // 截断版（tailText），若整段再写一遍 message 会造成最长 2×8K 的重复。
    // 命令以非零退出码结束时补记退出码行（成功路径由 onExit 记录）。
    if (err.exitCode !== undefined) {
      logExitCode(err.exitCode, kind);
    }
    logLine(format(strings.error.failed, { message: errorSummary(err.message) }), kind);
    if (err.stderr) {
      logLine(err.stderr, kind);
    }
    if (err.code === 'ENOENT') {
      // svnmucc 缺失与 svn 缺失同为 ENOENT：按分类呈现方案 §6.2 的
      // svnmucc 摘要（无引导按钮），否则维持「找不到 svn」警告。
      if (classifySvnError(err)?.category === 'svnmuccMissing') {
        const wcRoot = context?.wcRoot ?? (err.cwd ? findWorkingCopy(err.cwd) : undefined);
        showClassifiedError(err, kind, wcRoot, context?.scope ?? err.authScope);
        return;
      }
      void vscode.window.showWarningMessage(strings.activation.svnMissing);
      return;
    }
    // 可分类错误：弹窗用「中文摘要 + 原始错误首行」，并按类别与 wcRoot
    // 追加引导按钮；未分类错误维持既有首行摘要形态。
    if (classifySvnError(err) !== undefined) {
      const wcRoot = context?.wcRoot ?? (err.cwd ? findWorkingCopy(err.cwd) : undefined);
      showClassifiedError(err, kind, wcRoot, context?.scope ?? err.authScope);
      return;
    }
    showErrorSummary(errorSummary(err.message), kind);
    return;
  }

  const message = err instanceof Error ? err.message : String(err);
  logLine(format(strings.error.failed, { message: errorSummary(message) }), kind);
  showErrorSummary(errorSummary(message), kind);
}

/**
 * 弹「摘要 + 原始错误」并附引导按钮；引导按钮在前，「显示输出」最后。
 * 全部动作以 void/.then 形式派发，不阻塞错误收口本身。
 */
function showClassifiedError(
  err: SvnError,
  kind: OutputKind,
  wcRoot: string | undefined,
  scope: AuthScope | undefined,
): void {
  showOutputOnError(kind);
  const classified = classifySvnError(err);
  const buttons: string[] = [];
  const canCleanup = classified?.category === 'locked' && wcRoot !== undefined;
  const canScanConflicts = classified?.category === 'conflict' && wcRoot !== undefined;
  const canClearCredentials = classified?.category === 'permission' && hasCachedCredentials(scope);
  // 方案 §6.2：只有「执行清理/扫描冲突」要求有效 wcRoot；测试凭据无
  // wcRoot 时由 commandTestCredentials 走 URL 输入框，按钮照常呈现。
  const canTestCredentials = classified?.category === 'auth';
  if (canCleanup) {
    buttons.push(strings.error.buttonCleanup);
  }
  if (canScanConflicts) {
    buttons.push(strings.error.buttonScanConflicts);
  }
  if (canClearCredentials) {
    buttons.push(strings.error.buttonClearCredentials);
  }
  if (canTestCredentials) {
    buttons.push(strings.error.buttonTestCredentials);
  }
  buttons.push(strings.error.buttonShowOutput);
  void vscode.window.showErrorMessage(failureText(err), ...buttons).then((picked) => {
    if (picked === strings.error.buttonShowOutput) {
      showOutput(false, kind);
      return;
    }
    if (picked === strings.error.buttonCleanup && wcRoot !== undefined) {
      // 产生该错误的命令留下的结果未知记录正在限制本副本时，走该记录的
      // 专用恢复入口（确认外部进程退出 → 恢复中清理 → 读回 → 保留现状），
      // 普通清理会被互斥拒绝，不能绕过写限制；无关联或关联记录已不在
      // 限制集合时维持普通清理派发。
      const operationId = operationIdOfError(err);
      const restriction = operationId !== undefined ? getOperationRegistry().writeRestriction(wcRoot) : undefined;
      if (operationId !== undefined && restriction?.operationId === operationId
        && restriction.phase === 'unknown' && cleanupRecoveryContinuation) {
        void cleanupRecoveryContinuation(restriction, { cleanupRequested: true }).catch((recoveryError: unknown) => {
          showCommandError(recoveryError, kind);
        });
        return;
      }
      void vscode.commands.executeCommand('svnAnywhere.cleanup', vscode.Uri.file(wcRoot));
      return;
    }
    if (picked === strings.error.buttonScanConflicts && wcRoot !== undefined) {
      void vscode.commands.executeCommand('svnAnywhere.scanConflicts', vscode.Uri.file(wcRoot));
      return;
    }
    if (picked === strings.error.buttonClearCredentials) {
      clearSessionCredentials();
      void vscode.window.showInformationMessage(strings.auth.sessionCredentialsCleared);
      return;
    }
    if (picked === strings.error.buttonTestCredentials) {
      if (wcRoot !== undefined) {
        void vscode.commands.executeCommand('svnAnywhere.testCredentials', vscode.Uri.file(wcRoot));
      } else {
        void vscode.commands.executeCommand('svnAnywhere.testCredentials');
      }
    }
  });
}

/** 弹错误摘要；按配置决定是否先自动切到输出面板（不抢焦点）。 */
function showErrorSummary(summary: string, kind: OutputKind): void {
  showOutputOnError(kind);
  void vscode.window
    .showErrorMessage(summary, strings.error.buttonShowOutput)
    .then((picked) => {
      if (picked === strings.error.buttonShowOutput) {
        showOutput(false, kind);
      }
    });
}
