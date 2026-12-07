/**
 * 合并预览的输出解析、输入校验、命令参数与预览比较。core 模块，不依赖 vscode。
 *
 * `svn merge --dry-run` 没有 `--xml`，结果全部在 stdout；存在冲突时退出码仍是 0，
 * 只有命令级失败才非零。产品以目标目录为工作目录并把目标写成 `.`：merge 的
 * 工作副本目标不解析 peg，含 `@` 的路径原样传递即可，输出里的路径因此直接
 * 相对目标目录。
 *
 * 输出形态（实测）：
 * - 段头 `--- Merging rA through rB into '.':`、`--- Merging rN into '.':` 与对应的
 *   `--- Reverse-merging …`。端点是 SVN 实际采用的值而不是输入的字面值
 *   （`-r 3:5` 的段头是 r4 through r5，自动合并是从分支点到 peg）。
 * - 状态行是四个状态列加一个空格，其后是路径：第一列 A/D/U/R/G/C，只有属性
 *   变更时为空格；第二列 U/G/C 表示属性变更；第四列 C 表示树冲突。前三列
 *   全为空格的行只有第四列为 C（树冲突）才算状态行，其余缩进行不是。
 * - 跳过行有两种：`Skipped missing target: '<路径>'` 与
 *   `Skipped '<路径>' -- obstructed by unversioned node`。
 * - `Summary of conflicts:` 之后是缩进的计数行，只列出非零项。
 * - 反向合并作用在尚未合入过的目标上时输出完全为空，连段头都没有。
 * - 实际合并另有 `--- Recording mergeinfo …`、`--- Eliding mergeinfo …`、
 *   `Searching tree conflict details …` 与以回车符推进的 `Checking rN...` 进度行。
 */
import { urlWithPeg } from './svnCli';

export interface MergeSection {
  direction: 'forward' | 'reverse';
  /** 段头给出的起点修订；单修订时与 to 相同。 */
  from: number;
  to: number;
  /** 段头里的目标路径。 */
  target: string;
}

export interface MergePathChange {
  path: string;
  /** 第一列：内容动作；只有属性变更时为空串。 */
  content: 'A' | 'D' | 'U' | 'R' | 'G' | 'C' | '';
  /** 第二列：属性动作；没有属性变更时为空串。 */
  properties: 'U' | 'G' | 'C' | '';
  /** 第四列为 C：树冲突。 */
  treeConflict: boolean;
  /** 所属段的序号。 */
  section: number;
}

export interface MergeSkipped {
  path: string;
  reason: 'missing-target' | 'obstructed';
  section: number;
}

export interface MergeConflictSummary {
  text: number;
  property: number;
  tree: number;
  skipped: number;
}

export interface MergeOutput {
  sections: MergeSection[];
  /** 状态行，保持输出顺序。 */
  changes: MergePathChange[];
  /** 跳过行，保持输出顺序。 */
  skipped: MergeSkipped[];
  /** 出现 `Summary of conflicts:` 时的计数；未出现的项为 0。 */
  summary?: MergeConflictSummary;
  /** 只进可展开原始输出的行：合并记录的写入与吸收、树冲突进度等。 */
  raw: string[];
  /** 出现无法归类的行。 */
  unparsed: boolean;
}

const SECTION = /^--- (Merging|Reverse-merging) r(\d+)(?: through r(\d+))? into '(.*)':$/;
/** 前瞻限定状态行的三种形态：内容列非空、属性列非空，或前三列空而第四列为 C。 */
const STATE = /^(?=[ADURGC]| [UGC]| {3}C)([ADURGC ])([UGC ]) ([C ]) (.+)$/;
const SKIPPED_MISSING = /^Skipped missing target: '(.*)'$/;
const SKIPPED_OBSTRUCTED = /^Skipped '(.*)' -- obstructed by unversioned node$/;
const SUMMARY_ITEM = /^  (Text conflicts|Property conflicts|Tree conflicts|Skipped paths): (\d+)$/;
const SUMMARY_ONLY = /^Summary of conflicts:$/;
/** 只有实际执行才会出现的行，预览里没有；进原始输出但不标记为未解析。 */
const EXECUTION_ONLY = /^(--- Recording mergeinfo|--- Eliding mergeinfo|Searching tree conflict details)/;
const PROGRESS = /^Checking r\d+\.\.\.( done)?$/;

/** 以回车符推进的进度行与前一行挤在一起，按回车拆开。 */
function splitProgress(line: string): string[] {
  return line.split('\r');
}

export function parseMergeOutput(text: string): MergeOutput {
  const result: MergeOutput = { sections: [], changes: [], skipped: [], raw: [], unparsed: false };
  let inSummary = false;
  for (const physicalLine of text.split('\n')) {
    for (const line of splitProgress(physicalLine)) {
      if (line === '') {
        continue;
      }
      const summary = SUMMARY_ONLY.exec(line);
      if (summary) {
        inSummary = true;
        // 输出里可能再次出现摘要段头，已有的计数保留并继续累加。
        result.summary ??= { text: 0, property: 0, tree: 0, skipped: 0 };
        continue;
      }
      const item = SUMMARY_ITEM.exec(line);
      if (inSummary && item) {
        const count = Number(item[2]);
        const summaryCounts = result.summary!;
        if (item[1] === 'Text conflicts') summaryCounts.text += count;
        else if (item[1] === 'Property conflicts') summaryCounts.property += count;
        else if (item[1] === 'Tree conflicts') summaryCounts.tree += count;
        else summaryCounts.skipped += count;
        continue;
      }
      inSummary = false;

      const section = SECTION.exec(line);
      if (section) {
        const from = Number(section[2]);
        result.sections.push({
          direction: section[1] === 'Merging' ? 'forward' : 'reverse',
          from,
          to: Number(section[3] ?? section[2]),
          target: section[4],
        });
        continue;
      }
      const index = result.sections.length - 1;
      const state = STATE.exec(line);
      // 路径列全是空白的行（如连续空格）不是状态行，落回未解析分支显式暴露。
      if (state && state[4].trim() !== '') {
        result.changes.push({
          path: state[4],
          content: state[1].trim() as MergePathChange['content'],
          properties: state[2].trim() as MergePathChange['properties'],
          treeConflict: state[3] === 'C',
          section: index,
        });
        continue;
      }
      const missing = SKIPPED_MISSING.exec(line);
      const obstructed = missing ? null : SKIPPED_OBSTRUCTED.exec(line);
      if (missing || obstructed) {
        result.skipped.push({
          path: (missing ?? obstructed)![1],
          reason: missing ? 'missing-target' : 'obstructed',
          section: index,
        });
        continue;
      }
      result.raw.push(line);
      if (!EXECUTION_ONLY.test(line) && !PROGRESS.test(line)) {
        result.unparsed = true;
      }
    }
  }
  return result;
}

/**
 * 预览的结构签名：方向、各段范围、每条路径的动作与跳过、冲突计数，以及
 * 未解析标记与无法归类的原始行（按顺序）。只有实际执行才会出现的行（合并
 * 记录的写入与吸收、树冲突进度）与进度行不参与。
 */
export function mergeSignature(output: MergeOutput): string {
  return JSON.stringify({
    sections: output.sections,
    changes: output.changes,
    skipped: output.skipped,
    summary: output.summary ?? null,
    unparsed: output.unparsed,
    unknown: output.raw.filter((line) => !EXECUTION_ONLY.test(line) && !PROGRESS.test(line)),
  });
}

/** 两次预览是否在结构上一致；一致时旧确认仍然有效。 */
export function sameMergePreview(left: MergeOutput, right: MergeOutput): boolean {
  return mergeSignature(left) === mergeSignature(right);
}

export type MergeRequest =
  | { kind: 'auto' }
  /** 修订 N 之后到 M 的变更，不含 N；起始值大于结束值表示反向合并。 */
  | { kind: 'range'; start: number; end: number }
  | { kind: 'revision'; revision: number };

export type MergeInputResult =
  | { ok: true; request: MergeRequest }
  | { ok: false; message: string };

/**
 * 校验用户输入的范围或单修订。范围写法是 `N:M`，只接受正整数；起止值相等是
 * 空操作，按无效范围拒绝；起始值大于结束值是反向合并，照原样交给 SVN
 * （`-r 5:3`）。单修订只接受正整数，不提供负数。
 */
export function parseMergeInput(kind: 'range' | 'revision', text: string): MergeInputResult {
  const value = text.trim();
  if (kind === 'revision') {
    const revision = positiveInteger(value);
    return revision === undefined
      ? { ok: false, message: '修订号须是正整数' }
      : { ok: true, request: { kind, revision } };
  }
  const match = /^(\d+)\s*:\s*(\d+)$/.exec(value);
  if (!match) {
    return { ok: false, message: '范围须写成「起始:结束」，两个值都是正整数' };
  }
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (start === 0 || end === 0) {
    return { ok: false, message: '范围的两个值都必须是正整数' };
  }
  if (start === end) {
    return { ok: false, message: '起始值与结束值相同，没有可合并的修订' };
  }
  return { ok: true, request: { kind, start, end } };
}

function positiveInteger(value: string): number | undefined {
  if (!/^\d+$/.test(value)) return undefined;
  const number = Number(value);
  return number > 0 ? number : undefined;
}

/**
 * 从操作记录保存的范围参数还原合并方式：没有参数是自动合并，`-c R` 是单修订，
 * `-r N:M` 是范围（起止相同或含 0 视为无效）。还原不出时返回 undefined。
 */
export function mergeRequestFromArgs(rangeArgs: readonly string[]): MergeRequest | undefined {
  if (rangeArgs.length === 0) {
    return { kind: 'auto' };
  }
  if (rangeArgs.length !== 2) {
    return undefined;
  }
  if (rangeArgs[0] === '-c') {
    const revision = positiveInteger(rangeArgs[1]);
    return revision === undefined ? undefined : { kind: 'revision', revision };
  }
  if (rangeArgs[0] === '-r') {
    const parsed = parseMergeInput('range', rangeArgs[1]);
    return parsed.ok && parsed.request.kind === 'range' ? parsed.request : undefined;
  }
  return undefined;
}

/** 是否反向合并：范围的起始值大于结束值。 */
export function isReverseMerge(request: MergeRequest): boolean {
  return request.kind === 'range' && request.start > request.end;
}

/**
 * 合并命令参数。源 URL 经 urlWithPeg 固定 peg；工作副本目标固定写成 `.`，
 * 调用方以目标目录为工作目录。不带 `--ignore-externals`：merge 不接受该选项，
 * 合并不处理外部定义。
 */
export function buildMergeArgs(request: MergeRequest, sourceUrl: string, pegRevision: number, dryRun: boolean): string[] {
  const selection = request.kind === 'range'
    ? ['-r', `${request.start}:${request.end}`]
    : request.kind === 'revision' ? ['-c', String(request.revision)] : [];
  return [
    'merge', ...(dryRun ? ['--dry-run'] : []), '--non-interactive', ...selection, '--',
    urlWithPeg(sourceUrl, pegRevision), '.',
  ];
}

/** 展示用：段头给出的范围（`r4–r5` 或 `r4`），自动合并没有输入范围。 */
export function describeSectionRange(section: MergeSection): string {
  return section.from === section.to ? `r${section.to}` : `r${section.from}–r${section.to}`;
}

/**
 * 合并产生的冲突交给冲突面板时携带的展示上下文：来源 URL、用户选择的合并
 * 方式与输出的各段范围。只用于面板顶部展示，冲突集合仍由冲突面板自行扫描。
 */
export interface MergeConflictContext {
  /** 合并来源 URL（不含 peg）。 */
  sourceUrl: string;
  request: MergeRequest;
  sections: MergeSection[];
}

/** 冲突面板收到的外部上下文形状校验（未知形状一律拒绝，不猜测）。 */
export function isMergeConflictContext(value: unknown): value is MergeConflictContext {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.sourceUrl !== 'string' || record.sourceUrl === '' || !Array.isArray(record.sections)) {
    return false;
  }
  for (const section of record.sections) {
    if (typeof section !== 'object' || section === null) {
      return false;
    }
    const item = section as Record<string, unknown>;
    // 段头方向决定端点次序：正向段 from <= to；反向段撤销已合入的修订，
    // from 取段头首个修订、to 取末个修订，要求 from >= to。
    const ordered = item.direction === 'forward'
      ? (item.from as number) <= (item.to as number)
      : item.direction === 'reverse' && (item.from as number) >= (item.to as number);
    if ((item.direction !== 'forward' && item.direction !== 'reverse')
      || !isRevision(item.from) || !isRevision(item.to)
      || !ordered
      || typeof item.target !== 'string') {
      return false;
    }
  }
  return isMergeRequest(record.request);
}

function isRevision(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function isMergeRequest(value: unknown): value is MergeRequest {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const request = value as Record<string, unknown>;
  if (request.kind === 'auto') {
    return true;
  }
  if (request.kind === 'revision') {
    return isRevision(request.revision);
  }
  return request.kind === 'range' && isRevision(request.start) && isRevision(request.end)
    && request.start !== request.end;
}
