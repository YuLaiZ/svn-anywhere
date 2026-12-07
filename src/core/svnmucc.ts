/**
 * 定位 svnmucc：与 svn 配套安装的版本库写入工具，在一次事务内执行复制、删除
 * 等动作。core 模块，不依赖 vscode。
 *
 * svn 配置为裸命令名（在 PATH 里）时同样在 PATH 里找 svnmucc；配置为显式路径
 * 时先找该路径所在目录，再找其真实路径所在目录——Homebrew 的
 * /opt/homebrew/bin/svn 是指向 Cellar 的符号链接，两处都可能有 svnmucc。
 * 找不到（含同名路径不是普通文件）返回 undefined，由调用方提示缺少工具。
 */
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';

/**
 * 候选路径可执行且是普通文件才算找到。目录恒有可执行位，FIFO 等特殊文件
 * 也可能带可执行位，只看 X_OK 会把它们当成 svnmucc，直到真正执行才报错。
 * 符号链接跟随到它指向的文件（与下方按 realpath 找目录的口径一致）。
 */
function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function findSvnmuccPath(svnPath: string): string | undefined {
  const configured = svnPath.trim();
  if (configured === '' || (!configured.includes('/') && !configured.includes('\\'))) {
    for (const dir of (process.env.PATH ?? '').split(delimiter)) {
      const candidate = join(dir, 'svnmucc');
      if (dir !== '' && executable(candidate)) {
        return candidate;
      }
    }
    return undefined;
  }
  const directories = [dirname(configured)];
  try {
    directories.push(dirname(realpathSync(configured)));
  } catch {
    // 配置的 svn 本身不存在：svn 缺失由调用方报告，这里只找 svnmucc。
  }
  for (const dir of new Set(directories)) {
    const candidate = join(dir, 'svnmucc');
    if (executable(candidate)) {
      return candidate;
    }
  }
  return undefined;
}
