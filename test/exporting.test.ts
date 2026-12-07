/**
 * 导出目录的 core 原语：导出前的路径拦截（7 类拒绝与两种放行）、命令参数
 * 构造、按错误码的失败分类、源目录预检（子树缺失文件与未纳管目录），以及
 * 一次真实导出（本地实验仓库 + file://，不访问任何远端服务器）。
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildExportArgs, checkExportSource, classifyExportFailure, planExportPaths, type ExportPaths } from '../src/core/exporting';
import { run } from '../src/core/svnCli';
import { createSvnLab, writeFile, type SvnLab } from './helpers';

let lab: SvnLab;
let dir: string;

beforeEach(() => {
  lab = createSvnLab('svn-anywhere-export-');
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'svn-anywhere-export-dir-')));
});

afterEach(() => {
  lab.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

/** 提交 trunk/a.txt 与 trunk/sub/b.txt 作为导出源，检出 trunk 并返回副本路径。 */
function checkoutSource(name = 'wc'): string {
  const seedWc = lab.checkout('seed');
  writeFile(seedWc, 'trunk/a.txt', 'x', true);
  writeFile(seedWc, 'trunk/sub/b.txt', 'y', true);
  lab.svn(['commit', '-q', '-m', 'add export source'], seedWc);
  const wc = join(lab.root, name);
  lab.svn(['checkout', '-q', `${lab.repoUrl}/trunk`, wc]);
  return wc;
}

/** 拦截判定共用前置：一份检出副本与副本内的源目录。 */
function sourceInCheckout(name = 'wc'): { wc: string; source: string } {
  const wc = lab.checkout(name);
  const source = join(wc, 'src');
  mkdirSync(source);
  return { wc, source };
}

const blocked = (paths: ExportPaths, reason: string, message: string) =>
  expect(planExportPaths(paths)).toEqual({ ok: false, reason, message });

describe('导出前的路径拦截', () => {
  it('源不在任何工作副本内时拒绝导出', () => {
    mkdirSync(join(dir, 'plain'));
    blocked(
      { sourcePath: join(dir, 'plain'), destinationPath: join(dir, 'out') },
      'notWorkingCopy', '只能导出工作副本里已纳管的目录。',
    );
  });

  it('源是副本里的文件时拒绝导出', () => {
    const wc = lab.checkout('wc');
    writeFileSync(join(wc, 'notes.txt'), 'x');
    blocked(
      { sourcePath: join(wc, 'notes.txt'), destinationPath: join(dir, 'out') },
      'notDirectory', '只能导出目录，文件没有可导出的子树。',
    );
  });

  it('源在副本内但不存在时拒绝导出', () => {
    const { wc } = sourceInCheckout();
    blocked(
      { sourcePath: join(wc, 'nope'), destinationPath: join(dir, 'out') },
      'notDirectory', '源目录不存在或无法访问。',
    );
  });

  it('目的与源重叠的三种形态都拒绝导出', () => {
    const { wc, source } = sourceInCheckout();
    const message = '目的路径与源目录重叠，请选择源目录之外的位置。';
    blocked({ sourcePath: source, destinationPath: source }, 'overlapsSource', message);
    blocked({ sourcePath: source, destinationPath: join(source, 'inner') }, 'overlapsSource', message);
    blocked({ sourcePath: source, destinationPath: wc }, 'overlapsSource', message);
  });

  it('目的落在另一个工作副本内时拒绝导出，目的尚不存在也同样拒绝', () => {
    const { source } = sourceInCheckout('wc');
    const other = lab.checkout('other');
    const message = '目的路径落在工作副本内，请选择工作副本之外的位置。';
    blocked({ sourcePath: source, destinationPath: join(other, 'sub') }, 'insideWorkingCopy', message);
    blocked({ sourcePath: source, destinationPath: join(other, 'fresh', 'deep') }, 'insideWorkingCopy', message);
  });

  it('目的位置是已存在的文件时拒绝导出', () => {
    const { source } = sourceInCheckout();
    writeFileSync(join(dir, 'occupied'), 'x');
    blocked(
      { sourcePath: source, destinationPath: join(dir, 'occupied') },
      'destinationNotDirectory', '目的位置已存在同名文件，请换个目录名。',
    );
  });

  it('目的的上级目录不存在时拒绝导出', () => {
    const { source } = sourceInCheckout();
    blocked(
      { sourcePath: source, destinationPath: join(dir, 'missing-parent', 'out') },
      'parentMissing', '目的位置的上级目录不存在。',
    );
  });

  it('目的目录已存在时计划覆盖：空目录与指向目录的符号链接都算已存在', () => {
    const { source } = sourceInCheckout();
    mkdirSync(join(dir, 'existing'));
    expect(planExportPaths({ sourcePath: source, destinationPath: join(dir, 'existing') }))
      .toEqual({ ok: true, overwrite: true });
    const real = join(dir, 'real');
    mkdirSync(real);
    symlinkSync(real, join(dir, 'link'));
    expect(planExportPaths({ sourcePath: source, destinationPath: join(dir, 'link') }))
      .toEqual({ ok: true, overwrite: true });
  });

  it('目的不存在且上级目录存在时无需覆盖', () => {
    const { source } = sourceInCheckout();
    expect(planExportPaths({ sourcePath: source, destinationPath: join(dir, 'fresh') }))
      .toEqual({ ok: true, overwrite: false });
  });
});

describe('导出命令参数、失败分类与真实导出', () => {
  it('--force 随覆盖开关出现，@ 路径在末尾补 @，-- 在两个路径之前', () => {
    expect(buildExportArgs({ sourcePath: '/data/src', destinationPath: '/tmp/dst' }, false))
      .toEqual(['export', '--non-interactive', '--ignore-externals', '--', '/data/src', '/tmp/dst']);
    expect(buildExportArgs({ sourcePath: '/data/src', destinationPath: '/tmp/dst' }, true))
      .toEqual(['export', '--non-interactive', '--ignore-externals', '--force', '--', '/data/src', '/tmp/dst']);
    expect(buildExportArgs({ sourcePath: '/data/src@1', destinationPath: '/tmp/dst@x' }, false))
      .toEqual(['export', '--non-interactive', '--ignore-externals', '--', '/data/src@1@', '/tmp/dst@x@']);
  });

  it('按错误码归类导出失败', () => {
    expect(classifyExportFailure(`svn: E000002: Can't stat '/wc/a.txt': No such file or directory`))
      .toBe('sourceIncomplete');
    expect(classifyExportFailure(`svn: E000002: Can't create directory '/dst': File exists`)).toBe('other');
    expect(classifyExportFailure(`svn: E000021: Can't move '/wc/a.txt' into '/dst/a.txt'`))
      .toBe('typeConflictDirectory');
    expect(classifyExportFailure(`svn: E000020: Can't move '/wc/sub' to '/dst/sub'`)).toBe('typeConflictFile');
    expect(classifyExportFailure(`svn: E000017: Destination directory exists, and will not be overwritten unless forced`))
      .toBe('destinationIsFile');
    expect(classifyExportFailure(`svn: E000013: Can't open file '/dst/a.txt': Permission denied`))
      .toBe('permissionDenied');
    expect(classifyExportFailure(`svn: E155007: '/tmp/x' is not a working copy destination`)).toBe('other');
  });

  it('源目录是工作副本里的未纳管目录时没有缺失文件，但标记为未纳管', async () => {
    const wc = checkoutSource();
    const source = join(wc, 'build');
    writeFile(wc, 'build/out.txt', 'x');
    expect(await checkExportSource('svn', source, {})).toEqual({ missing: [], unversioned: true });
  });

  it('被 svn:ignore 忽略的目录同样标记为未纳管：svn export 对它一样以节点不存在失败', async () => {
    const wc = checkoutSource();
    writeFile(wc, 'build/out.txt', 'x');
    lab.svn(['propset', 'svn:ignore', 'build', '.'], wc);
    expect(await checkExportSource('svn', join(wc, 'build'), {})).toEqual({ missing: [], unversioned: true });
  });

  it('源目录已纳管且子树完整时既无缺失文件也不算未纳管', async () => {
    const wc = checkoutSource();
    expect(await checkExportSource('svn', wc, {})).toEqual({ missing: [], unversioned: false });
  });

  it('源子树里本地缺失的版本化文件按相对路径列出；已纳管的源目录不算未纳管', async () => {
    const wc = checkoutSource();
    rmSync(join(wc, 'a.txt'));
    rmSync(join(wc, 'sub', 'b.txt'));
    const check = await checkExportSource('svn', wc, {});
    expect(check.missing).toEqual(['a.txt', 'sub/b.txt']);
    expect(check.unversioned).toBe(false);
  });

  it('真实导出到不存在的目的目录成功；对已存在目录不加 --force 失败', async () => {
    const wc = checkoutSource();
    const destination = join(dir, 'out');
    const args = buildExportArgs({ sourcePath: wc, destinationPath: destination }, false);
    const first = await run('svn', args, {});
    expect(first.exitCode).toBe(0);
    expect(readFileSync(join(destination, 'a.txt'), 'utf8')).toBe('x');
    expect(readFileSync(join(destination, 'sub', 'b.txt'), 'utf8')).toBe('y');
    const second = await run('svn', args, {});
    expect(second.exitCode).not.toBe(0);
  });
});
