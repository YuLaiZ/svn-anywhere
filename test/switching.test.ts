/**
 * 切换工作副本的 core 原语：目标输入解析、切换前远端节点读取、命令参数
 * 构造、切换后的身份与冲突回读。真实切换与冲突用本地实验仓库取证，含
 * 目录名带 @ 的副本按原样路径切换的成功场景。
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SvnError } from '../src/core/errors';
import {
  buildSwitchArgs,
  isConflictEntry,
  isSwitchConflictContext,
  readSwitchTarget,
  resolveSwitchTarget,
  reviewSwitch,
} from '../src/core/switching';
import { run } from '../src/core/svnCli';
import { createSvnLab, writeFile, type SvnLab } from './helpers';

let lab: SvnLab;
let dir: string;

beforeEach(() => {
  lab = createSvnLab('svn-anywhere-switch-');
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'svn-anywhere-switch-dir-')));
});

afterEach(() => {
  lab.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

/** 搭建 trunk 与分支：a.txt 在 trunk 为 t、在分支改为 d，返回两侧 URL 与分支修订。 */
function layout(): { trunkUrl: string; devUrl: string; branchRev: number } {
  const seedWc = lab.checkout('seed');
  writeFile(seedWc, 'trunk/a.txt', 't', true);
  mkdirSync(join(seedWc, 'branches'));
  lab.svn(['add', '-q', 'branches'], seedWc);
  lab.svn(['commit', '-q', '-m', 'init trunk and branches'], seedWc);
  lab.svn(['update', '-q'], seedWc);
  lab.svn(['copy', '-q', 'trunk', 'branches/dev'], seedWc);
  lab.svn(['commit', '-q', '-m', 'create dev branch'], seedWc);
  writeFile(seedWc, 'branches/dev/a.txt', 'd');
  lab.svn(['commit', '-q', '-m', 'edit file on branch'], seedWc);
  const branchRev = Number(lab.svn(['info', '--show-item', 'revision', lab.repoUrl]).trim());
  return { trunkUrl: `${lab.repoUrl}/trunk`, devUrl: `${lab.repoUrl}/branches/dev`, branchRev };
}

/** 检出子目录到指定名字的路径（目录名原样，可用于含 @ 的场景）。 */
function checkout(url: string, name: string): string {
  const path = join(lab.root, name);
  lab.svn(['checkout', '-q', url, path]);
  return path;
}

describe('切换目标的解析', () => {
  it('^/ 解析为仓库根，仓库根本身带尾部斜杠时结果不带', () => {
    expect(resolveSwitchTarget('^/', 'http://h/svn')).toEqual({ ok: true, url: 'http://h/svn' });
    expect(resolveSwitchTarget('^/', 'http://h/svn/')).toEqual({ ok: true, url: 'http://h/svn' });
  });

  it('^/branches/dev 基于仓库根展开', () => {
    expect(resolveSwitchTarget('^/branches/dev', 'http://h/svn'))
      .toEqual({ ok: true, url: 'http://h/svn/branches/dev' });
    expect(resolveSwitchTarget('^/branches/dev', 'http://h/svn/'))
      .toEqual({ ok: true, url: 'http://h/svn/branches/dev' });
  });

  it('前后空白剔除后按同样规则解析', () => {
    expect(resolveSwitchTarget('  ^/a  ', 'http://h/svn')).toEqual({ ok: true, url: 'http://h/svn/a' });
  });

  it('完整 URL 原样通过', () => {
    expect(resolveSwitchTarget('svn://host/repo/trunk', 'http://h/svn'))
      .toEqual({ ok: true, url: 'svn://host/repo/trunk' });
    expect(resolveSwitchTarget('http://host/svn/trunk', 'http://h/svn'))
      .toEqual({ ok: true, url: 'http://host/svn/trunk' });
  });

  it('不支持的协议与内嵌用户信息被拒绝', () => {
    expect(resolveSwitchTarget('ftp://host/x', 'http://h/svn'))
      .toEqual({ ok: false, message: expect.stringContaining('协议') });
    expect(resolveSwitchTarget('http://user@host/x', 'http://h/svn'))
      .toEqual({ ok: false, message: 'URL 中不填写用户名、密码、查询参数或片段' });
  });

  it('空输入与纯空白被拒绝', () => {
    expect(resolveSwitchTarget('', 'http://h/svn')).toEqual({ ok: false, message: '目标 URL 不能为空' });
    expect(resolveSwitchTarget('   ', 'http://h/svn')).toEqual({ ok: false, message: '目标 URL 不能为空' });
  });

  it('仓库相对路径的未编码字符被拒绝', () => {
    expect(resolveSwitchTarget('^/a b', 'http://h/svn'))
      .toEqual({ ok: false, message: expect.stringContaining('未编码') });
    expect(resolveSwitchTarget('^/中文', 'http://h/svn'))
      .toEqual({ ok: false, message: expect.stringContaining('未编码') });
  });

  it('仓库相对路径不填查询参数或片段', () => {
    expect(resolveSwitchTarget('^/a?x', 'http://h/svn'))
      .toEqual({ ok: false, message: '仓库相对路径不填写查询参数或片段' });
    expect(resolveSwitchTarget('^/a#x', 'http://h/svn'))
      .toEqual({ ok: false, message: '仓库相对路径不填写查询参数或片段' });
  });
});

describe('切换命令参数', () => {
  it('固定修订执行，URL 追加 peg，本地路径原样不转义', () => {
    expect(buildSwitchArgs('http://h/svn/trunk', 12, '/wc/dir@x'))
      .toEqual(['switch', '--non-interactive', '--ignore-externals', '-r', '12', '--', 'http://h/svn/trunk@12', '/wc/dir@x']);
  });
});

describe('切换目标的读取与切换后的回读', () => {
  it('读取目标的仓库身份与最新修订', async () => {
    const { trunkUrl, branchRev } = layout();
    const info = await readSwitchTarget('svn', trunkUrl, {});
    expect(info.repositoryUuid).toBe(lab.svn(['info', '--show-item', 'repos-uuid', lab.repoUrl]).trim());
    expect(info.kind).toBe('dir');
    expect(info.revision).toBe(branchRev);
  });

  it('读取不存在的目标时以 SvnError 失败并保留 W170000 警告', async () => {
    layout();
    const pending = readSwitchTarget('svn', `${lab.repoUrl}/nope`, {});
    await expect(pending).rejects.toBeInstanceOf(SvnError);
    await expect(pending).rejects.toMatchObject({ stderr: expect.stringContaining('W170000') });
  });

  it('切换到分支后回读分支身份，没有冲突', async () => {
    const { trunkUrl, devUrl, branchRev } = layout();
    const wc = checkout(trunkUrl, 'wc');
    expect(await reviewSwitch('svn', wc, {})).toEqual({ url: trunkUrl, revision: branchRev, conflicts: [] });
    const result = await run('svn', buildSwitchArgs(devUrl, branchRev, wc), { cwd: wc });
    expect(result.exitCode).toBe(0);
    expect(await reviewSwitch('svn', wc, {})).toEqual({ url: devUrl, revision: branchRev, conflicts: [] });
  });

  it('切换产生文本冲突时退出码仍为 0，回读恰好列出一条冲突', async () => {
    const { trunkUrl, devUrl, branchRev } = layout();
    const wc = checkout(trunkUrl, 'wc-conflict');
    writeFileSync(join(wc, 'a.txt'), 'local');
    const result = await run('svn', buildSwitchArgs(devUrl, branchRev, wc), { cwd: wc });
    expect(result.exitCode).toBe(0);
    const review = await reviewSwitch('svn', '.', { cwd: wc });
    expect(review.url).toBe(devUrl);
    expect(review.revision).toBe(branchRev);
    expect(review.conflicts).toHaveLength(1);
    expect(review.conflicts[0].path).toBe('a.txt');
    expect(review.conflicts[0].wcStatus).toBe('conflicted');
  });

  it('本地路径含 @ 的副本按原样路径切换成功，回读到分支身份', async () => {
    const { trunkUrl, devUrl, branchRev } = layout();
    const atWc = checkout(trunkUrl, 'dev@copy');
    const result = await run('svn', buildSwitchArgs(devUrl, branchRev, atWc), {});
    expect(result.exitCode).toBe(0);
    expect(await reviewSwitch('svn', atWc, {})).toEqual({ url: devUrl, revision: branchRev, conflicts: [] });
  });
});

describe('冲突条目的判定', () => {
  it('三种冲突标记都算冲突，普通修改不算', () => {
    const base = { path: 'a.txt', wcStatus: 'modified', changelist: null };
    expect(isConflictEntry({ ...base, wcStatus: 'conflicted' })).toBe(true);
    expect(isConflictEntry({ ...base, props: 'conflicted' })).toBe(true);
    expect(isConflictEntry({ ...base, treeConflicted: true })).toBe(true);
    expect(isConflictEntry(base)).toBe(false);
  });
});

describe('切换冲突上下文的形状校验', () => {
  it('合法形状通过，两个 URL 与固定 revision 任一非法一律拒绝', () => {
    const valid = { sourceUrl: 'http://h/svn/trunk', targetUrl: 'http://h/svn/branches/dev', revision: 12 };
    expect(isSwitchConflictContext(valid)).toBe(true);
    for (const invalid of [
      undefined,
      null,
      'context',
      {},
      { sourceUrl: 'http://h/svn/trunk' },
      { targetUrl: 'http://h/svn/branches/dev', revision: 12 },
      { sourceUrl: 'http://h/svn/trunk', revision: 12 },
      { ...valid, sourceUrl: '' },
      { ...valid, sourceUrl: 5 },
      { ...valid, targetUrl: '' },
      { ...valid, revision: 0 },
      { ...valid, revision: -1 },
      { ...valid, revision: 1.5 },
      { ...valid, revision: '12' },
    ]) {
      expect(isSwitchConflictContext(invalid), JSON.stringify(invalid)).toBe(false);
    }
  });
});
