/**
 * 切换工作副本的 core 原语：目标 URL 解析、切换前读取目标节点、命令参数与
 * 结果回读。core 模块，不依赖 vscode。
 *
 * 切换以固定 revision 执行：`svn switch -r <REV> -- <目标 URL@REV> <本地路径>`，
 * 沿用默认的祖先检查，`--ignore-externals` 把写入范围限定在所选目录子树。
 * 切换后整棵子树的工作副本 revision 统一为固定值。
 *
 * - 本地目标按原样传递，不经 escapePeg：`svn switch` 不解析本地路径里的 peg
 *   指示符，转义后末尾多出的 `@` 会被当作目录名的一部分而找不到节点；
 * - 切换产生冲突时退出码同样是 0，冲突必须靠回读 `status --xml` 识别。
 */
import { normalizeCheckoutUrl } from './checkout';
import { SvnError } from './errors';
import { readNodeIdentity } from './nodeIdentity';
import { parseRemoteInfoXml } from './remoteBrowse';
import { runStatus, type StatusEntry, type RunStatusOptions } from './status';
import { runOrThrow, urlWithPeg, type RunOptions } from './svnCli';

export type SwitchTargetResolution =
  | { ok: true; url: string }
  | { ok: false; message: string };

/**
 * 解析用户输入的切换目标：`^/` 开头的仓库相对路径基于当前副本的仓库根展开，
 * 其余按完整 URL 处理，沿用检出侧的规范校验（协议、内嵌用户信息、查询参数、
 * 未编码字符）。
 */
export function resolveSwitchTarget(input: string, repositoryRootUrl: string): SwitchTargetResolution {
  const trimmed = input.trim();
  if (trimmed === '') {
    return { ok: false, message: '目标 URL 不能为空' };
  }
  if (!trimmed.startsWith('^/')) {
    const check = normalizeCheckoutUrl(trimmed);
    return check.ok ? { ok: true, url: check.url } : { ok: false, message: check.message };
  }
  const relative = trimmed.slice(2);
  // 编码规则与检出侧一致：非 ASCII、空格与控制字符须以 %XX 编码，不填查询参数与片段。
  for (const ch of relative) {
    const code = ch.charCodeAt(0);
    if (code <= 0x20 || code > 0x7e) {
      return { ok: false, message: '仓库相对路径含未编码字符（非 ASCII 字符与空格需以 %XX 百分号编码）' };
    }
  }
  if (relative.includes('?') || relative.includes('#')) {
    return { ok: false, message: '仓库相对路径不填写查询参数或片段' };
  }
  const root = repositoryRootUrl.replace(/\/+$/, '');
  return { ok: true, url: relative === '' ? root : `${root}/${relative}` };
}

export interface SwitchTargetInfo {
  repositoryUuid: string;
  repositoryRootUrl: string;
  kind: 'file' | 'dir';
  /** 目标节点所在版本库的最新修订，切换以它为固定 revision。 */
  revision: number;
}

/** `svn info --xml -- <目标 URL>@`：仓库 UUID、节点种类与最新修订。URL 追加空 peg，字面 `@` 才不被当作分隔符。 */
export async function readSwitchTarget(
  svnPath: string,
  url: string,
  options: RunOptions,
): Promise<SwitchTargetInfo> {
  const args = ['info', '--xml', '--non-interactive', '--', urlWithPeg(url)];
  const result = await runOrThrow(svnPath, args, options);
  const node = parseRemoteInfoXml(result.stdout);
  if (!node) {
    throw new SvnError({ message: '目标节点信息无法解析', command: args, cwd: options.cwd, stderr: result.stdout, code: 'INFO_PARSE' });
  }
  return {
    repositoryUuid: node.node.repositoryUuid,
    repositoryRootUrl: node.node.repositoryRootUrl,
    kind: node.node.kind,
    revision: node.node.snapshotRevision,
  };
}

/** 切换命令参数。本地路径按原样传递，见文件头。 */
export function buildSwitchArgs(targetUrl: string, revision: number, localPath: string): string[] {
  return [
    'switch', '--non-interactive', '--ignore-externals', '-r', String(revision), '--',
    urlWithPeg(targetUrl, revision), localPath,
  ];
}

export function isConflictEntry(entry: StatusEntry): boolean {
  return entry.wcStatus === 'conflicted' || entry.props === 'conflicted' || entry.treeConflicted === true;
}

/**
 * 切换产生的冲突交给冲突面板时携带的展示上下文：原地址、目标地址与固定
 * revision。只用于面板顶部展示，冲突集合仍由冲突面板自行扫描。
 */
export interface SwitchConflictContext {
  /** 切换前本地节点的 URL。 */
  sourceUrl: string;
  targetUrl: string;
  revision: number;
}

/** 冲突面板收到的外部上下文形状校验（未知形状一律拒绝，不猜测）。 */
export function isSwitchConflictContext(value: unknown): value is SwitchConflictContext {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record.sourceUrl === 'string' && record.sourceUrl !== ''
    && typeof record.targetUrl === 'string' && record.targetUrl !== ''
    && Number.isSafeInteger(record.revision) && (record.revision as number) > 0;
}

export interface SwitchReview {
  /** 切换后本地节点的 URL。 */
  url: string;
  /** 切换后本地节点的 revision。 */
  revision: number;
  conflicts: StatusEntry[];
}

/** 切换后回读：目标当前 URL 与 revision、实际冲突。外部定义不随切换更新，回读同样跳过。 */
export async function reviewSwitch(
  svnPath: string,
  localPath: string,
  options: RunStatusOptions,
): Promise<SwitchReview> {
  const identity = await readNodeIdentity(svnPath, localPath, options);
  const status = await runStatus(svnPath, localPath, { ...options, ignoreExternals: true });
  return { url: identity.url, revision: identity.revision, conflicts: status.entries.filter(isConflictEntry) };
}
