/**
 * 「导出目录」命令：把工作副本里已纳管目录的内容导出到工作副本之外。
 *
 * 入口语义：只对目录开放——右键目标是文件（或命令面板回退到文件）时提示
 * 后返回；目的路径不合法由 core 的路径拦截判定。路径拦截只判定源目录是否
 * 在某个工作副本内，副本里的未纳管目录由预检拒绝。
 *
 * 目的选择：原生对话框先选目的的上级目录（SVN 只创建末级目录），再输入
 * 目录名确认（默认取源目录名）。目录名须是单层名称，`.`、`..` 与含路径
 * 分隔符的名称在输入框即被拒绝。目的路径 = 上级目录 + 目录名；拦截判定、
 * 操作登记与界面显示都使用用户确认的原始路径，`escapePeg` 只作用于传给
 * SVN 的两个路径参数（在 core 的命令参数里完成）。
 *
 * 执行：登记 export 操作（导出只对目的路径取租约，记录的 wcRoot 就是目的
 * 路径）后派发 `svn export`。目的目录已存在时一律加 `--force`（覆盖确认
 * 已前置）；命令以非零退出码结束时按目的目录现状结算——不存在或仍是空
 * 目录视为未生效（记录移除、错误原样呈现），已写出的部分内容视为结果未知
 * （记录保持待核对、写入限制保留），错误消息给出目的位置与恢复入口；
 * 目的位置读不了（权限不足等）时现状不明，同样按结果未知处理。
 */
import * as vscode from 'vscode';
import { readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { SvnError, extractSvnErrorCodes, tailText } from '../../core/errors';
import { buildExportArgs, checkExportSource, planExportPaths } from '../../core/exporting';
import { run } from '../../core/svnCli';
import { readSvnPath, readTimeoutMs } from '../config';
import { format, strings } from '../i18n';
import { decodingRunOptions, logCommand, logLine } from '../output';
import { nodeKindOf } from './dailyCommon';
import { beginRecordedWrite, executeReviewedWrite } from './reviewedWrite';
import { resolveWorkingCopyTarget, summarizePaths } from './target';
import { confirmModal } from '../ui/confirm';

/** 拒绝缺失文件时错误提示里列出的文件数上限，明细整表写输出频道。 */
const MISSING_EXAMPLES_LIMIT = 5;

/**
 * 目录名须是单层名称：`.`、`..` 与含路径分隔符的名称拼到上级目录后会被
 * 规范化成上级目录、当前目录或多级路径，导出落到与输入不符的位置。
 * 返回校验提示，合法时返回 undefined。
 */
function exportNameError(name: string): string | undefined {
  return name === '.' || name === '..' || name.includes('/') || name.includes('\\')
    ? strings.exportDirCommand.nameInvalid
    : undefined;
}

export async function commandExportDirectory(uri?: vscode.Uri): Promise<void> {
  const target = await resolveWorkingCopyTarget(uri, strings.command.exportDirectory, 'checkout');
  if (!target) {
    return;
  }
  if (nodeKindOf(target.targetPath) !== 'dir') {
    void vscode.window.showInformationMessage(strings.exportDirCommand.dirOnly);
    return;
  }
  const sourcePath = target.targetPath;
  const svnPath = readSvnPath();
  const timeoutMs = readTimeoutMs();

  // 目的两步选择：上级目录（SVN 只创建末级目录）→ 目录名（默认取源目录名）。
  const picked = await vscode.window.showOpenDialog({
    canSelectMany: false,
    canSelectFolders: true,
    canSelectFiles: false,
    openLabel: strings.exportDirCommand.pickParentTitle,
  });
  const parentDir = picked?.[0]?.fsPath;
  if (parentDir === undefined) {
    return;
  }
  const name = await vscode.window.showInputBox({
    prompt: format(strings.exportDirCommand.namePrompt, { parent: parentDir }),
    value: basename(sourcePath),
    ignoreFocusOut: true,
    validateInput: (value: string) => exportNameError(value.trim()),
  });
  if (name === undefined || name.trim() === '') {
    return;
  }
  const nameTrimmed = name.trim();
  const nameError = exportNameError(nameTrimmed);
  if (nameError !== undefined) {
    // 实时校验没有拦住时（宿主放行了非法输入）在派发前再拦一次。
    void vscode.window.showInformationMessage(nameError);
    return;
  }
  // 使用用户确认的原始路径：拦截判定、登记与显示都不做 realpath 归一。
  const destinationPath = join(parentDir, nameTrimmed);

  const plan = planExportPaths({ sourcePath, destinationPath });
  if (!plan.ok) {
    void vscode.window.showInformationMessage(plan.message);
    return;
  }

  // 预检源目录：自身未纳管，或子树里有本地缺失的版本化文件时导出会失败，
  // 提前拒绝。（checkExportSource 内部对源目录执行一次
  // `svn status --xml --ignore-externals`。）
  const check = await checkExportSource(svnPath, sourcePath, {
    timeoutMs,
    ...decodingRunOptions('checkout'),
    onExit: logCommand(svnPath, ['status', '--xml', '--ignore-externals', '.'], sourcePath, 'checkout'),
  });
  // 副本里的未纳管目录过得了路径拦截，而 svn export 对它直接失败。
  if (check.unversioned) {
    void vscode.window.showInformationMessage(format(strings.exportDirCommand.sourceUnversioned, { source: sourcePath }));
    return;
  }
  const missing = check.missing;
  if (missing.length > 0) {
    logLine(strings.exportDirCommand.missingHeader, 'checkout');
    for (const file of missing) {
      logLine(file, 'checkout');
    }
    void vscode.window.showWarningMessage(format(strings.exportDirCommand.missingFiles, {
      count: String(missing.length),
      examples: summarizePaths(missing, MISSING_EXAMPLES_LIMIT),
    }));
    return;
  }

  if (plan.overwrite) {
    const confirmed = await confirmModal(
      format(strings.exportDirCommand.overwriteTitle, { destination: destinationPath }),
      strings.exportDirCommand.overwriteButton,
    );
    if (!confirmed) {
      return;
    }
  }

  const operationId = await beginRecordedWrite({
    wcRoot: destinationPath,
    targetRelPath: '.',
    nodeKind: 'dir',
    kind: 'export',
    exportIntent: { sourcePath, destinationPath, overwrite: plan.overwrite },
  });
  if (!operationId) {
    return;
  }
  const paths = { sourcePath, destinationPath };
  const args = buildExportArgs(paths, plan.overwrite);
  // failure 闭包读取回读结论：目的位置已写出部分内容时用恢复口径的错误。
  let destinationState: 'unchanged' | 'changed' | undefined;
  await executeReviewedWrite(operationId, {
    run: () => run(svnPath, args, {
      leaseOperationId: operationId,
      timeoutMs,
      ...decodingRunOptions('checkout'),
      onExit: logCommand(svnPath, args, undefined, 'checkout'),
    }),
    succeeded: (result) => result.exitCode === 0,
    review: async () => {
      destinationState = inspectDestination(destinationPath);
      return destinationState;
    },
    failure: (result) => {
      if (destinationState === 'changed') {
        // 导出中途失败会留下已写出的内容：错误指向目的位置与恢复入口。
        return new Error(format(strings.exportDirCommand.partialFailure, { destination: destinationPath }));
      }
      return new SvnError({
        message: tailText(result.stderr.trim() || `svn export 退出码 ${result.exitCode}`),
        command: args,
        exitCode: result.exitCode,
        stderr: tailText(result.stderr),
        code: extractSvnErrorCodes(result.stderr)[0],
      });
    },
  });
  logLine(format(strings.exportDirCommand.done, { destination: destinationPath }), 'checkout');
  void vscode.window.showInformationMessage(format(strings.exportDirCommand.done, { destination: destinationPath }));
}

/**
 * 目的目录现状：不存在视为未生效；有内容（含中途失败留下的部分内容）
 * 视为已变化。位置被写成了文件同样按已变化处理。读取失败（权限不足等）
 * 说明不了现状，按已变化处理，调用方据此保留记录与写入限制。
 *
 * 这里区分不了目的原有的内容和命令写出的内容：派发前目的已有内容时一律
 * 按已变化处理。目的已有内容须先通过覆盖确认，预检通过之后仍在写出任何
 * 内容之前失败的情况极少，这种失败按结果未知保守处理。
 */
function inspectDestination(path: string): 'unchanged' | 'changed' {
  try {
    const stat = statSync(path);
    if (!stat.isDirectory()) {
      return 'changed';
    }
    return readdirSync(path).length > 0 ? 'changed' : 'unchanged';
  } catch (error) {
    // 只有「目的位置不存在」能确定未生效。
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'unchanged' : 'changed';
  }
}
