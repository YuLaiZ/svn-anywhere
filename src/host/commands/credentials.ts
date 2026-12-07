/**
 * 「测试凭据」命令：对目标 URL 执行一次只读探活（`svn info --xml
 * --non-interactive --no-auth-cache -- <urlWithPeg(URL)>`），按错误链分类
 * 呈现结果。使用当前 SVN 客户端配置；不传凭据补录回调与只读重试，首次
 * 失败如实呈现；`--no-auth-cache` 下失败不会删除或改写已有的认证缓存。
 *
 * 入口语义：命令面板专用。有右键 uri 且落在已纳管节点上时，QuickPick 在
 * 「工作副本当前 URL」（本地 `svn info` 读取，不访问网络）与「输入其他
 * URL」之间选择；否则直接弹输入框。输入与所选的当前 URL 都复用仓库浏览
 * 入口的 URL 校验（只接受 http/https/svn 三种协议），取消任一步都静默结束。
 *
 * 成功须同时满足退出码为 0 且解析出单个 entry：证书失败与路径不存在时
 * stdout 已有 XML 头，不能按成功处理。超时按连接类失败呈现；目标路径
 * 不存在说明凭据与权限都已通过，归入其他并走统一错误收口保留原始错误。
 */
import * as vscode from 'vscode';
import {
  buildCredentialProbeArgs,
  classifyCredentialProbe,
  type CredentialProbeResult,
} from '../../core/credentials';
import { SvnError, extractSvnErrorCodes, tailText } from '../../core/errors';
import { readNodeIdentity } from '../../core/nodeIdentity';
import { redactArgs } from '../../core/redact';
import { authScopeOfUrl, run, type RunOptions } from '../../core/svnCli';
import { findWorkingCopy } from '../../core/workspace';
import { readSvnPath, readTimeoutMs } from '../config';
import { format, strings } from '../i18n';
import { decodingRunOptions, logCommand, logLine } from '../output';
import { parseBrowseUrl } from './browse';
import { showCommandError } from './registry';

export async function commandTestCredentials(uri?: vscode.Uri): Promise<void> {
  const svnPath = readSvnPath();
  const url = await pickProbeUrl(svnPath, uri);
  if (url === undefined) {
    return;
  }
  await runProbe(svnPath, url);
}

/**
 * 解析探活目标：右键 uri 落在工作副本内时先读节点当前 URL 供 QuickPick
 * 选择；节点身份读不出来（未纳管、路径失效等）回退到直接输入框。
 *
 * 「工作副本当前 URL」与手动输入走同一道协议校验：副本可能检出自
 * file://、svn+ssh:// 这类不受支持的协议，不合规时回到输入框并预填该
 * URL，由输入框给出原因。
 */
async function pickProbeUrl(svnPath: string, uri?: vscode.Uri): Promise<string | undefined> {
  // 所选的当前 URL 不合规时带上它进入输入框，由输入框给出原因。
  let rejectedUrl: string | undefined;
  if (uri?.scheme === 'file' && findWorkingCopy(uri.fsPath) !== undefined) {
    try {
      const identity = await readNodeIdentity(svnPath, uri.fsPath, {
        timeoutMs: readTimeoutMs(),
        ...decodingRunOptions('other'),
        onLog: (args, cwd) => logCommand(svnPath, args, cwd, 'other'),
      });
      const choice = await vscode.window.showQuickPick([
        { label: strings.credentialsCommand.pickCurrentUrl, description: identity.url },
        { label: strings.credentialsCommand.pickOtherUrl },
      ], { placeHolder: strings.credentialsCommand.pickPlaceholder });
      if (choice === undefined) {
        return undefined;
      }
      if (choice.label === strings.credentialsCommand.pickCurrentUrl) {
        const parsed = parseBrowseUrl(identity.url);
        if (parsed.ok) {
          return parsed.url;
        }
        rejectedUrl = identity.url;
      }
    } catch {
      // 节点身份读不出来：回退到直接输入 URL，不把身份读取失败当成探活结论。
    }
  }
  return promptProbeUrl(rejectedUrl);
}

/**
 * 目标 URL 输入框：validateInput 实时校验，取消或非法输入返回 undefined。
 * 传入 initialValue 时作为初始内容（不合规的当前 URL 原样带入，让校验说明原因）。
 */
async function promptProbeUrl(initialValue?: string): Promise<string | undefined> {
  const input = await vscode.window.showInputBox({
    prompt: strings.credentialsCommand.inputPrompt,
    placeHolder: strings.credentialsCommand.inputPlaceholder,
    ...(initialValue === undefined ? {} : { value: initialValue }),
    ignoreFocusOut: true,
    validateInput: (value: string) => {
      const parsed = parseBrowseUrl(value);
      return parsed.ok ? undefined : parsed.message;
    },
  });
  if (input === undefined) {
    return undefined;
  }
  const parsed = parseBrowseUrl(input);
  return parsed.ok ? parsed.url : undefined;
}

/** 执行探活并按类别呈现：每类都在 other 频道写一行含脱敏 URL 的结果摘要。 */
async function runProbe(svnPath: string, url: string): Promise<void> {
  const args = buildCredentialProbeArgs(url);
  let result: CredentialProbeResult;
  try {
    const runResult = await run(svnPath, args, probeRunOptions(svnPath, args));
    result = { exitCode: runResult.exitCode, stdout: runResult.stdout, stderr: runResult.stderr };
  } catch (error) {
    if (error instanceof SvnError && error.code === 'TIMEOUT') {
      // 超时按连接类失败呈现；stderr 保留已收到的部分输出。
      result = { stdout: '', stderr: error.stderr, timedOut: true };
    } else {
      throw error;
    }
  }
  // scheme 供认证失败的文本细分（svn:// 下 Authorization failed 是权限拒绝）。
  const kind = classifyCredentialProbe(result, authScopeOfUrl(url)?.scheme);
  logLine(format(strings.credentialsCommand.probeSummary, { url: redactedUrl(url), kind }), 'other');
  switch (kind) {
    case 'ok':
      void vscode.window.showInformationMessage(strings.credentialsCommand.probeOk);
      return;
    case 'auth':
      void vscode.window.showWarningMessage(strings.credentialsCommand.probeAuth);
      return;
    case 'permission':
      void vscode.window.showWarningMessage(strings.credentialsCommand.probePermission);
      return;
    case 'certificate':
      void vscode.window.showWarningMessage(format(strings.credentialsCommand.probeCertificate, {
        reason: certificateReason(`${result.stderr}\n${result.stdout}`),
      }));
      return;
    case 'connection':
      void vscode.window.showWarningMessage(strings.credentialsCommand.probeConnection);
      return;
    case 'other':
      // 路径不存在等：凭据与权限都已通过，保留原始错误走统一错误收口。
      showCommandError(new SvnError({
        message: tailText(result.stderr.trim() || result.stdout.trim() || `svn info 退出码 ${result.exitCode ?? '未知'}`),
        command: args,
        exitCode: result.exitCode,
        stderr: tailText(result.stderr || result.stdout),
        code: extractSvnErrorCodes(`${result.stderr}\n${result.stdout}`)[0],
      }), 'other');
      return;
  }
}

/** 探活命令的运行选项：不传凭据补录与只读重试，首次失败如实呈现。 */
function probeRunOptions(svnPath: string, args: string[]): RunOptions {
  return {
    timeoutMs: readTimeoutMs(),
    ...decodingRunOptions('other'),
    onExit: logCommand(svnPath, args, undefined, 'other'),
  };
}

/** 摘要行里的 URL：经参数脱敏（协议与主机保留，凭据形态的内容替换）。 */
function redactedUrl(url: string): string {
  return redactArgs([url])[0] ?? url;
}

/**
 * 证书失败的原因句：取错误链里证书错误码之后的那句；两个证书码都取不到
 * 时回退到 stderr 首行，保证提示不为空。
 */
function certificateReason(text: string): string {
  for (const code of ['E230001', 'E240019']) {
    const match = new RegExp(`${code}:\\s*(.+)`).exec(text);
    const reason = match?.[1]?.trim();
    if (reason) {
      return reason;
    }
  }
  return text.split('\n')[0]?.trim() ?? '';
}
