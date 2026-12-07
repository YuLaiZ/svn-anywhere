/**
 * SVN 文件锁的读取与写入。core 模块，不依赖 vscode。
 *
 * - 目录直属文件列表：`svn info --xml --depth files -- <目录>`。该输出带每个
 *   文件的真实 URL、`wc-info/schedule` 与本副本记录的锁令牌（entry/lock/token），
 *   不含未纳管文件与子目录。未提交新增（schedule=add）条目的 `revision` 属性
 *   是本地化提示文本而不是数字，解析不读取 revision 判断状态。
 * - 本地锁：`svn info --xml -- <路径>` 的 `entry/lock`；远端锁：
 *   `svn info --xml -- <URL>@`（补空 peg，URL 字面含 @ 时不被当节点名截断）。
 *   本地与远端的锁 XML 形态一致：token/owner/comment/created。
 *   计划删除（schedule=delete）的节点是例外：`svn info --xml` 对它不再回显
 *   lock 元素，而本副本仍持有令牌；这类节点的令牌改由 `svn status --xml`
 *   的 `entry/wc-status/lock` 补读（只在该节点确实计划删除时多读一次）。
 * - 写入：`svn lock` / `svn unlock`，目标路径经 escapePeg 并置于 `--` 之后；
 *   加锁备注经私有临时文件传入（`--file`），空备注不传。失败归类按输出文本
 *   中的警告码（W160042/W160035/W160039/W160040）与错误码（E155008/E155010/
 *   E155009）判定——既有的错误码提取函数只认 E 开头，这里直接匹配文本。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import { run, runWithAuthRetry, type RunOptions, type RunResult } from './svnCli';
import { classifyAuthFailure } from './errors';
import { escapePeg } from './workspace';

/** 一把锁的展示字段（本地与远端 XML 形态一致）。 */
export interface SvnLockInfo {
  token: string;
  owner?: string;
  comment?: string;
  created?: string;
}

/** 目录入口的一个直属文件条目（SVN 回显形态，路径未经归一化）。 */
export interface DirectoryFileEntry {
  /** SVN 回显的 path 属性（相对传入目录的名字，含单引号等由 XML 解码还原）。 */
  path: string;
  /** 该文件在仓库中的真实 URL（编码形态）。 */
  url: string;
  kind: string;
  /** 工作副本计划状态：normal / add / delete / replace。 */
  schedule: string;
  /** 本副本记录的锁令牌（entry/lock/token）；没有则 undefined。 */
  localToken?: string;
}

export type DirectoryFilesResult =
  | { status: 'ok'; entries: DirectoryFileEntry[] }
  | { status: 'error'; message: string };

export type LocalLockResult =
  | { status: 'ok'; url: string; schedule: string; lock?: SvnLockInfo }
  | { status: 'error'; message: string };

/** 令牌补读（`svn status --xml`）的结果。 */
type StatusLockResult =
  | { status: 'ok'; lock?: SvnLockInfo }
  | { status: 'error'; message: string };

/** svn info 不回显锁的工作副本计划状态（令牌只保留在 svn status 里）。 */
function hidesLockInInfo(schedule: string): boolean {
  return schedule === 'delete' || schedule === 'replace';
}

/**
 * 远端锁读取结果：节点不存在（W170000 / E160013）返回 missing 而不是抛错，
 * 调用方据此呈现「目标已不存在」；其余失败原样归类为 error。
 */
export type RemoteLockResult =
  | { status: 'ok'; lock?: SvnLockInfo }
  | { status: 'missing' }
  | { status: 'error'; message: string };

/* ------------------------------ XML 解析 ------------------------------ */

const lockParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  trimValues: false,
  htmlEntities: true,
  parseTagValue: false,
  parseAttributeValue: false,
  isArray: (name) => name === 'entry',
});

interface ParsedInfoEntry {
  path?: string;
  kind?: string;
  url?: string;
  'wc-info'?: { schedule?: string };
  lock?: { token?: string; owner?: string; comment?: string; created?: string };
}

function parseInfoEntries(xml: string): ParsedInfoEntry[] {
  if (xml.trim() === '') {
    return [];
  }
  try {
    const parsed = lockParser.parse(xml) as { info?: { entry?: ParsedInfoEntry | ParsedInfoEntry[] } };
    const entry = parsed.info?.entry;
    if (entry === undefined) {
      return [];
    }
    return Array.isArray(entry) ? entry : [entry];
  } catch {
    return [];
  }
}

/** lock 元素 → SvnLockInfo；token 缺失视为没有锁。 */
function lockOf(raw: ParsedInfoEntry['lock']): SvnLockInfo | undefined {
  const token = typeof raw?.token === 'string' ? raw.token : undefined;
  if (!token) {
    return undefined;
  }
  return {
    token,
    owner: typeof raw?.owner === 'string' ? raw.owner : undefined,
    comment: typeof raw?.comment === 'string' ? raw.comment : undefined,
    created: typeof raw?.created === 'string' ? raw.created : undefined,
  };
}

/** 解析 `svn info --xml --depth files` 的直属文件条目（跳过目录自身）。 */
export function parseDirectoryFilesXml(xml: string): DirectoryFileEntry[] {
  return parseInfoEntries(xml)
    .filter((entry) => entry.kind === 'file')
    .map((entry) => ({
      path: entry.path ?? '',
      url: entry.url ?? '',
      kind: 'file',
      schedule: entry['wc-info']?.schedule ?? 'normal',
      localToken: lockOf(entry.lock)?.token,
    }))
    .filter((entry) => entry.path !== '');
}

/** 单个目标的 `svn info --xml` 解析结果：url、lock 与工作副本计划状态。 */
export interface LocalLockParse {
  url: string;
  lock?: SvnLockInfo;
  /** 工作副本计划状态（wc-info/schedule）；输出里没有时为 normal。 */
  schedule: string;
}

/** 解析单个目标的 `svn info --xml`：取第一个 entry 的 url、lock 与计划状态。 */
export function parseLocalLockXml(xml: string): LocalLockParse {
  const entry = parseInfoEntries(xml)[0];
  return {
    url: entry?.url ?? '',
    lock: lockOf(entry?.lock),
    schedule: entry?.['wc-info']?.schedule ?? 'normal',
  };
}

interface StatusEntry {
  'wc-status'?: ParsedInfoEntry['lock'] & { lock?: ParsedInfoEntry['lock'] };
}

/** 解析单个目标的 `svn status --xml`：取第一个 entry 的 wc-status/lock。 */
export function parseStatusLockXml(xml: string): SvnLockInfo | undefined {
  if (xml.trim() === '') {
    return undefined;
  }
  try {
    const parsed = lockParser.parse(xml) as {
      status?: { target?: { entry?: StatusEntry | StatusEntry[] } };
    };
    const entry = parsed.status?.target?.entry;
    const first = Array.isArray(entry) ? entry[0] : entry;
    return lockOf(first?.['wc-status']?.lock);
  } catch {
    return undefined;
  }
}

/* ------------------------------ 读取 ------------------------------ */

/**
 * 剥掉回显路径开头的目录前缀：path 属性回显的是相对 cwd 的路径
 * （传 'trunk' 时文件回显 'trunk/a.txt'，传 '.' 时回显 'a.txt'）。
 * 传入目录自身可能带 peg 转义的尾部 @ 或 './' 前缀（回显会去掉它们），
 * 依次尝试各候选前缀，都不匹配时原样返回。
 */
function stripDirPrefix(path: string, dir: string): string {
  const escaped = escapePeg(dir);
  const withoutAt = escaped !== dir && escaped.endsWith('@') ? escaped.slice(0, -1) : escaped;
  const candidates = [`${withoutAt}/`, `${escaped}/`, `${dir}/`];
  for (const prefix of candidates) {
    if (path.startsWith(prefix)) {
      return path.slice(prefix.length);
    }
  }
  return path;
}

/** 列出目录的直属文件（以工作副本根为工作目录、传相对路径）。 */
export async function readDirectoryFiles(
  svnPath: string,
  dir: string,
  options: RunOptions,
): Promise<DirectoryFilesResult> {
  const result = await run(svnPath, ['info', '--xml', '--non-interactive', '--depth', 'files', '--', escapePeg(dir)], options);
  if (result.exitCode !== 0) {
    return { status: 'error', message: result.stderr.trim() || `svn info 退出码 ${result.exitCode}` };
  }
  const entries = parseDirectoryFilesXml(result.stdout);
  for (const entry of entries) {
    entry.path = stripDirPrefix(entry.path, dir);
  }
  // 计划删除/计划替换的条目：svn info 不回显锁，令牌逐个从 svn status 补读；
  // 单个条目补读失败按没有令牌呈现，不改变整个列表的读取结果。
  for (const entry of entries) {
    if (hidesLockInInfo(entry.schedule) && entry.localToken === undefined) {
      const status = await readStatusLock(svnPath, `${dir}/${entry.path}`, options);
      entry.localToken = status.status === 'ok' ? status.lock?.token : undefined;
    }
  }
  return { status: 'ok', entries };
}

/**
 * 计划删除/计划替换节点在本地记录的锁令牌（`svn status --xml` 的
 * wc-status/lock）；命令失败归类为 error，由调用方决定是否吞掉。
 */
async function readStatusLock(svnPath: string, path: string, options: RunOptions): Promise<StatusLockResult> {
  const result = await run(svnPath, ['status', '--xml', '--non-interactive', '--', escapePeg(path)], options);
  if (result.exitCode !== 0) {
    return { status: 'error', message: result.stderr.trim() || `svn status 退出码 ${result.exitCode}` };
  }
  return { status: 'ok', lock: parseStatusLockXml(result.stdout) };
}

/** 读取本地路径的 URL 与本地锁令牌。 */
export async function readLocalLock(
  svnPath: string,
  path: string,
  options: RunOptions,
): Promise<LocalLockResult> {
  const result = await run(svnPath, ['info', '--xml', '--non-interactive', '--', escapePeg(path)], options);
  if (result.exitCode !== 0) {
    return { status: 'error', message: result.stderr.trim() || `svn info 退出码 ${result.exitCode}` };
  }
  const parsed = parseLocalLockXml(result.stdout);
  let lock = parsed.lock;
  // 计划删除/计划替换的节点：svn info 不回显锁，令牌改从 svn status 补读。
  if (hidesLockInInfo(parsed.schedule) && lock === undefined) {
    const status = await readStatusLock(svnPath, path, options);
    // 单目标读取补读失败时不能当成「没有令牌」：按读取失败返回。
    if (status.status !== 'ok') {
      return status;
    }
    lock = status.lock;
  }
  return { status: 'ok', url: parsed.url, schedule: parsed.schedule, lock };
}

/** 远端节点不存在的警告/错误码（file:// 与 http 下的形态都归入 missing）。 */
const REMOTE_MISSING_CODES = new Set(['W170000', 'E160013']);

/** 读取远端 URL 的锁；节点不存在返回 missing，其余失败归类 error。 */
export async function readRemoteLock(
  svnPath: string,
  url: string,
  options: RunOptions,
): Promise<RemoteLockResult> {
  // 远端读取经带凭据补录的执行；失败按输出归类，不抛错。
  const result = await runWithAuthRetry(svnPath, ['info', '--xml', '--non-interactive', '--', `${url}@`], options);
  if (result.exitCode !== 0) {
    const output = `${result.stderr}\n${result.stdout}`;
    if ([...REMOTE_MISSING_CODES].some((code) => output.includes(code))) {
      return { status: 'missing' };
    }
    return { status: 'error', message: result.stderr.trim() || `svn info 退出码 ${result.exitCode}` };
  }
  return { status: 'ok', lock: parseLocalLockXml(result.stdout).lock };
}

/* ------------------------------ 写入 ------------------------------ */

export type LockAction = 'lock' | 'unlock';

export interface LockWriteOptions {
  /** 夺锁（lock --force）或强制解锁（unlock --force）。 */
  force?: boolean;
  /** 加锁备注（仅 lock）；经私有临时文件传入，空串不传。 */
  comment?: string;
  /** 备注临时文件路径（测试断言参数形态用；生产路径由 writeNodeLock 生成）。 */
  commentFile?: string;
}

/**
 * 锁命令参数形态：动作在前，固定带 `--non-interactive`（遇到证书或认证交互
 * 时立即失败而不是挂起），备注与 force 在 `--` 之前，目标经 escapePeg。
 */
export function buildLockArgs(
  action: LockAction,
  path: string,
  { force, commentFile }: LockWriteOptions = {},
): string[] {
  const args: string[] = [action, '--non-interactive'];
  if (action === 'lock' && commentFile !== undefined) {
    args.push('--file', commentFile);
  }
  if (force) {
    args.push('--force');
  }
  args.push('--', escapePeg(path));
  return args;
}

/**
 * 写入一次锁动作，返回退出码与输出（非零退出码由调用方按回读结果结算）。
 * 加锁备注写入私有临时文件（目录 0700、文件 0600），命令结束后删除；
 * 空备注不传备注文件。
 */
export async function writeNodeLock(
  svnPath: string,
  action: LockAction,
  path: string,
  { force, comment }: LockWriteOptions,
  options: RunOptions,
): Promise<RunResult> {
  const effective: LockWriteOptions = { force };
  if (action === 'lock' && comment !== undefined && comment !== '') {
    const dir = mkdtempSync(join(tmpdir(), 'svn-anywhere-lock-comment-'));
    try {
      const commentFile = join(dir, 'comment');
      writeFileSync(commentFile, comment, { mode: 0o600 });
      // 锁写命令访问远端：经带凭据补录的执行，没有凭据缓存时认证失败会弹补录。
      return await runWithAuthRetry(svnPath, buildLockArgs(action, path, { force, commentFile }), options);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return runWithAuthRetry(svnPath, buildLockArgs(action, path, effective), options);
}

/* ------------------------------ 失败归类 ------------------------------ */

/** 锁写命令失败的归类。 */
export type LockFailureKind =
  | 'staleBase'
  | 'alreadyLocked'
  | 'notAuthorized'
  | 'tokenReplaced'
  | 'invalidTarget'
  | 'missingNode'
  | 'other';

export interface LockFailure {
  kind: LockFailureKind;
  /** alreadyLocked 时从消息里取出的持有人。 */
  owner?: string;
}

/** W160035 的消息形态：Path '…' is already locked by user '…' in filesystem '…'。 */
const ALREADY_LOCKED_OWNER = /is already locked by user '([^']*)'/;

/**
 * 按输出文本归类锁写命令失败（警告码与错误码一起匹配）。
 * 无权限一类需要目标 URL 的 scheme 才能细分：svn:// 下只读账号的锁操作
 * 只有 `E170001: Authorization failed` 一行，同一个码也表示取不到凭据。
 */
export function classifyLockFailure(text: string, scheme?: string): LockFailure {
  if (/\bW160042\b/.test(text)) {
    return { kind: 'staleBase' };
  }
  if (/\bW160035\b/.test(text)) {
    const owner = ALREADY_LOCKED_OWNER.exec(text)?.[1];
    return { kind: 'alreadyLocked', owner };
  }
  if (/\bW160039\b/.test(text) || classifyAuthFailure(text, scheme) === 'permission') {
    return { kind: 'notAuthorized' };
  }
  if (/\bW160040\b/.test(text)) {
    return { kind: 'tokenReplaced' };
  }
  if (/\bE155008\b/.test(text) || /\bE155010\b/.test(text)) {
    return { kind: 'invalidTarget' };
  }
  if (/\bE155009\b/.test(text)) {
    return { kind: 'missingNode' };
  }
  return { kind: 'other' };
}
