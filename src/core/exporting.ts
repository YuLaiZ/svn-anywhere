/**
 * 导出目录的 core 原语：导出前的拦截与预检、命令参数、失败分类。core 模块，
 * 不依赖 vscode。
 *
 * `svn export <源路径> <目的路径>` 导出已纳管文件的本地内容（含本地修改与
 * 未提交的新增文件），不包含未纳管文件、已计划删除的文件和管理目录，不改动
 * 源副本。
 *
 * - SVN 只创建末级目录，目的的上级目录必须已存在；
 * - 目的目录已存在时一律要求 `--force`，空目录也不例外：同名文件被覆盖，
 *   其余文件保留；
 * - 源目录本身是工作副本里的未纳管目录时，它过得了路径拦截，而 `svn export`
 *   以 `E155010` 失败，所以导出前预检并拒绝；
 * - 源子树里有本地缺失的版本化文件时，导出会在中途以 `E000002` 失败并留下
 *   已写出的部分内容，不回退到基线内容，所以导出前预检并拒绝；
 * - 同名类型冲突（目的是目录而源是文件，或相反）同样中途失败并保留已写出的
 *   内容，失败后由恢复入口核对实际残留。
 *
 * `escapePeg` 只作用于传给 SVN 的两个路径参数；拦截判定使用规范化后的路径。
 */
import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { extractSvnErrorCodes } from './errors';
import { runStatus, type RunStatusOptions } from './status';
import { escapePeg, findWorkingCopy } from './workspace';
import { canonicalPath, overlappingWorkspaces } from './workspaceLock';

export type ExportBlockReason =
  /** 源不在任何工作副本内；副本里的未纳管目录不在此列，由导出预检判定。 */
  | 'notWorkingCopy'
  /** 源不是目录。 */
  | 'notDirectory'
  /** 目的与源目录路径重叠。 */
  | 'overlapsSource'
  /** 目的落在某个工作副本的子树内。 */
  | 'insideWorkingCopy'
  /** 目的已存在但不是目录。 */
  | 'destinationNotDirectory'
  /** 目的的上级目录不存在，SVN 不会代为创建。 */
  | 'parentMissing'
  /** 源子树里有本地缺失的版本化文件。 */
  | 'sourceIncomplete';

export type ExportPlan =
  | { ok: true; /** 目的目录当前是否存在：存在时需要用户确认覆盖并加 `--force`。 */ overwrite: boolean }
  | { ok: false; reason: ExportBlockReason; message: string };

export interface ExportPaths {
  sourcePath: string;
  destinationPath: string;
}

/** 导出前的路径拦截（不访问 SVN）。两个路径都按资源键的规则规范化后再比较。 */
export function planExportPaths(paths: ExportPaths): ExportPlan {
  if (findWorkingCopy(paths.sourcePath) === undefined) {
    return { ok: false, reason: 'notWorkingCopy', message: '只能导出工作副本里已纳管的目录。' };
  }
  let source: string;
  try {
    source = realpathSync(paths.sourcePath);
    if (!statSync(source).isDirectory()) {
      return { ok: false, reason: 'notDirectory', message: '只能导出目录，文件没有可导出的子树。' };
    }
  } catch {
    return { ok: false, reason: 'notDirectory', message: '源目录不存在或无法访问。' };
  }
  if (overlappingWorkspaces(source, paths.destinationPath)) {
    return { ok: false, reason: 'overlapsSource', message: '目的路径与源目录重叠，请选择源目录之外的位置。' };
  }
  // 目的尚不存在时 findWorkingCopy 回退到最近现存的祖先，仍能判定是否落在副本子树内。
  if (findWorkingCopy(paths.destinationPath) !== undefined) {
    return { ok: false, reason: 'insideWorkingCopy', message: '目的路径落在工作副本内，请选择工作副本之外的位置。' };
  }
  const destination = canonicalPath(paths.destinationPath);
  const directoryExists = (path: string): boolean => {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  };
  if (directoryExists(destination)) {
    return { ok: true, overwrite: true };
  }
  // 目的位置已存在但不是目录；SVN 只创建末级目录，上级目录必须已存在。
  if (existsSync(destination)) {
    return { ok: false, reason: 'destinationNotDirectory', message: '目的位置已存在同名文件，请换个目录名。' };
  }
  if (!directoryExists(dirname(destination))) {
    return { ok: false, reason: 'parentMissing', message: '目的位置的上级目录不存在。' };
  }
  return { ok: true, overwrite: false };
}

/** 源目录预检结果：子树里缺失的版本化文件，以及源目录自身是否未纳管。 */
export interface ExportSourceCheck {
  /** 本地缺失的版本化文件（相对源目录）。 */
  missing: string[];
  /** 源目录自身没有纳入版本控制（含被 svn:ignore 忽略的目录）。 */
  unversioned: boolean;
}

/**
 * 导出前的源目录预检，只跑一次 `svn status --xml --ignore-externals`。
 * `missing` 是源子树里本地缺失的版本化文件（相对源目录），外部定义不随导出，
 * 预检同样跳过。`unversioned` 表示源目录自身未纳管：路径拦截只判定源目录在
 * 某个工作副本内，副本里的未纳管目录要到这里才认出来。svn 对这样的目标只
 * 回显 `path="."` 一个条目，普通未纳管目录是 `item="unversioned"`，被
 * svn:ignore 忽略的目录是 `item="ignored"`（后者平时不输出，解析时要保留）。
 */
export async function checkExportSource(
  svnPath: string,
  sourcePath: string,
  options: RunStatusOptions,
): Promise<ExportSourceCheck> {
  const status = await runStatus(svnPath, '.', { ...options, cwd: sourcePath, ignoreExternals: true, keepIgnored: true });
  return {
    missing: status.entries.filter((entry) => entry.wcStatus === 'missing').map((entry) => entry.path),
    // path 为 `.` 的条目就是源目录自身。
    unversioned: status.entries.some(
      (entry) => (entry.path === '.' || entry.path === '')
        && (entry.wcStatus === 'unversioned' || entry.wcStatus === 'ignored'),
    ),
  };
}

export function buildExportArgs(paths: ExportPaths, overwrite: boolean): string[] {
  return [
    'export', '--non-interactive', '--ignore-externals', ...(overwrite ? ['--force'] : []), '--',
    escapePeg(paths.sourcePath), escapePeg(paths.destinationPath),
  ];
}

export type ExportFailureKind =
  /** 源子树里有本地缺失的文件，导出中途失败。 */
  | 'sourceIncomplete'
  /** 目的中是目录而源中是同名文件。 */
  | 'typeConflictDirectory'
  /** 目的中是文件而源中是同名目录。 */
  | 'typeConflictFile'
  /** 目的位置是文件。 */
  | 'destinationIsFile'
  /** 父目录不可写等权限问题。 */
  | 'permissionDenied'
  | 'other';

/** 按错误码归类导出失败。三类冲突与缺失都可能留下已写出的内容。 */
export function classifyExportFailure(text: string): ExportFailureKind {
  const codes = extractSvnErrorCodes(text);
  // E000002 是通用的 stat 失败码，只有消息是 Can't stat 时才归到源缺失。
  if (codes.includes('E000002') && /can't stat/i.test(text)) return 'sourceIncomplete';
  if (codes.includes('E000021')) return 'typeConflictDirectory';
  if (codes.includes('E000020')) return 'typeConflictFile';
  if (codes.includes('E000017')) return 'destinationIsFile';
  if (codes.includes('E000013')) return 'permissionDenied';
  return 'other';
}
