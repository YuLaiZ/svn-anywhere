/**
 * 「更新」直接更新到 HEAD，「更新到指定版本」通过原生 InputBox 选择版本。
 * 更新以可取消的进度通知运行，明细、最终 revision 与冲突汇总写入频道。
 *
 * 跨面板入口（M4 阶段 7）：更新发现冲突时，互斥锁释放后的警告提供
 * 「打开冲突文件」与「处理冲突」两个动作；后者把本次更新目标范围交给
 * P7 冲突面板（openConflictTarget，source='update'），只打开扫描入口，
 * 不在更新命令内执行任何 resolve、也不自动标记已解决。
 */
import * as vscode from 'vscode';
import { join, relative } from 'node:path';
import { normalizeUpdateRevision, runUpdate, type UpdateRunResult } from '../../core/update';
import { beginDailyWrite, executeRecordedWrite } from './dailyCommon';
import { authScopeOfUrl, run } from '../../core/svnCli';
import { escapePeg } from '../../core/workspace';
import { readSvnPath, readTimeoutMs } from '../config';
import { format, strings } from '../i18n';
import { createLineBuffer, decodingRunOptions, logCommand, logLine, notifyWithOutput, showOutput } from '../output';
import { resolveBatchTargetGroups, resolveWorkingCopyTarget, summarizePaths, type WcTarget } from './target';
import { authRunOptions } from '../auth';
import { openConflictTarget } from './conflicts';

export async function commandUpdate(uri?: vscode.Uri, uris?: vscode.Uri[]): Promise<void> {
  return updateTargets(uri, uris, false);
}

export async function commandUpdateToRevision(uri?: vscode.Uri, uris?: vscode.Uri[]): Promise<void> {
  return updateTargets(uri, uris, true);
}

async function updateTargets(
  uri: vscode.Uri | undefined,
  uris: vscode.Uri[] | undefined,
  specifyRevision: boolean,
): Promise<void> {
  const svnPath = readSvnPath();
  const label = specifyRevision ? strings.command.updateToRevision : strings.command.update;

  // 多选先去重嵌套路径再按工作副本分组，指定版本时整个选区共用一次输入。
  if (uris && uris.length > 0) {
    const groups = resolveBatchTargetGroups(uris, label, 'update');
    if (groups.length === 0) {
      return;
    }
    const revision = specifyRevision ? await promptUpdateRevision() : undefined;
    if (specifyRevision && revision === undefined) {
      return;
    }
    const summaries: string[] = [];
    try {
      for (const group of groups) {
        await performUpdatePaths(
          group.wcRoot,
          group.targetPaths.map((path) => relative(group.wcRoot, path) || '.'),
          summarizePaths(group.targetPaths),
          svnPath,
          { revision, conflictPrompt: true, onSuccess: (summary) => { summaries.push(summary); } },
        );
      }
    } finally {
      if (summaries.length > 0) {
        const summary = summaries.length === 1
          ? summaries[0]
          : format(strings.update.batchDone, { count: String(summaries.length) });
        notifyWithOutput(summary, 'update');
      }
    }
    return;
  }

  const target = await resolveWorkingCopyTarget(uri, label, 'update');
  if (!target) {
    return;
  }
  const revision = specifyRevision ? await promptUpdateRevision() : undefined;
  if (specifyRevision && revision === undefined) {
    return;
  }

  await performUpdate(target, svnPath, {
    revision,
    conflictPrompt: true,
    onSuccess: (summary) => notifyWithOutput(summary, 'update'),
  });
}

/**
 * 原生 InputBox 输入更新目标版本号：输入框内实时校验（validateInput），
 * 归一化失败时提示后重试（覆盖 validateInput 不生效的宿主路径）；
 * 取消（Esc）返回 undefined，调用方应中止更新。
 */
export async function promptUpdateRevision(): Promise<string | undefined> {
  for (;;) {
    const input = await vscode.window.showInputBox({
      prompt: strings.update.revisionPrompt,
      value: 'HEAD',
      validateInput: (value) =>
        normalizeUpdateRevision(value) === undefined ? strings.update.revisionInvalid : undefined,
    });
    if (input === undefined) {
      return undefined;
    }
    const revision = normalizeUpdateRevision(input);
    if (revision !== undefined) {
      return revision;
    }
    void vscode.window.showWarningMessage(strings.update.revisionInvalid);
  }
}

async function readLocalNodeUrl(svnPath: string, wcRoot: string): Promise<string | undefined> {
  try {
    const result = await run(svnPath, ['info', '--show-item', 'url', escapePeg(wcRoot)], {
      cwd: wcRoot,
      timeoutMs: readTimeoutMs(),
      ...decodingRunOptions('update'),
    });
    if (result.exitCode !== 0) {
      return undefined;
    }
    const url = result.stdout.trim();
    return url === '' ? undefined : url;
  } catch {
    return undefined;
  }
}

/**
 * 更新前的注册表互斥：同一工作副本有在途/受限操作（提交中、结果未知、
 * 待协调）时拒绝执行；返回登记的操作 ID（执行完须 finish）或 undefined。
 */
export async function beginUpdateOperation(wcRoot: string, targetArgs: string[] = ['.']): Promise<string | undefined> {
  return beginDailyWrite(wcRoot, updateConflictScope(targetArgs), 'dir', 'update', targetArgs, 'update');
}

export interface UpdateRunOptions {
  /** 已归一化的目标版本号（正整数字符串或 HEAD）；缺省为不传 -r。 */
  revision?: string;
  /**
   * 冲突提示形态：直接更新命令入口为 true，互斥锁释放后弹带「打开冲突
   * 文件」「处理冲突」按钮的警告并等待用户处理（通知会停留，不能在持锁
   * 期间等待）；提交前检查链路为 false，保持无按钮的即时警告（面板自身
   * 会展示冲突分组并提供 P7 入口，不阻塞返回）。
   */
  conflictPrompt?: boolean;
  /** 汇报无冲突的完成结果，供调用方合并多副本通知。 */
  onSuccess?: (summary: string) => void;
}

/**
 * 执行一次更新并完成回显：进度通知（可取消）、流式明细、最终 revision
 * 与冲突汇总都写输出频道；有冲突时弹警告列出文件。返回执行结果供
 * 提交流程判断是否继续。单目标形态，内部走多目标实现。
 */
export async function performUpdate(
  target: WcTarget,
  svnPath: string,
  options: UpdateRunOptions = {},
): Promise<UpdateRunResult> {
  const targetArg = relative(target.wcRoot, target.targetPath) || '.';
  return performUpdatePaths(target.wcRoot, [targetArg], target.targetPath, svnPath, options);
}

/**
 * 多目标更新执行（批量与单目标共用）：同一副本一次 svn update 携带全部
 * 目标，输出按目标逐项回显；注册表互斥按副本粒度登记，冲突提示在锁
 * 释放后弹出。targetArgs 须相对同一 wcRoot。
 */
export async function performUpdatePaths(
  wcRoot: string,
  targetArgs: string[],
  displayTarget: string,
  svnPath: string,
  options: UpdateRunOptions = {},
): Promise<UpdateRunResult> {
  // 注册表互斥：同一副本有在途/受限操作时拒绝更新（含从资源管理器入口）。
  const operationId = await beginUpdateOperation(wcRoot, targetArgs);
  if (!operationId) {
    return { stdout: '', stderr: '', exitCode: 0, items: [], conflicts: [] };
  }
  const result = await executeRecordedWrite(operationId, () =>
    executeUpdate(wcRoot, targetArgs, displayTarget, svnPath, options));
  // 带按钮的冲突提示在互斥锁释放后进行：通知会停留到用户处理，等待期间
  // 不能持有同副本写锁（否则还原/清理/提交等会被「未完成操作」拒绝）。
  if (options.conflictPrompt) {
    const scopeRelPath = updateConflictScope(targetArgs);
    if (result.conflicts.length > 0) {
      await promptConflictOpen(wcRoot, result.conflicts, scopeRelPath);
    } else {
      // Summary 报告了冲突但明细行未能定位文件时，仍按冲突结果提供 P7
      // 入口（P7 以真实扫描重新读取冲突集合，不依赖解析出的路径列表）。
      const summaryTotal = Object.values(result.conflictSummary ?? {}).reduce((sum, n) => sum + (n ?? 0), 0);
      if (summaryTotal > 0) {
        await promptConflictOpenUnresolved(wcRoot, summaryTotal, scopeRelPath);
      }
    }
  }
  return result;
}

/**
 * 更新目标 → P7 初始扫描范围（工作副本相对路径）：
 * - 单目标原样使用目标路径（文件或目录；副本根归一为 `.`）；
 * - 多目标取按路径分段比较的公共前缀目录（`/a/b` 与 `/a/bc` 的公共
 *   前缀是 `a`，不是字符串前缀 `a/b`）；无公共分量归整副本根 `.`。
 * 分级前缀保证 P7 范围过滤（`scopeRelPath === '.' || relPath === scope ||
 * relPath.startsWith(scope + '/')`）覆盖本次更新的全部目标。
 */
export function updateConflictScope(targetArgs: readonly string[]): string {
  if (targetArgs.length === 0) {
    return '.';
  }
  const segments = targetArgs.map((arg) => {
    const normalized = arg.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (normalized === '' || normalized === '.') {
      return [] as string[];
    }
    return normalized.split('/');
  });
  let prefix = segments[0] ?? [];
  for (const current of segments.slice(1)) {
    let index = 0;
    while (index < prefix.length && index < current.length && prefix[index] === current[index]) {
      index += 1;
    }
    prefix = prefix.slice(0, index);
  }
  return prefix.length === 0 ? '.' : prefix.join('/');
}

async function executeUpdate(
  wcRoot: string,
  targetArgs: string[],
  displayTarget: string,
  svnPath: string,
  options: UpdateRunOptions = {},
): Promise<UpdateRunResult> {
  // 与终端 svn update 一致：以副本根为 cwd 传相对目标，明细路径为相对形态；
  // 目标是副本根时归一为 `.`，避免空参数。
  // core 的 runUpdate 内部做 peg 转义，这里日志记录转义后的实际命令。
  const args = ['update', '--non-interactive'];
  if (options.revision) {
    args.push('-r', options.revision);
  }
  for (const targetArg of targetArgs) {
    args.push(escapePeg(targetArg));
  }

  // 进度通知的取消按钮桥接 AbortSignal，传给 core 的 svn 执行层。
  const abort = new AbortController();
  const nodeUrl = await readLocalNodeUrl(svnPath, wcRoot);
  const scope = nodeUrl ? authScopeOfUrl(nodeUrl) : undefined;
  const result = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: options.revision
        ? format(strings.update.progressRevision, { target: displayTarget, revision: options.revision })
        : format(strings.update.progress, { target: displayTarget }),
      cancellable: true,
    },
    async (_progress, token) => {
      token.onCancellationRequested(() => abort.abort());
      const buffer = createLineBuffer(undefined, 'update');
      return runUpdate(svnPath, targetArgs, {
        cwd: wcRoot,
        signal: abort.signal,
        timeoutMs: readTimeoutMs(),
        ...decodingRunOptions('update'),
        onOutput: (chunk) => buffer.push(chunk),
        onExit: logCommand(svnPath, args, wcRoot, 'update'),
        ...authRunOptions(scope, abort.signal, 'update'),
        // 重试命令回显到输出频道（logCommand 内置脱敏，密码不外泄）。
        onCredentialRetry: (retryArgs) => logCommand(svnPath, retryArgs, wcRoot, 'update'),
      }, options.revision);
    },
  );

  // 明细行已随流式输出进频道，这里补最终 revision 与冲突汇总。
  // 多目标更新按目标分段输出 revision：全部相同展示单值，不同则逐个列出。
  const uniqueRevisions = [
    ...new Set(result.finalRevisions ?? (result.finalRevision === undefined ? [] : [result.finalRevision])),
  ];
  const summary = uniqueRevisions.length === 0
    ? strings.update.doneNoRevision
    : uniqueRevisions.length === 1
      ? format(strings.update.done, { revision: String(uniqueRevisions[0]) })
      : format(strings.update.doneRevisions, {
          revisions: uniqueRevisions.map(String).join('、'),
        });
  logLine(summary, 'update');

  if (result.conflicts.length > 0) {
    // conflictPrompt 形态的带按钮警告由 performUpdate 在释放互斥锁后弹出
    // （通知等待期间不能持锁）；提交前检查链路保持无按钮的即时警告。
    if (!options.conflictPrompt) {
      void vscode.window.showWarningMessage(
        format(strings.update.conflicts, {
          count: String(result.conflicts.length),
          paths: result.conflicts.join('、'),
        }),
      );
    }
    return result;
  }
  // 兜底：Summary 段报告了冲突但明细行未能定位到文件时，不静默放行。
  // conflictPrompt 形态的带按钮提示同样在释放互斥锁后由 performUpdatePaths
  // 弹出；这里只覆盖无按钮的即时警告（提交前检查链路）。
  const summaryTotal = Object.values(result.conflictSummary ?? {}).reduce((sum, n) => sum + (n ?? 0), 0);
  if (summaryTotal === 0) {
    options.onSuccess?.(summary);
  } else if (!options.conflictPrompt && summaryTotal > 0) {
    void vscode.window.showWarningMessage(format(strings.update.conflictsUnresolved, { count: String(summaryTotal) }));
  }
  return result;
}

/**
 * 冲突警告（带「打开冲突文件」「处理冲突」按钮）与打开交互。必须在
 * 互斥锁释放后调用：带按钮的通知会停留到用户处理，等待期间不应阻塞
 * 同副本其他操作。两个按钮按同一冲突结果生成；「处理冲突」只打开 P7
 * 并将本次更新目标范围作为扫描范围，不自动 resolve。
 */
async function promptConflictOpen(
  wcRoot: string,
  conflicts: string[],
  scopeRelPath: string,
): Promise<void> {
  const choice = await vscode.window.showWarningMessage(
    format(strings.update.conflicts, {
      count: String(conflicts.length),
      paths: conflicts.join('、'),
    }),
    strings.update.openConflictButton,
    strings.update.handleConflictsButton,
    strings.output.viewButton,
  );
  if (choice === strings.update.openConflictButton) {
    await openConflictFiles(wcRoot, conflicts);
    return;
  }
  if (choice === strings.update.handleConflictsButton) {
    await openConflictTarget({ source: 'update', wcRoot, scopeRelPath });
  } else if (choice === strings.output.viewButton) {
    showOutput(false, 'update');
  }
}

/**
 * Summary 报告冲突但未定位到路径时的警告：保留既有计数提示，并按同一
 * 冲突结果提供 P7 入口（P7 重新真实扫描，不依赖未解析出的路径列表）。
 */
async function promptConflictOpenUnresolved(
  wcRoot: string,
  count: number,
  scopeRelPath: string,
): Promise<void> {
  const choice = await vscode.window.showWarningMessage(
    format(strings.update.conflictsUnresolved, { count: String(count) }),
    strings.update.handleConflictsButton,
    strings.output.viewButton,
  );
  if (choice === strings.update.handleConflictsButton) {
    await openConflictTarget({ source: 'update', wcRoot, scopeRelPath });
  } else if (choice === strings.output.viewButton) {
    showOutput(false, 'update');
  }
}

/**
 * 定位并打开冲突路径：单个冲突直接打开；多个冲突先让用户选择。
 * 文件在编辑器打开，目录（树冲突常见形态）在系统文件管理器定位；
 * 本地已缺失时给出提示，不报错。
 */
async function openConflictFiles(wcRoot: string, conflicts: string[]): Promise<void> {
  let relPath: string | undefined;
  if (conflicts.length === 1) {
    relPath = conflicts[0];
  } else {
    const picked = await vscode.window.showQuickPick(
      conflicts.map((label) => ({ label })),
      { placeHolder: strings.update.conflictPickPlaceholder },
    );
    relPath = picked?.label;
  }
  if (!relPath) {
    return;
  }
  // 冲突路径是 update 明细的副本根相对路径，按原值拼接，不做修剪。
  const absPath = join(wcRoot, relPath);
  const uri = vscode.Uri.file(absPath);
  let stat: vscode.FileStat | undefined;
  let statFailure: { code?: string; message?: string } | undefined;
  try {
    stat = await vscode.workspace.fs.stat(uri);
  } catch (err) {
    stat = undefined;
    statFailure = err as { code?: string; message?: string };
  }
  if (!stat) {
    // 按 FileSystemError.code 区分：仅 FileNotFound 判「本地文件不存在」；
    // 权限（NoPermissions）等其他失败照实提示，不得误述为文件缺失。
    if (statFailure && statFailure.code !== 'FileNotFound') {
      void vscode.window.showInformationMessage(
        format(strings.update.conflictInaccessibleLocal, {
          path: relPath,
          message: statFailure.message ?? String(statFailure),
        }),
      );
      return;
    }
    void vscode.window.showInformationMessage(
      format(strings.update.conflictMissingLocal, { path: relPath }),
    );
    return;
  }
  if (stat.type === vscode.FileType.Directory) {
    await vscode.commands.executeCommand('revealFileInOS', uri);
    return;
  }
  await vscode.commands.executeCommand('vscode.open', uri, { preview: false });
}
