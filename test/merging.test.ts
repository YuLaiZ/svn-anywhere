/**
 * 合并预览的输出解析、输入校验、命令参数与预览比较。解析样例沿用真实
 * `svn merge` 输出的形态；真实 svn 用例在本地实验仓库上核对解析结果与命令形态。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import {
  buildMergeArgs,
  describeSectionRange,
  isMergeConflictContext,
  isReverseMerge,
  mergeRequestFromArgs,
  mergeSignature,
  parseMergeInput,
  parseMergeOutput,
  sameMergePreview,
} from '../src/core/merging';
import { run } from '../src/core/svnCli';
import { createSvnLab, writeFile, type SvnLab } from './helpers';

const AUTO_DRY = [
  "--- Merging r2 through r7 into '.':",
  'U    a.txt',
  'U    b@3.txt',
  'C    conflict.txt',
  'U    keep.txt',
  'A    new.txt',
  "U    quo'te.txt",
  'U    sp ace.txt',
  'U    sub/s.txt',
  ' U   sub',
  'U    中文 目录/n.txt',
  'D    del.txt',
  ' U   .',
  'Summary of conflicts:',
  '  Text conflicts: 1',
  '',
].join('\n');

const REAL_WITH_PROGRESS = [
  "--- Merging r6 into '.':",
  '   C del.txt',
  'C    conflict.txt',
  "--- Recording mergeinfo for merge of r6 into '.':",
  ' U   .',
  "Searching tree conflict details for 'del.txt' in repository:\rChecking r6...\rChecking r6... done",
  'Summary of conflicts:',
  '  Text conflicts: 1',
  '  Tree conflicts: 1',
  '',
].join('\n');

describe('合并输出的解析', () => {
  it('自动合并：单段、四列状态行、只有属性变更的行、冲突汇总', () => {
    const output = parseMergeOutput(AUTO_DRY);
    expect(output.sections).toEqual([{ direction: 'forward', from: 2, to: 7, target: '.' }]);
    expect(output.changes).toHaveLength(12);
    expect(output.changes.map((change) => [change.path, change.content, change.properties, change.treeConflict])).toEqual([
      ['a.txt', 'U', '', false],
      ['b@3.txt', 'U', '', false],
      ['conflict.txt', 'C', '', false],
      ['keep.txt', 'U', '', false],
      ['new.txt', 'A', '', false],
      ["quo'te.txt", 'U', '', false],
      ['sp ace.txt', 'U', '', false],
      ['sub/s.txt', 'U', '', false],
      ['sub', '', 'U', false],
      ['中文 目录/n.txt', 'U', '', false],
      ['del.txt', 'D', '', false],
      ['.', '', 'U', false],
    ]);
    expect(output.summary).toEqual({ text: 1, property: 0, tree: 0, skipped: 0 });
    expect(output.skipped).toEqual([]);
    expect(output.raw).toEqual([]);
    expect(output.unparsed).toBe(false);
  });

  it('段头给出的是 SVN 实际采用的端点，单修订与反向各自成段', () => {
    expect(parseMergeOutput("--- Merging r4 through r5 into '.':\nU    b@3.txt\n").sections)
      .toEqual([{ direction: 'forward', from: 4, to: 5, target: '.' }]);
    expect(parseMergeOutput("--- Merging r4 into '.':\nU    b@3.txt\n").sections)
      .toEqual([{ direction: 'forward', from: 4, to: 4, target: '.' }]);
    expect(parseMergeOutput("--- Reverse-merging r4 into '.':\nG    sub/s.txt\n").sections)
      .toEqual([{ direction: 'reverse', from: 4, to: 4, target: '.' }]);
    expect(describeSectionRange({ direction: 'forward', from: 4, to: 5, target: '.' })).toBe('r4–r5');
    expect(describeSectionRange({ direction: 'reverse', from: 4, to: 4, target: '.' })).toBe('r4');
  });

  it('反向范围段：解析给出 reverse 与 from > to，冲突上下文校验放行该解析结果', () => {
    const output = parseMergeOutput("--- Reverse-merging r7 through r5 into '.':\nU    a.txt\n");
    expect(output.sections).toEqual([{ direction: 'reverse', from: 7, to: 5, target: '.' }]);
    expect(isMergeConflictContext({
      sourceUrl: 'http://h/svn/branches/dev',
      request: { kind: 'auto' },
      sections: output.sections,
    })).toBe(true);
  });

  it('属性冲突落在第二列，树冲突落在第四列', () => {
    const property = parseMergeOutput("--- Merging r3 into '.':\nU    a.txt\n C   .\nSummary of conflicts:\n  Property conflicts: 1\n");
    expect(property.changes[1]).toEqual({ path: '.', content: '', properties: 'C', treeConflict: false, section: 0 });
    expect(property.summary).toEqual({ text: 0, property: 1, tree: 0, skipped: 0 });

    const tree = parseMergeOutput("--- Merging r6 into '.':\n   C del.txt\nC    conflict.txt\nSummary of conflicts:\n  Text conflicts: 1\n  Tree conflicts: 1\n");
    expect(tree.changes[0]).toEqual({ path: 'del.txt', content: '', properties: '', treeConflict: true, section: 0 });
    expect(tree.summary).toEqual({ text: 1, property: 0, tree: 1, skipped: 0 });
  });

  it('跳过行有两种形态并计入汇总', () => {
    const missing = parseMergeOutput("--- Merging r4 into '.':\nU    a.txt\nSkipped missing target: 'sub/s.txt'\nSummary of conflicts:\n  Skipped paths: 1\n");
    expect(missing.skipped).toEqual([{ path: 'sub/s.txt', reason: 'missing-target', section: 0 }]);
    expect(missing.summary?.skipped).toBe(1);

    const obstructed = parseMergeOutput("--- Merging r3 into '.':\nU    a.txt\nSkipped 'new.txt' -- obstructed by unversioned node\n U   .\n");
    expect(obstructed.skipped).toEqual([{ path: 'new.txt', reason: 'obstructed', section: 0 }]);
    expect(obstructed.unparsed).toBe(false);
  });

  it('多段输出时每条路径归入所在的段', () => {
    const output = parseMergeOutput("--- Merging r3 into '.':\nU    a.txt\n--- Merging r5 into 'sub':\nU    s.txt\n");
    expect(output.sections).toHaveLength(2);
    expect(output.changes.map((change) => change.section)).toEqual([0, 1]);
  });

  it('实际执行才有的合并记录与进度行只进原始输出，不算未解析', () => {
    const output = parseMergeOutput(REAL_WITH_PROGRESS);
    expect(output.raw).toEqual([
      "--- Recording mergeinfo for merge of r6 into '.':",
      "Searching tree conflict details for 'del.txt' in repository:",
      'Checking r6...',
      'Checking r6... done',
    ]);
    expect(output.unparsed).toBe(false);
    // 合并记录写入后的 ` U   .` 也是状态行，照常归入第一段。
    expect(output.changes.map((change) => [change.content, change.properties, change.treeConflict, change.path]))
      .toEqual([['', '', true, 'del.txt'], ['C', '', false, 'conflict.txt'], ['', 'U', false, '.']]);

    const reverse = parseMergeOutput("--- Reverse-merging r4 into '.':\nU    a.txt\n--- Recording mergeinfo for reverse merge of r4 into '.':\n G   .\n--- Eliding mergeinfo from '.':\n U   .\n");
    expect(reverse.raw).toEqual(["--- Recording mergeinfo for reverse merge of r4 into '.':", "--- Eliding mergeinfo from '.':"]);
    expect(reverse.unparsed).toBe(false);
    expect(reverse.changes.map((change) => [change.content, change.properties])).toEqual([['U', ''], ['', 'G'], ['', 'U']]);
  });

  it('全空白行不是状态行，进原始输出并标记为未解析', () => {
    const output = parseMergeOutput("--- Merging r3 into '.':\n      \n");
    expect(output.changes).toEqual([]);
    expect(output.raw).toEqual(['      ']);
    expect(output.unparsed).toBe(true);
  });

  it('前四列全是空格的缩进行不是状态行；树冲突行与只有属性变更的行照常解析', () => {
    const output = parseMergeOutput([
      "--- Merging r3 into '.':",
      '     some indented line',
      '   C dir',
      ' U   file',
      'U    file',
      '',
    ].join('\n'));
    expect(output.changes).toEqual([
      { path: 'dir', content: '', properties: '', treeConflict: true, section: 0 },
      { path: 'file', content: '', properties: 'U', treeConflict: false, section: 0 },
      { path: 'file', content: 'U', properties: '', treeConflict: false, section: 0 },
    ]);
    expect(output.raw).toEqual(['     some indented line']);
    expect(output.unparsed).toBe(true);
  });

  it('再次出现冲突摘要时累加计数，不重置前段累计', () => {
    const output = parseMergeOutput("--- Merging r3 into '.':\nC    a.txt\nSummary of conflicts:\n  Text conflicts: 1\n--- Merging r5 into 'sub':\nC    s.txt\nSummary of conflicts:\n  Text conflicts: 1\n");
    expect(output.summary).toEqual({ text: 2, property: 0, tree: 0, skipped: 0 });
  });

  it('输出完全为空（反向合并且没有可撤销的变更）与无法归类的行', () => {
    expect(parseMergeOutput('')).toEqual({ sections: [], changes: [], skipped: [], raw: [], unparsed: false });
    const unknown = parseMergeOutput("--- Merging r3 into '.':\nsome unforeseen line\n");
    expect(unknown.raw).toEqual(['some unforeseen line']);
    expect(unknown.unparsed).toBe(true);
  });
});

describe('预览结构比较', () => {
  it('原始文本不同但结构一致时视为相同；动作、方向、范围、冲突计数任一不同即不同', () => {
    const base = parseMergeOutput("--- Merging r3 into '.':\nU    a.txt\nC    b.txt\nSummary of conflicts:\n  Text conflicts: 1\n");
    const sameWithRaw = parseMergeOutput("--- Merging r3 into '.':\nU    a.txt\nC    b.txt\nSummary of conflicts:\n  Text conflicts: 1\n--- Recording mergeinfo for merge of r3 into '.':\n");
    expect(sameMergePreview(base, sameWithRaw)).toBe(true);
    expect(mergeSignature(base)).toBe(mergeSignature(sameWithRaw));

    expect(sameMergePreview(base, parseMergeOutput("--- Merging r3 into '.':\nU    a.txt\nG    b.txt\n"))).toBe(false);
    expect(sameMergePreview(base, parseMergeOutput("--- Reverse-merging r3 into '.':\nU    a.txt\nC    b.txt\nSummary of conflicts:\n  Text conflicts: 1\n"))).toBe(false);
    expect(sameMergePreview(base, parseMergeOutput("--- Merging r4 into '.':\nU    a.txt\nC    b.txt\nSummary of conflicts:\n  Text conflicts: 1\n"))).toBe(false);
    expect(sameMergePreview(base, parseMergeOutput("--- Merging r3 into '.':\nU    a.txt\nC    b.txt\nC    c.txt\nSummary of conflicts:\n  Text conflicts: 2\n"))).toBe(false);
    expect(sameMergePreview(base, parseMergeOutput("--- Merging r3 into '.':\nU    a.txt\nU    b.txt\n"))).toBe(false);
  });

  it('多出未解析行或无法归类的行即不同；多出只有实际执行才有的行或进度行仍相同', () => {
    const base = parseMergeOutput("--- Merging r3 into '.':\nU    a.txt\n");
    const unknown = parseMergeOutput("--- Merging r3 into '.':\nU    a.txt\nsome unforeseen line\n");
    expect(sameMergePreview(base, unknown)).toBe(false);
    expect(mergeSignature(base)).not.toBe(mergeSignature(unknown));
    // 无法归类的行按顺序参与：行序不同也不一致。
    expect(sameMergePreview(
      parseMergeOutput('first unforeseen line\nsecond unforeseen line\n'),
      parseMergeOutput('second unforeseen line\nfirst unforeseen line\n'),
    )).toBe(false);

    const recording = parseMergeOutput("--- Merging r3 into '.':\nU    a.txt\n--- Recording mergeinfo for merge of r3 into '.':\n");
    expect(sameMergePreview(base, recording)).toBe(true);
    expect(mergeSignature(base)).toBe(mergeSignature(recording));
    const progress = parseMergeOutput("--- Merging r3 into '.':\nU    a.txt\nChecking r5...\rChecking r5... done\n");
    expect(sameMergePreview(base, progress)).toBe(true);
    expect(mergeSignature(base)).toBe(mergeSignature(progress));
  });
});

describe('输入校验与命令参数', () => {
  it('范围写法：正整数、起止不同；起始值大于结束值是反向合并', () => {
    expect(parseMergeInput('range', '3:5')).toEqual({ ok: true, request: { kind: 'range', start: 3, end: 5 } });
    expect(parseMergeInput('range', ' 5 : 3 ')).toEqual({ ok: true, request: { kind: 'range', start: 5, end: 3 } });
    expect(isReverseMerge({ kind: 'range', start: 5, end: 3 })).toBe(true);
    expect(isReverseMerge({ kind: 'range', start: 3, end: 5 })).toBe(false);
    expect(isReverseMerge({ kind: 'revision', revision: 4 })).toBe(false);
    expect(isReverseMerge({ kind: 'auto' })).toBe(false);
    for (const invalid of ['4:4', '0:3', '3:0', 'abc', '3', '-1:5', '3:5:7', '']) {
      expect(parseMergeInput('range', invalid).ok, invalid).toBe(false);
    }
    expect((parseMergeInput('range', '4:4') as { message: string }).message).toContain('没有可合并的修订');
  });

  it('单修订只接受正整数', () => {
    expect(parseMergeInput('revision', ' 7 ')).toEqual({ ok: true, request: { kind: 'revision', revision: 7 } });
    for (const invalid of ['-4', '0', '4:5', 'x', '']) {
      expect(parseMergeInput('revision', invalid).ok, invalid).toBe(false);
    }
  });

  it('命令参数：源 URL 固定 peg，目标固定写成 .，预览多一个 --dry-run', () => {
    const source = 'http://h/svn/branches/dev';
    expect(buildMergeArgs({ kind: 'auto' }, source, 7, true))
      .toEqual(['merge', '--dry-run', '--non-interactive', '--', 'http://h/svn/branches/dev@7', '.']);
    expect(buildMergeArgs({ kind: 'range', start: 5, end: 3 }, source, 7, false))
      .toEqual(['merge', '--non-interactive', '-r', '5:3', '--', 'http://h/svn/branches/dev@7', '.']);
    expect(buildMergeArgs({ kind: 'revision', revision: 4 }, source, 0, false))
      .toEqual(['merge', '--non-interactive', '-c', '4', '--', 'http://h/svn/branches/dev@0', '.']);
  });

  it('mergeRequestFromArgs：空参数是自动合并，-c 与 -r 还原为单修订与范围，非法参数返回 undefined', () => {
    expect(mergeRequestFromArgs([])).toEqual({ kind: 'auto' });
    expect(mergeRequestFromArgs(['-c', '7'])).toEqual({ kind: 'revision', revision: 7 });
    expect(mergeRequestFromArgs(['-r', '3:5'])).toEqual({ kind: 'range', start: 3, end: 5 });
    expect(mergeRequestFromArgs(['-r', ' 5 : 3 '])).toEqual({ kind: 'range', start: 5, end: 3 });
    for (const invalid of [
      ['-c', '0'],
      ['-c', 'x'],
      ['-r', '4:4'],
      ['-r', '0:3'],
      ['-r', 'abc'],
      ['-q', '3'],
      ['-r'],
      ['3', '5'],
    ]) {
      expect(mergeRequestFromArgs(invalid), invalid.join(' ')).toBeUndefined();
    }
  });

  it('isMergeConflictContext：合法形状通过，来源/段/方式任一非法一律拒绝', () => {
    const valid = {
      sourceUrl: 'http://h/svn/branches/dev',
      request: { kind: 'range', start: 5, end: 3 },
      sections: [
        // 反向段撤销 r5–r7 的合入：from 取段头首个修订，from > to 是合法方向。
        { direction: 'reverse', from: 7, to: 5, target: '.' },
        { direction: 'forward', from: 7, to: 7, target: 'sub' },
      ],
    };
    expect(isMergeConflictContext(valid)).toBe(true);
    expect(isMergeConflictContext({ ...valid, request: { kind: 'auto' } })).toBe(true);
    expect(isMergeConflictContext({ ...valid, request: { kind: 'revision', revision: 6 }, sections: [] })).toBe(true);
    // 单修订反向段 from == to，方向校验同样放行。
    expect(isMergeConflictContext({ ...valid, sections: [{ direction: 'reverse', from: 7, to: 7, target: '.' }] })).toBe(true);
    for (const invalid of [
      undefined,
      null,
      'context',
      {},
      { ...valid, sourceUrl: '' },
      { ...valid, sourceUrl: 5 },
      { sourceUrl: 'http://h/svn/dev', request: { kind: 'auto' } },
      { ...valid, sections: 'x' },
      { ...valid, sections: [{ direction: 'up', from: 3, to: 4, target: '.' }] },
      { ...valid, sections: [{ direction: 'forward', from: 5, to: 4, target: '.' }] },
      { ...valid, sections: [{ direction: 'forward', from: 7, to: 5, target: '.' }] },
      { ...valid, sections: [{ direction: 'reverse', from: 5, to: 7, target: '.' }] },
      { ...valid, sections: [{ direction: 'forward', from: 0, to: 4, target: '.' }] },
      { ...valid, sections: [{ direction: 'forward', from: 1.5, to: 4, target: '.' }] },
      { ...valid, sections: [{ direction: 'forward', from: 3, to: 4, target: 5 }] },
      { ...valid, request: { kind: 'other' } },
      { ...valid, request: { kind: 'revision', revision: 0 } },
      { ...valid, request: { kind: 'range', start: 4, end: 4 } },
      { ...valid, request: { kind: 'range', start: 0, end: 3 } },
    ]) {
      expect(isMergeConflictContext(invalid), JSON.stringify(invalid)).toBe(false);
    }
  });
});

describe('真实 svn 上的合并预览', () => {
  let lab: SvnLab;
  let wc: string;
  let devUrl: string;
  let head: number;

  beforeAll(() => {
    lab = createSvnLab('svn-anywhere-merge-');
    const seed = lab.root + '/seed';
    writeFile(seed, 'trunk/a.txt', 't1\n');
    writeFile(seed, 'trunk/conflict.txt', 'c1\n');
    writeFile(seed, 'trunk/sub/s.txt', 's1\n');
    writeFile(seed, 'branches/.keep', '');
    lab.svn(['import', '-q', '-m', 'r1 layout', seed, `${lab.repoUrl}/`]);
    lab.svn(['copy', '-q', '-m', 'r2 branch', `${lab.repoUrl}/trunk`, `${lab.repoUrl}/branches/dev`]);
    const dev = checkoutUrl(`${lab.repoUrl}/branches/dev`, 'dev');
    writeFile(dev, 'a.txt', 't1-dev\n');
    writeFile(dev, 'new.txt', 'n\n', true);
    lab.svn(['commit', '-q', '-m', 'r3 dev changes', dev]);
    const trunk = checkoutUrl(`${lab.repoUrl}/trunk`, 'trunk');
    writeFile(trunk, 'conflict.txt', 'c1-trunk\n');
    lab.svn(['commit', '-q', '-m', 'r4 trunk change', trunk]);
    // 来源一侧也改同一行：目标带着本地修改合入 r5 时产生文本冲突。
    writeFile(dev, 'conflict.txt', 'c1-dev\n');
    lab.svn(['commit', '-q', '-m', 'r5 dev conflict line', dev]);
    devUrl = `${lab.repoUrl}/branches/dev`;
    head = Number(lab.svn(['info', '--show-item', 'revision', `${lab.repoUrl}@`]).trim());
    // 目标是含 @ 的目录名：合并以它为工作目录并写 `.`。
    wc = checkoutUrl(`${lab.repoUrl}/trunk`, 'target@dir');
  });

  /** 直接检出给定 URL 到新建目录（目录内用 `.` 检出，目录名可含 @）。 */
  function checkoutUrl(url: string, name: string): string {
    const path = join(lab.root, name);
    mkdirSync(path, { recursive: true });
    lab.svn(['checkout', '-q', url, '.'], path);
    return path;
  }

  afterAll(() => {
    lab.cleanup();
  });

  const dryRun = (request: Parameters<typeof buildMergeArgs>[0]) =>
    run('svn', buildMergeArgs(request, devUrl, head, true), { cwd: wc });

  it('单修订预览解析出的动作与路径、段头范围与真实输出一致', async () => {
    const result = await dryRun({ kind: 'revision', revision: 3 });
    expect(result.exitCode).toBe(0);
    const output = parseMergeOutput(result.stdout);
    expect(output.sections).toEqual([{ direction: 'forward', from: 3, to: 3, target: '.' }]);
    expect(output.changes.map((change) => [change.content, change.path])).toEqual([['U', 'a.txt'], ['A', 'new.txt']]);
    expect(output.summary).toBeUndefined();
    expect(output.unparsed).toBe(false);
  });

  it('范围预览的段头端点不含起始值；本地与来源改到同一行时退出码仍为 0 并给出冲突汇总', async () => {
    const range = await dryRun({ kind: 'range', start: 2, end: head });
    expect(parseMergeOutput(range.stdout).sections).toEqual([{ direction: 'forward', from: 3, to: head, target: '.' }]);

    writeFile(wc, 'conflict.txt', 'c1-local\n');
    const conflict = await dryRun({ kind: 'revision', revision: 3 });
    expect(conflict.exitCode).toBe(0);
    const output = parseMergeOutput(conflict.stdout);
    expect(output.changes.map((change) => [change.content, change.path])).toEqual([['U', 'a.txt'], ['A', 'new.txt']]);
    expect(output.summary).toBeUndefined();

    // r5 在来源一侧改了 conflict.txt，与本地修改同行：预览标 C 并计入文本冲突，退出码仍是 0。
    const both = await dryRun({ kind: 'revision', revision: 5 });
    expect(both.exitCode).toBe(0);
    expect(parseMergeOutput(both.stdout)).toMatchObject({
      changes: [{ path: 'conflict.txt', content: 'C', properties: '', treeConflict: false, section: 0 }],
      summary: { text: 1, property: 0, tree: 0, skipped: 0 },
    });
  });

  it('反向范围作用在尚未合入过的目标上时输出完全为空；起止值相同在真实 svn 上也是空操作', async () => {
    const reverse = await dryRun({ kind: 'range', start: head, end: 2 });
    expect(reverse.exitCode).toBe(0);
    expect(reverse.stdout).toBe('');
    const empty = await run('svn', ['merge', '--dry-run', '--non-interactive', '-r', '3:3', '--', `${devUrl}@`, '.'], { cwd: wc });
    expect(empty.exitCode).toBe(0);
    expect(empty.stdout).toBe('');
  });

  it('来源在另一个仓库时命令级失败，错误原样呈现', async () => {
    const otherRepo = lab.root + '/other-repo';
    execFileSync('svnadmin', ['create', otherRepo]);
    const otherUrl = `file://${otherRepo}`;
    const otherSeed = lab.root + '/other-seed';
    writeFile(otherSeed, 'trunk/x.txt', 'x\n');
    lab.svn(['import', '-q', '-m', 'other repository', otherSeed, `${otherUrl}/`]);
    const otherTrunk = checkoutUrl(`${otherUrl}/trunk`, 'other-trunk');
    writeFile(otherTrunk, 'x.txt', 'x2\n');
    lab.svn(['commit', '-q', '-m', 'other change', otherTrunk]);
    // 自动合并带合并跟踪，跨仓库被拒绝；按修订的两路比较在没有共同历史时可能空操作成功。
    const result = await run('svn', buildMergeArgs({ kind: 'auto' }, `${otherUrl}/trunk`, 2, true), { cwd: wc });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/E195012/);
    expect(result.stdout).toBe('');
  });
});
