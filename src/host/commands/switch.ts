/**
 * 「切换（换分支或地址）」命令：把所选目录切到仓库内的另一分支或地址。
 *
 * 入口语义：只对目录开放——右键目标是文件（或命令面板回退到活动编辑器/
 * 文件选择框里的文件）时提示后返回；不在工作副本内由目标解析统一提示。
 *
 * 流程：
 * - 输入框接受 `^/…`（基于当前副本的仓库根解析）或完整 URL，validateInput
 *   用 core 的目标解析实时校验；
 * - 确认前读取目标节点的仓库 UUID、节点种类与最新修订：UUID 与本地不同
 *   （用户指到了另一个仓库）或目标是文件时直接拒绝，不进确认；
 * - 确认后登记 switch 操作并以固定 revision 派发 `svn switch`（确认对话框
 *   停留期间仓库出现新修订也不影响，执行用的就是确认时读到的 revision）；
 * - 按回读的本地节点 URL 结算：URL 未变按未生效结算并移除记录，已变按
 *   完成结算；
 * - 成功后回读实际 URL、revision 与冲突。切换产生冲突时退出码同样是 0，
 *   冲突靠回读识别；冲突用警告提示并给出处理冲突入口（switch 来源携带
 *   切换上下文，扫描范围是所切目录）。
 */
import * as vscode from 'vscode';
import { relative } from 'node:path';
import { SvnError, extractSvnErrorCodes, tailText } from '../../core/errors';
import { readNodeIdentity } from '../../core/nodeIdentity';
import {
  buildSwitchArgs,
  readSwitchTarget,
  resolveSwitchTarget,
  reviewSwitch,
} from '../../core/switching';
import { authScopeOfUrl, runWithAuthRetry, type RunOptions } from '../../core/svnCli';
import { credentialProvider } from '../auth';
import { readSvnPath, readTimeoutMs } from '../config';
import { format, strings } from '../i18n';
import { decodingRunOptions, logCommand, logExitCode, logLine } from '../output';
import { openConflictTarget } from './conflicts';
import { nodeKindOf } from './dailyCommon';
import { beginRecordedWrite, executeReviewedWrite } from './reviewedWrite';
import { resolveWorkingCopyTarget } from './target';
import { confirmModal } from '../ui/confirm';

export async function commandSwitchWorkingCopy(uri?: vscode.Uri): Promise<void> {
  const target = await resolveWorkingCopyTarget(uri, strings.command.switchWorkingCopy, 'merge');
  if (!target) {
    return;
  }
  if (nodeKindOf(target.targetPath) !== 'dir') {
    void vscode.window.showInformationMessage(strings.switchCommand.dirOnly);
    return;
  }

  const svnPath = readSvnPath();
  const timeoutMs = readTimeoutMs();
  const identity = await readNodeIdentity(svnPath, target.targetPath, {
    cwd: target.wcRoot,
    timeoutMs,
    ...decodingRunOptions('merge'),
    onLog: (args, cwd) => logCommand(svnPath, args, cwd, 'merge'),
  });

  const input = await vscode.window.showInputBox({
    prompt: format(strings.switchCommand.inputPrompt, {
      localPath: target.targetPath,
      currentUrl: identity.url,
    }),
    placeHolder: strings.switchCommand.inputPlaceholder,
    ignoreFocusOut: true,
    validateInput: (value: string) => {
      const resolution = resolveSwitchTarget(value, identity.repositoryRootUrl);
      return resolution.ok ? undefined : resolution.message;
    },
  });
  if (input === undefined) {
    return;
  }
  const resolution = resolveSwitchTarget(input, identity.repositoryRootUrl);
  if (!resolution.ok) {
    // validateInput 已拦截非法输入；防御性兜底。
    return;
  }

  // 确认前读取目标节点：http/https/svn 注入凭据补录（按仓库浏览入口的写法）。
  const remoteOptions = remoteRunOptions(svnPath, resolution.url);
  const info = await readSwitchTarget(svnPath, resolution.url, remoteOptions);
  if (info.repositoryUuid !== identity.repositoryUuid) {
    void vscode.window.showWarningMessage(strings.switchCommand.uuidMismatch);
    return;
  }
  if (info.kind !== 'dir') {
    void vscode.window.showWarningMessage(strings.switchCommand.targetIsFile);
    return;
  }

  const confirmed = await confirmModal(
    format(strings.switchCommand.confirmTitle, {
      localPath: target.targetPath,
      currentUrl: identity.url,
      targetUrl: resolution.url,
      revision: String(info.revision),
    }),
    strings.switchCommand.confirmButton,
  );
  if (!confirmed) {
    return;
  }

  const targetRelPath = relative(target.wcRoot, target.targetPath) || '.';
  const operationId = await beginRecordedWrite({
    wcRoot: target.wcRoot,
    targetRelPath,
    nodeKind: 'dir',
    kind: 'switch',
    switchIntent: {
      targetRelPath,
      sourceUrl: identity.url,
      targetUrl: resolution.url,
      pinnedRevision: info.revision,
    },
  });
  if (!operationId) {
    return;
  }
  const args = buildSwitchArgs(resolution.url, info.revision, target.targetPath);
  await executeReviewedWrite(operationId, {
    // 派发经带凭据补录的执行：没有凭据缓存时认证失败会弹补录，与确认前的
    // 远端读取共用同一组补录选项；本地目标按原样传递（switch 不解析本地
    // 路径的 peg 指示符）。
    run: () => runWithAuthRetry(svnPath, args, {
      ...remoteOptions,
      cwd: target.wcRoot,
      leaseOperationId: operationId,
      onExit: logCommand(svnPath, args, target.wcRoot, 'merge'),
    }),
    succeeded: (result) => result.exitCode === 0,
    review: async () => {
      // 回读确认目标是否已经变化：URL 未变说明切换没有生效。
      const after = await readNodeIdentity(svnPath, target.targetPath, {
        cwd: target.wcRoot,
        timeoutMs,
        ...decodingRunOptions('merge'),
        onLog: (logArgs, cwd) => logCommand(svnPath, logArgs, cwd, 'merge'),
      });
      return after.url === identity.url ? 'unchanged' : 'changed';
    },
    failure: (result) => new SvnError({
      message: tailText(result.stderr.trim() || `svn switch 退出码 ${result.exitCode}`),
      command: args,
      cwd: target.wcRoot,
      exitCode: result.exitCode,
      stderr: tailText(result.stderr),
      code: extractSvnErrorCodes(result.stderr)[0],
    }),
  });

  // 成功后回读实际 URL、revision 与冲突；冲突必须靠回读识别（退出码为 0）。
  const review = await reviewSwitch(svnPath, target.targetPath, {
    cwd: target.wcRoot,
    timeoutMs,
    ...decodingRunOptions('merge'),
    onExit: (code) => logExitCode(code, 'merge'),
  });
  logLine(format(strings.switchCommand.reviewed, {
    url: review.url,
    revision: String(review.revision),
  }), 'merge');
  for (const entry of review.conflicts) {
    logLine(format(strings.switchCommand.conflictLine, { path: entry.path }), 'merge');
  }
  if (review.conflicts.length === 0) {
    void vscode.window.showInformationMessage(format(strings.switchCommand.done, {
      url: review.url,
      revision: String(review.revision),
    }));
    return;
  }
  // 有冲突时只弹一个带处理入口的警告，完成信息并入其中，不连弹两个提示框。
  const picked = await vscode.window.showWarningMessage(
    format(strings.switchCommand.conflictHint, {
      url: review.url,
      revision: String(review.revision),
      count: String(review.conflicts.length),
    }),
    strings.switchCommand.buttonResolveConflicts,
  );
  if (picked === strings.switchCommand.buttonResolveConflicts) {
    // switch 来源携带展示上下文（原 URL、解析后的目标 URL、确认时固定的
    // revision），三个值都取自确认与执行时已持有的数据；冲突集合仍由冲突
    // 面板自行扫描，范围限定在所切目录。
    await openConflictTarget({
      source: 'switch',
      wcRoot: target.wcRoot,
      scopeRelPath: targetRelPath,
      context: {
        sourceUrl: identity.url,
        targetUrl: resolution.url,
        revision: info.revision,
      },
    });
  }
}

/**
 * 远端读取与切换派发共用的运行选项：http/https/svn 注入凭据补录作用域
 * （file 等协议无 scope，不注入凭据框），补录重试命令行回显到 merge 频道。
 */
function remoteRunOptions(svnPath: string, url: string): RunOptions {
  const options: RunOptions = {
    timeoutMs: readTimeoutMs(),
    ...decodingRunOptions('merge'),
    onCredentialRetry: (args) => logCommand(svnPath, args, undefined, 'merge'),
  };
  const scope = authScopeOfUrl(url);
  if (scope !== undefined) {
    options.authScope = scope;
    options.getCredentials = credentialProvider(scope);
  }
  return options;
}
