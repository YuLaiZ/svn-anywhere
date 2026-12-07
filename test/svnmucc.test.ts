/**
 * svnmucc 的定位：svn 配置为裸命令名（含空白）时按 PATH 查找，本机未安装
 * 的分支用 skipIf 跳过；显式路径在其所在目录与真实路径所在目录（符号链接
 * 解析后）查找；相对形态按其目录查找；两处都没有、配置的 svn 不存在，或
 * 候选路径是目录而不是普通文件时返回 undefined 且不抛错。
 */
import { spawnSync } from 'node:child_process';
import { accessSync, chmodSync, constants, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findSvnmuccPath } from '../src/core/svnmucc';

const hasSvnmucc = spawnSync('svnmucc', ['--version'], { stdio: 'ignore' }).error === undefined;

let dir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'svn-anywhere-svnmucc-')));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** 建一个可执行文件（内容无关紧要，只检查可执行位）。 */
function executable(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '#!/bin/sh\nexit 0\n');
  chmodSync(path, 0o755);
}

function isExecutable(path: string | undefined): boolean {
  if (path === undefined) return false;
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

describe('svnmucc 的定位', () => {
  it.skipIf(!hasSvnmucc)('svn 配置为裸命令名时在 PATH 里定位配套的 svnmucc', () => {
    const found = findSvnmuccPath('svn');
    expect(found?.endsWith('/svnmucc')).toBe(true);
    expect(isExecutable(found)).toBe(true);
  });

  it.skipIf(!hasSvnmucc)('svn 配置为空白时同样在 PATH 里定位', () => {
    for (const svnPath of ['', '  ']) {
      const found = findSvnmuccPath(svnPath);
      expect(found?.endsWith('/svnmucc')).toBe(true);
      expect(isExecutable(found)).toBe(true);
    }
  });

  it.skipIf(hasSvnmucc)('本机未安装 svnmucc 时裸命令名得到 undefined', () => {
    expect(findSvnmuccPath('svn')).toBeUndefined();
    expect(findSvnmuccPath('')).toBeUndefined();
    expect(findSvnmuccPath('  ')).toBeUndefined();
  });

  it('显式路径在其所在目录定位', () => {
    executable(join(dir, 'bin', 'svn'));
    executable(join(dir, 'bin', 'svnmucc'));
    expect(findSvnmuccPath(join(dir, 'bin', 'svn'))).toBe(join(dir, 'bin', 'svnmucc'));
  });

  it('显式路径是符号链接时在其真实路径所在目录定位', () => {
    executable(join(dir, 'real', 'bin', 'svn'));
    executable(join(dir, 'real', 'bin', 'svnmucc'));
    mkdirSync(dirname(join(dir, 'link', 'bin', 'svn')), { recursive: true });
    symlinkSync(join(dir, 'real', 'bin', 'svn'), join(dir, 'link', 'bin', 'svn'));
    expect(findSvnmuccPath(join(dir, 'link', 'bin', 'svn'))).toBe(join(dir, 'real', 'bin', 'svnmucc'));
  });

  it('所在目录与真实路径目录都没有 svnmucc 时返回 undefined', () => {
    executable(join(dir, 'alone', 'svn'));
    expect(findSvnmuccPath(join(dir, 'alone', 'svn'))).toBeUndefined();
  });

  it('配置的 svn 不存在且其目录里也没有 svnmucc 时返回 undefined，不抛错', () => {
    expect(findSvnmuccPath(join(dir, 'nope', 'svn'))).toBeUndefined();
  });

  it('相对形态按其目录查找', () => {
    executable(join(dir, 'bin', 'svn'));
    executable(join(dir, 'bin', 'svnmucc'));
    const previous = process.cwd();
    process.chdir(dir);
    try {
      const found = findSvnmuccPath('./bin/svn');
      expect(found?.endsWith('svnmucc')).toBe(true);
      expect(isExecutable(found)).toBe(true);
    } finally {
      process.chdir(previous);
    }
  });

  // 目录恒有可执行位，只看 X_OK 会把同名目录当成找到了 svnmucc，直到真正执行才报错。
  it('显式路径所在目录的 svnmucc 是目录时不认', () => {
    executable(join(dir, 'bin', 'svn'));
    mkdirSync(join(dir, 'bin', 'svnmucc'));
    expect(findSvnmuccPath(join(dir, 'bin', 'svn'))).toBeUndefined();
  });

  it('PATH 上的 svnmucc 是目录时跳过它', () => {
    mkdirSync(join(dir, 'decoy', 'svnmucc'), { recursive: true });
    const previous = process.env.PATH;
    process.env.PATH = [join(dir, 'decoy'), previous ?? ''].join(delimiter);
    try {
      const found = findSvnmuccPath('svn');
      expect(found).not.toBe(join(dir, 'decoy', 'svnmucc'));
      // 本机装有 svnmucc 时定位到 PATH 上真正的那个；没装时返回 undefined。
      if (hasSvnmucc) {
        expect(found?.endsWith('/svnmucc')).toBe(true);
      } else {
        expect(found).toBeUndefined();
      }
    } finally {
      if (previous === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = previous;
      }
    }
  });

  it('svnmucc 本身是指向可执行文件的符号链接时照常认', () => {
    executable(join(dir, 'real', 'tool'));
    mkdirSync(dirname(join(dir, 'link', 'svnmucc')), { recursive: true });
    symlinkSync(join(dir, 'real', 'tool'), join(dir, 'link', 'svnmucc'));
    executable(join(dir, 'link', 'svn'));
    expect(findSvnmuccPath(join(dir, 'link', 'svn'))).toBe(join(dir, 'link', 'svnmucc'));
  });
});
