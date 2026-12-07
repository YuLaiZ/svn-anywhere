/**
 * 节点属性的读取与写回。core 模块，不依赖 vscode。
 *
 * - 读取用 `svn proplist --xml --verbose --depth empty`：以工作副本根为工作目录、
 *   传相对路径，输出经严格单目标解析（parsePropertyTargetXml）。退出码非零、
 *   目标多于一个或 XML 不完整都算读取错误——目标里有未纳管节点时退出码为 1，
 *   而 stdout 的 XML 仍然完整，所以先看退出码。
 * - 写回：设置用 `propset <名称> --file <值文件>`，值经私有临时文件传入，字节
 *   原样保存；删除用 `propdel <名称>`。`svn:needs-lock` 与 `svn:executable`
 *   不论写入什么都存为 `*`，开启即写入 `*`，关闭即删除。
 * - 换行：发给面板的文本把 `\r\n` 与 `\r` 归一为 `\n`；回传文本与归一后的
 *   原值相同时不写回，不同时按原值的换行风格还原。新增属性一律使用 `\n`。
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parsePropertyTargetXml,
  type PropertyListEntry as PropertyEntry,
  type PropertyListTarget as PropertyTarget,
} from './conflict';
import { run, type RunOptions, type RunResult } from './svnCli';
import { escapePeg } from './workspace';

/** 命令回显钩子（结构同 nodeIdentity 的 CommandLog，不互相导入）。 */
type CommandLog = (
  args: string[],
  cwd: string | undefined,
) => ((exitCode: number) => void) | undefined;

/** onLog 返回的退出记录器优先于外层 onExit。 */
function loggedRunOptions(runOptions: RunOptions, exitLog?: (exitCode: number) => void): RunOptions {
  return exitLog ? { ...runOptions, onExit: exitLog } : runOptions;
}

/** 以开关表达的两个属性：SVN 把任何写入的值都存为 `*`。 */
export const TOGGLE_PROPERTIES: ReadonlySet<string> = new Set(['svn:needs-lock', 'svn:executable']);
export const TOGGLE_VALUE: Buffer = Buffer.from('*', 'utf8');

export type { PropertyEntry, PropertyTarget };

export type PropertyReadResult =
  | { status: 'ok'; /** undefined 表示目标没有任何属性。 */ target: PropertyTarget | undefined }
  | { status: 'error'; message: string };

/** 属性值的摘要与字节数，写入操作记录供恢复时比较。 */
export function propertyDigest(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

/** 面板可编辑的文本；二进制值不可编辑，返回 undefined。 */
export function propertyText(entry: PropertyEntry): string | undefined {
  if (entry.binary) return undefined;
  return entry.value.toString('utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * 面板回传的文本转回字节。original 是读取到的原值：原值以 CRLF 换行时把 `\n`
 * 还原为 `\r\n`，只有孤立回车时还原为 `\r`；没有原值或原值是二进制时保留 `\n`。
 */
export function propertyBytes(text: string, original?: PropertyEntry): Buffer {
  const source = original !== undefined && !original.binary ? original.value.toString('utf8') : '';
  if (source.includes('\r\n')) return Buffer.from(text.replace(/\n/g, '\r\n'), 'utf8');
  if (source.includes('\r')) return Buffer.from(text.replace(/\n/g, '\r'), 'utf8');
  return Buffer.from(text, 'utf8');
}

/** 是否为以开关表达的属性。 */
export function isToggleProperty(name: string): boolean {
  return TOGGLE_PROPERTIES.has(name);
}

export function buildPropertyReadArgs(target: string): string[] {
  return ['proplist', '--xml', '--verbose', '--depth', 'empty', '--', escapePeg(target)];
}

/**
 * SVN 回显的 target 路径：传给它的参数去掉开头的 `./` 与为 peg 追加的末尾 `@`。
 * 其余形态（相对或绝对、`..` 段、符号链接）原样保留。
 */
function proplistEcho(path: string): string {
  const escaped = escapePeg(path);
  const withoutDot = escaped.startsWith('./') ? escaped.slice(2) : escaped;
  return escaped !== path && withoutDot.endsWith('@') ? withoutDot.slice(0, -1) : withoutDot;
}

/**
 * 读取一个节点的全部属性。options 应给出工作副本根作为 cwd，target 传相对
 * 路径；SVN 回显的 target 路径与请求目标不一致也算读取错误。options.onLog
 * 在命令执行前收到真实 args（宿主用于把命令行回显到输出频道）。
 */
export async function readNodeProperties(
  svnPath: string,
  target: string,
  options: RunOptions & { onLog?: CommandLog },
): Promise<PropertyReadResult> {
  const { onLog, ...runOptions } = options;
  const args = buildPropertyReadArgs(target);
  const result = await run(svnPath, args, loggedRunOptions(runOptions, onLog?.(args, runOptions.cwd)));
  if (result.exitCode !== 0) {
    return { status: 'error', message: result.stderr.trim() || `svn proplist 退出码 ${result.exitCode}` };
  }
  let targetInfo: PropertyTarget | undefined;
  try {
    targetInfo = parsePropertyTargetXml(result.stdout);
  } catch (error) {
    return { status: 'error', message: (error as Error).message };
  }
  if (targetInfo && targetInfo.path !== proplistEcho(target)) {
    return { status: 'error', message: `属性列表对应的是另一个节点（${targetInfo.path}）` };
  }
  return { status: 'ok', target: targetInfo };
}

export type PropertyWrite =
  | { action: 'set'; name: string; value: Buffer }
  | { action: 'del'; name: string };

export function buildPropertyWriteArgs(write: PropertyWrite, target: string, valueFile?: string): string[] {
  return write.action === 'del'
    ? ['propdel', write.name, '--', escapePeg(target)]
    : ['propset', write.name, '--file', valueFile ?? '', '--', escapePeg(target)];
}

/**
 * 写回一个属性，返回退出码与输出（非零退出码由调用方按回读结果结算）。
 * 设置时值写入私有临时文件（目录 0700、文件 0600），命令结束后删除。
 * options.onLog 在命令执行前收到真实 args——删除路径不带值文件、设置路径
 * 带真实值文件路径（宿主用于把命令行回显到输出频道）。
 */
export async function writeNodeProperty(
  svnPath: string,
  write: PropertyWrite,
  target: string,
  options: RunOptions & { onLog?: CommandLog },
): Promise<RunResult> {
  const { onLog, ...runOptions } = options;
  if (write.action === 'del') {
    const args = buildPropertyWriteArgs(write, target);
    return run(svnPath, args, loggedRunOptions(runOptions, onLog?.(args, runOptions.cwd)));
  }
  const dir = mkdtempSync(join(tmpdir(), 'svn-anywhere-property-'));
  try {
    const valueFile = join(dir, 'value');
    writeFileSync(valueFile, write.value, { mode: 0o600 });
    const args = buildPropertyWriteArgs(write, target, valueFile);
    return await run(svnPath, args, loggedRunOptions(runOptions, onLog?.(args, runOptions.cwd)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
