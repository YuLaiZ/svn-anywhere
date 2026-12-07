/**
 * 测试凭据的结果判定。core 模块，不依赖 vscode。
 *
 * 探活执行一次 `svn info --xml --non-interactive --no-auth-cache -- <urlWithPeg(URL)>`，
 * 使用当前 SVN 客户端配置，不传补录回调，也不传只读重试。本模块只判定结果，
 * 不执行命令。
 *
 * 成功须同时满足退出码为 0 和解析出单个 `entry`：证书失败与路径不存在时
 * stdout 已有 XML 头，不能按成功处理。失败按固定顺序归类：权限与认证、证书、
 * 超时与连接、其他。`E170013` 出现在认证、权限、证书与连接四类失败的错误链
 * 首位，本身没有区分能力；证书必须先于连接判定，否则 `E170013` 加 `E230001`
 * 会被误判为连接失败。目标路径不存在说明凭据与权限都已通过，归入其他并保留
 * 原始错误。
 */
import { XMLParser } from 'fast-xml-parser';
import { CERTIFICATE_ERROR_CODES, classifyAuthFailure, extractSvnErrorCodes, isNetworkFailure } from './errors';
import { urlWithPeg } from './svnCli';

export type CredentialProbeKind = 'ok' | 'auth' | 'permission' | 'certificate' | 'connection' | 'other';

export interface CredentialProbeResult {
  /** 进程正常结束时的退出码；超时或被取消时为 undefined。 */
  exitCode?: number;
  stdout: string;
  stderr: string;
  /** 超时：用 HTTPS 访问明文端口时客户端会持续重连直到超时。 */
  timedOut?: boolean;
}

export function buildCredentialProbeArgs(url: string): string[] {
  return ['info', '--xml', '--non-interactive', '--no-auth-cache', '--', urlWithPeg(url)];
}

export function classifyCredentialProbe(result: CredentialProbeResult, scheme?: string): CredentialProbeKind {
  if (result.exitCode === 0) {
    return countInfoEntries(result.stdout) === 1 ? 'ok' : 'other';
  }
  if (result.timedOut) {
    return 'connection';
  }
  const text = `${result.stderr}\n${result.stdout}`;
  const auth = classifyAuthFailure(text, scheme);
  if (auth !== undefined) {
    return auth;
  }
  const codes = extractSvnErrorCodes(text);
  if (codes.some((code) => (CERTIFICATE_ERROR_CODES as readonly string[]).includes(code))) {
    return 'certificate';
  }
  if (isNetworkFailure(text)) {
    return 'connection';
  }
  return 'other';
}

const infoParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  parseTagValue: false,
  parseAttributeValue: false,
  isArray: (name) => name === 'entry',
});

/** `svn info --xml` 输出里的 entry 个数；无法解析时为 0。 */
function countInfoEntries(xml: string): number {
  try {
    const parsed = infoParser.parse(xml) as { info?: { entry?: unknown[] } };
    return parsed.info?.entry?.length ?? 0;
  } catch {
    return 0;
  }
}
