/**
 * 「远端信息」与「复制 SVN 地址」命令：
 * - 「远端信息」对右键或回退解析出的本地路径读取 svn info，QuickPick 展示
 *   节点 URL、仓库根 URL、仓库 UUID 与 ^/ 相对路径；主选择复制解码后的可读
 *   文本，并在末尾提供次要项用于复制原始编码 URL（%XX）；
 * - 「复制 SVN 地址」直接读取本地节点 URL（纯元数据查询、零网络耗时），
 *   经 displayDecoded() 解码后写入剪贴板。
 *
 * 目标语义：右键的文件/目录就是信息目标，不向上借父目录或副本根的
 * URL 误报成功（副本内未纳管按「未版本控制」提示）；路径来源回退为
 * 右键 uri → 活动编辑器（仅 file scheme）→ 文件选择框，取消静默。
 *
 * 认证补录按副本 URL 的 authScope 分支（网络命令统一纪律）：http/https/svn
 * 副本的 info 注入 authRunOptions（含会话内存凭据缓存与单飞补录）；
 * svn+ssh/file 无 scope 不注入——认证类失败按普通失败呈现，不弹凭据框。
 */
import * as vscode from 'vscode';
import { SvnError } from '../../core/errors';
import {
  classifyInfoError,
  displayDecoded,
  readNodeUrl,
  readRemoteInfo,
  type RemoteInfoKind,
  type RemoteInfoReadResult,
} from '../../core/remoteInfo';
import { authScopeOfUrl } from '../../core/svnCli';
import { escapePeg } from '../../core/workspace';
import { authRunOptions } from '../auth';
import { readSvnPath, readTimeoutMs } from '../config';
import { format, strings } from '../i18n';
import { decodingRunOptions, logCommand, logLine } from '../output';
import { pickTargetFsPath } from './target';
import { showCommandError } from './registry';

/** QuickPick 条目：可复制条目携带待复制文本；纯展示与不可用条目不带。 */
interface RemoteInfoPickItem extends vscode.QuickPickItem {
  /** 选中后复制到剪贴板的值（默认条目为解码可读文本，次要项为原始编码 URL）。 */
  copyValue?: string;
  /** 字段缺失的条目：选中后提示原因，不提供复制动作。 */
  unavailable?: RemoteInfoKind;
}

/** 四类信息项的固定展示顺序与标签。 */
const ENTRY_ORDER: ReadonlyArray<{ kind: RemoteInfoKind; label: string }> = [
  { kind: 'nodeUrl', label: strings.remoteInfo.labelNodeUrl },
  { kind: 'rootUrl', label: strings.remoteInfo.labelRootUrl },
  { kind: 'uuid', label: strings.remoteInfo.labelUuid },
  { kind: 'relativePath', label: strings.remoteInfo.labelRelativePath },
];

export async function commandShowRemoteInfo(uri?: vscode.Uri): Promise<void> {
  const fsPath = await pickTargetFsPath(uri);
  if (!fsPath) {
    return;
  }

  const svnPath = readSvnPath();
  const runOptions = { timeoutMs: readTimeoutMs(), ...decodingRunOptions('other') };
  const urlArgs = ['info', '--show-item', 'url', escapePeg(fsPath)];

  // 第一步：读节点 URL（工作副本元数据查询）确定 scheme。失败时已无
  // URL 可供分支判定，认证类文本也按普通失败呈现（与不注入面一致）。
  let nodeUrl: string;
  try {
    nodeUrl = await readNodeUrl(svnPath, fsPath, {
      ...runOptions,
      onExit: logCommand(svnPath, urlArgs, undefined, 'other'),
    });
  } catch (err) {
    presentReadFailure(err);
    return;
  }

  // 第二步：按 authScope 分支决定是否注入凭据缓存与补录，再完整读取信息。
  const infoArgs = ['info', '--', escapePeg(fsPath)];
  const scope = authScopeOfUrl(nodeUrl);
  let result: RemoteInfoReadResult;
  try {
    result = await readRemoteInfo(svnPath, fsPath, {
      ...runOptions,
      ...(scope !== undefined
        ? {
            ...authRunOptions(scope, undefined, 'other'),
            // 重试命令回显到输出频道（logCommand 内置脱敏，密码不外泄）。
            onCredentialRetry: (retryArgs: string[]) => logCommand(svnPath, retryArgs, undefined, 'other'),
          }
        : {}),
      onExit: logCommand(svnPath, infoArgs, undefined, 'other'),
    });
  } catch (err) {
    showCommandError(err, 'other');
    return;
  }
  if (!result.ok) {
    presentReadFailure(result.error);
    return;
  }

  const picked = await vscode.window.showQuickPick(buildPickItems(fsPath, result), {
    placeHolder: strings.remoteInfo.pickPlaceholder,
    matchOnDetail: true,
  });
  if (!picked || picked.copyValue === undefined) {
    // 取消、本地路径纯展示条目：不动作。
    if (picked?.unavailable !== undefined) {
      void vscode.window.showInformationMessage(
        format(strings.remoteInfo.unavailableNotice, { label: picked.label }),
      );
    }
    return;
  }

  await copyTextWithFallback(
    picked.copyValue,
    format(strings.remoteInfo.copied, { value: picked.copyValue }),
  );
}

/**
 * 一键「复制 SVN 地址」：纯本地读取节点的 SVN URL（零网络耗时），
 * 经 displayDecoded() 解码为可读地址后直接写入剪贴板。
 */
export async function commandCopyRemoteUrl(uri?: vscode.Uri): Promise<void> {
  const fsPath = await pickTargetFsPath(uri);
  if (!fsPath) {
    return;
  }

  const svnPath = readSvnPath();
  const runOptions = { timeoutMs: readTimeoutMs(), ...decodingRunOptions('other') };
  const urlArgs = ['info', '--show-item', 'url', escapePeg(fsPath)];

  let nodeUrl: string;
  try {
    nodeUrl = await readNodeUrl(svnPath, fsPath, {
      ...runOptions,
      onExit: logCommand(svnPath, urlArgs, undefined, 'other'),
    });
  } catch (err) {
    presentReadFailure(err);
    return;
  }

  const decoded = displayDecoded(nodeUrl);
  await copyTextWithFallback(
    decoded,
    format(strings.remoteInfo.copiedUrl, { value: decoded }),
  );
}

/** 写入剪贴板并在成功时提示；失败时记录日志、弹警告并弹出预填输入框供手动复制。 */
async function copyTextWithFallback(value: string, successMessage: string): Promise<void> {
  try {
    await vscode.env.clipboard.writeText(value);
    void vscode.window.showInformationMessage(successMessage);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logLine(format(strings.remoteInfo.copyFailed, { message }), 'other');
    void vscode.window.showWarningMessage(format(strings.remoteInfo.copyFailed, { message }));
    await vscode.window.showInputBox({
      prompt: strings.remoteInfo.copyManualPrompt,
      value,
      ignoreFocusOut: true,
    });
  }
}

/** 组装 QuickPick 条目：本地路径纯展示 + 四类信息项（默认复制解码文本）+ 原始编码次要项。 */
function buildPickItems(fsPath: string, result: Extract<RemoteInfoReadResult, { ok: true }>): RemoteInfoPickItem[] {
  const items: RemoteInfoPickItem[] = [
    { label: strings.remoteInfo.labelLocalPath, detail: fsPath },
  ];
  for (const { kind, label } of ENTRY_ORDER) {
    const entry = result.entries.find((item) => item.kind === kind);
    if (entry) {
      // CLI 补 @ 提示只挂在相对路径条目上：^/ 路径是最常被直接粘贴到
      // 命令行的形态（svn 把 @ 当 peg 分隔符，^/a@b 须写作 ^/a@b@）。
      items.push({
        label,
        detail: entry.display,
        ...(kind === 'relativePath' && entry.needsPegHint
          ? { description: strings.remoteInfo.pegHint }
          : {}),
        copyValue: entry.display,
      });
    } else {
      items.push({
        label,
        detail: strings.remoteInfo.unavailableDetail,
        unavailable: kind,
      });
    }
  }
  const nodeUrlEntry = result.entries.find((item) => item.kind === 'nodeUrl');
  if (nodeUrlEntry && nodeUrlEntry.raw !== nodeUrlEntry.display) {
    items.push({
      label: strings.remoteInfo.labelNodeUrlRaw,
      detail: nodeUrlEntry.raw,
      description: strings.remoteInfo.rawUrlHint,
      copyValue: nodeUrlEntry.raw,
    });
  }
  return items;
}

/** 读取失败的分类呈现：未版本控制与 svn 缺失是可预期情况，只提示不弹错误框。 */
function presentReadFailure(err: unknown): void {
  if (!(err instanceof SvnError)) {
    showCommandError(err, 'other');
    return;
  }
  const { reason } = classifyInfoError(err);
  if (reason === 'unversioned') {
    void vscode.window.showInformationMessage(strings.remoteInfo.unversioned);
    return;
  }
  if (reason === 'svnMissing') {
    void vscode.window.showWarningMessage(strings.activation.svnMissing);
    return;
  }
  showCommandError(err, 'other');
}
