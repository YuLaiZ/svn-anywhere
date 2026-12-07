/**
 * 远端仓库写原语：从固定快照创建分支 / 标签与限范围内节点删除的
 * 纯逻辑与只读辅助。core 模块，不依赖 vscode。
 *
 * 执行层是 svn 同一安装自带的 svnmucc（一次事务内完成动作）：
 * - 参数形态固定为
 *   `svnmucc --non-interactive --file <说明文件> --revision <数字 BASE> -- <动作>`；
 *   `--` 置于全局选项与动作之间——凭据补录会把 `--username`、`--password`
 *   注入 `--` 之前，恰好满足 svnmucc「选项必须位于动作之前」的要求；
 * - URL 用完整编码 URL 原样传入，不经 urlWithPeg：svnmucc 不解析 peg
 *   revision，`URL@3` 会被当作字面路径（目标带 `@` 时会创建名为
 *   `b3@HEAD` 的节点），不带 `-U` 时它也不解析 `^/`；
 * - 提交说明经私有 UTF-8 临时文件以 `--file` 传入（文件由调用方写出），
 *   说明不进入 argv；
 * - BASE 只接受数字 revision（`svnmucc -r` 不接受 `HEAD`）。
 */
import {
  CERTIFICATE_ERROR_CODES,
  classifyAuthFailure,
  extractSvnErrorCodes,
  NETWORK_ERROR_CODES,
} from './errors';
import {
  readRemoteDirectoryNames,
  type ReadRemoteDirectoryNamesOptions,
} from './remoteBrowse';

// ---------------------------------------------------------------------------
// svnmucc 参数形态
// ---------------------------------------------------------------------------

/** 一次 svnmucc 派发的固定输入。cp 动作必须给出来源（revision + URL）。 */
export interface SvnmuccInvocation {
  /** 提交说明所在的私有 UTF-8 临时文件（内容不进 argv）。 */
  messageFile: string;
  /** 用户确认时读到的仓库 revision（数字；svnmucc -r 不接受 HEAD）。 */
  baseRevision: number;
  action: 'cp' | 'rm';
  /** 创建动作的来源快照：来源 revision 与完整编码来源 URL。 */
  source?: { revision: number; url: string };
  /** 完整编码目标 URL（原样传入，不加 peg）。 */
  target: string;
}

/**
 * 构造 svnmucc 参数：全局选项 + `--` + 动作。URL 原样使用，不做任何
 * peg 追加或 `^/` 展开；cp 动作缺来源时抛错（调用方在确认阶段已经
 * 校验过，这里是防御）。
 */
export function buildSvnmuccArgs(invocation: SvnmuccInvocation): string[] {
  let actionArgs: string[];
  if (invocation.action === 'cp') {
    if (invocation.source === undefined) {
      throw new Error('svnmucc cp 动作缺少来源 revision 与来源 URL');
    }
    actionArgs = [
      'cp',
      String(invocation.source.revision),
      invocation.source.url,
      invocation.target,
    ];
  } else {
    actionArgs = ['rm', invocation.target];
  }
  return [
    '--non-interactive',
    '--file',
    invocation.messageFile,
    '--revision',
    String(invocation.baseRevision),
    '--',
    ...actionArgs,
  ];
}

// ---------------------------------------------------------------------------
// 回执与失败归类
// ---------------------------------------------------------------------------

/**
 * 解析 svnmucc 成功回执：`r<修订> committed by <用户> at <时间>`。
 * 只认行首的 r<数字> committed by 形态；解析不出返回 undefined。
 */
export function parseSvnmuccReceipt(stdout: string): number | undefined {
  const match = /^r(\d+) committed by /m.exec(stdout);
  if (match === null) {
    return undefined;
  }
  const revision = Number(match[1]);
  return Number.isFinite(revision) ? revision : undefined;
}

/** 仓库写入失败的业务归类（按错误码，不依赖本地化文本）。 */
export type RepoWriteFailureKind =
  | 'targetExists'
  | 'modifiedAfterConfirm'
  | 'stateChanged'
  | 'notFound'
  | 'other';

/**
 * 按服务端错误码归类失败：
 * - `E160020` → targetExists（BASE 为当前而目标已存在，四类服务端一致）；
 * - `E160028`、`E170004`、`E160024` → modifiedAfterConfirm（BASE 过期，
 *   错误码随访问协议不同：file://、svn:// 报 E160028，HTTPv2 报
 *   E170004，HTTPv1 报 E160024）；
 * - `E175014` → stateChanged（HTTPv2 下对已存在目标操作的前置条件失败）；
 * - `E160013` → notFound（来源或目标不存在，原样呈现）；
 * - 其余 → other。
 */
export function classifyRepoWriteFailure(text: string): RepoWriteFailureKind {
  if (/\bE160020\b/.test(text)) {
    return 'targetExists';
  }
  if (/\bE160028\b/.test(text) || /\bE170004\b/.test(text) || /\bE160024\b/.test(text)) {
    return 'modifiedAfterConfirm';
  }
  if (/\bE175014\b/.test(text)) {
    return 'stateChanged';
  }
  if (/\bE160013\b/.test(text)) {
    return 'notFound';
  }
  return 'other';
}

/** 服务端明确拒绝仓库写入的类别：认证与权限两类，加四类带错误码的服务端拒绝。 */
export type RepoWriteRejectionKind = 'auth' | 'permission' | Exclude<RepoWriteFailureKind, 'other'>;

/**
 * 判断失败输出是否属于服务端的明确拒绝（白名单，按错误码，不依赖本地化文本）：
 * - 认证与权限拒绝：`classifyAuthFailure` 细分为 auth 或 permission，须传入目标
 *   URL 的 scheme 才能区分 `svn://` 下的两种 `E170001`；
 * - 目标已存在、目标在确认后被修改、目标状态已变化、目标不存在：
 *   `classifyRepoWriteFailure` 的四类。
 *
 * `svnmucc` 的多个动作在同一事务里，任一被拒都不产生修订，所以命中白名单时
 * 提交一定没有生效，调用方可以直接按未生效结算而不必回读。连接、超时与证书
 * 失败不算（它们与认证失败共用一级外壳 `E170013`，按其余错误码识别），
 * 未命中白名单的失败也不算，这两种仍按回读结果结算。
 *
 * `E170013` 与 `E175002` 都是一级外壳码（仓库不可达 / DAV 请求失败），
 * 既可能包着连接层故障，也可能只是包着 403 等明确拒绝，所以不否决白名单：
 * 有更具体的拒绝码就算明确拒绝，只有外壳时不算。
 */
export function classifyRepoWriteRejection(text: string, scheme?: string): RepoWriteRejectionKind | undefined {
  const codes = extractSvnErrorCodes(text);
  const notRejection: readonly string[] = [...NETWORK_ERROR_CODES, ...CERTIFICATE_ERROR_CODES]
    .filter((code) => code !== 'E170013' && code !== 'E175002');
  if (codes.some((code) => notRejection.includes(code))) {
    return undefined;
  }
  const auth = classifyAuthFailure(text, scheme);
  if (auth === 'auth' || auth === 'permission') {
    return auth;
  }
  const failure = classifyRepoWriteFailure(text);
  return failure === 'other' ? undefined : failure;
}

// ---------------------------------------------------------------------------
// 仓库根一级子目录（创建表单的父目录候选）
// ---------------------------------------------------------------------------

/** 仓库根一级子目录列表的读取结果。 */
export type TopLevelDirectoriesResult =
  | { status: 'ready'; directories: string[] }
  | { status: 'notFound' | 'tooLarge' | 'error'; error: { kind: string; message: string } };

/**
 * 读取仓库根的一级子目录（创建表单的目标父目录候选）。复用既有远端
 * 列表读取（无元数据 `svn list`，一次网络往返）；只保留目录条目，
 * 名称保持原始 UTF-8 形态。
 */
export async function listTopLevelDirectories(
  svnPath: string,
  repositoryRootUrl: string,
  options: ReadRemoteDirectoryNamesOptions,
): Promise<TopLevelDirectoriesResult> {
  const result = await readRemoteDirectoryNames(svnPath, repositoryRootUrl, options);
  if (result.status === 'ready') {
    return {
      status: 'ready',
      directories: result.listing.entries
        .filter((entry) => entry.kind === 'dir')
        .map((entry) => entry.name),
    };
  }
  return {
    status: result.status,
    error: { kind: result.error.kind, message: result.error.message },
  };
}

// ---------------------------------------------------------------------------
// 可删除节点判定（纯逻辑）
// ---------------------------------------------------------------------------

/**
 * 可删除的节点是仓库根一级子目录的直接子节点，`trunk` 子树除外：
 * `trunk` 自身与其子树、一级子目录自身、根、更深层节点都不可删；
 * 规则不依赖 `branches`、`tags` 等名称（手选其他父目录得到的节点若
 * 不满足该规则，同样不提供删除）。入参为仓库相对路径（根为空串）。
 */
export function canDeleteNode(relativePath: string): boolean {
  const segments = relativePath === '' ? [] : relativePath.split('/');
  if (segments.length !== 2) {
    return false;
  }
  return segments[0] !== 'trunk';
}
