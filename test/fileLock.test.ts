/**
 * 文件锁 core 原语的集成测试：真实 file:// 实验仓库（svnadmin create +
 * 检出两份副本，不碰任何远端服务器与全局配置）。覆盖目录直属文件列表
 * （单引号文件名、未纳管与子目录不在列表、schedule 各取值、未提交新增）、
 * 本地与远端锁读取、加锁后远端 XML 形态、失败归类（已被他人持有、基线
 * 落后、目录与未提交新增、旧令牌解锁）、命令级失败与进程级失败的返回
 * 形态与命令参数形态。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildLockArgs,
  classifyLockFailure,
  readDirectoryFiles,
  readLocalLock,
  readRemoteLock,
  writeNodeLock,
} from '../src/core/fileLock';
import { createSvnLab, type SvnLab } from './helpers';

// run 与 runWithAuthRetry 换成可观察的包装（默认仍走真实实现）：命令参数
// 形态与补录用例检查捕获的 args。
vi.mock('../src/core/svnCli', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/svnCli')>();
  return {
    ...actual,
    run: vi.fn((...args: Parameters<typeof actual.run>) => actual.run(...args)),
    runWithAuthRetry: vi.fn((...args: Parameters<typeof actual.runWithAuthRetry>) => actual.runWithAuthRetry(...args)),
  };
});

import { run, runWithAuthRetry } from '../src/core/svnCli';

let lab: SvnLab;
let wcA: string;
let wcB: string;

const OPTS = { cwd: '' as string };

/** 建两份副本的夹具：trunk 下三个文件与一个子目录；两份副本都检出 trunk。 */
function seedLab(): void {
  const seed = join(lab.root, 'seed');
  mkdirSync(seed, { recursive: true });
  mkdirSync(join(seed, 'docs'), { recursive: true });
  writeFileSync(join(seed, 'a.txt'), 'a\n');
  writeFileSync(join(seed, 'b.txt'), 'b\n');
  writeFileSync(join(seed, "quo'te.txt"), 'q\n');
  writeFileSync(join(seed, 'docs', 'd.txt'), 'd\n');
  lab.svn(['import', '-q', '-m', 'r1', seed, `${lab.repoUrl}/trunk`]);
  // 直接检出 trunk 作为副本根（共享 helper 的 checkout 检出整个仓库根，
  // 而锁面板的目标是仓库内的 trunk 目录）。
  const checkout = (name: string): string => {
    const path = join(lab.root, name);
    mkdirSync(path, { recursive: true });
    lab.svn(['checkout', '-q', `${lab.repoUrl}/trunk`, '.'], path);
    return path;
  };
  wcA = checkout('wcA');
  wcB = checkout('wcB');
  OPTS.cwd = wcA;
}

function trunkUrl(file: string): string {
  return `${lab.repoUrl}/trunk/${file}`;
}

beforeEach(() => {
  vi.clearAllMocks();
  lab = createSvnLab('svn-anywhere-file-lock-');
});

afterEach(() => {
  lab.cleanup();
});

afterAll(() => {
  vi.restoreAllMocks();
});

describe('目录直属文件列表', () => {
  it('列出直属文件：含单引号文件名与真实 URL，不含未纳管文件与子目录', async () => {
    seedLab();
    // 未纳管文件不进列表；docs 子目录与其内的文件都不进列表。
    writeFileSync(join(wcA, 'unversioned.txt'), 'u\n');
    const result = await readDirectoryFiles('svn', '.', OPTS);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') {
      return;
    }
    const paths = result.entries.map((entry) => entry.path).sort();
    expect(paths).toEqual(['a.txt', 'b.txt', "quo'te.txt"]);
    const a = result.entries.find((entry) => entry.path === 'a.txt');
    expect(a?.url).toBe(trunkUrl('a.txt'));
    expect(a?.schedule).toBe('normal');
    expect(a?.localToken).toBeUndefined();
  });

  it('schedule 各取值：normal、add、delete、replace；未提交新增条目可读出', async () => {
    seedLab();
    // add 与 delete 保持未提交；replace 先提交一个正常文件再本机删增同名。
    writeFileSync(join(wcA, 'added.txt'), 'new\n');
    lab.svn(['add', '-q', 'added.txt'], wcA);
    lab.svn(['rm', '-q', '--force', 'b.txt'], wcA);
    writeFileSync(join(wcA, 'replaced.txt'), 'v1\n');
    lab.svn(['add', '-q', 'replaced.txt'], wcA);
    lab.svn(['commit', '-q', '-m', 'add-replaced', 'replaced.txt'], wcA);
    lab.svn(['rm', '-q', '--force', 'replaced.txt'], wcA);
    writeFileSync(join(wcA, 'replaced.txt'), 'v2\n');
    lab.svn(['add', '-q', 'replaced.txt'], wcA);

    const result = await readDirectoryFiles('svn', '.', OPTS);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') {
      return;
    }
    const scheduleOf = new Map(result.entries.map((entry) => [entry.path, entry.schedule]));
    expect(scheduleOf.get('a.txt')).toBe('normal');
    expect(scheduleOf.get('added.txt')).toBe('add');
    expect(scheduleOf.get('b.txt')).toBe('delete');
    expect(scheduleOf.get('replaced.txt')).toBe('replace');
    expect(scheduleOf.get("quo'te.txt")).toBe('normal');
  });

  it('读取失败（目标不存在）返回 error 而不是抛错', async () => {
    seedLab();
    const result = await readDirectoryFiles('svn', 'no-such-dir', { cwd: wcA });
    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.message).toContain('E200009');
    }
  });

  it('进程没能启动（svn 路径无效）时三个读取函数都抛 SvnError，不归入命令级失败', async () => {
    seedLab();
    const missing = join(lab.root, 'no-such-svn');
    // 命令级失败（非零退出码）才返回 error；进程级失败抛出，由调用方按加载失败或
    // 查询失败落地。
    await expect(readDirectoryFiles(missing, '.', OPTS)).rejects.toMatchObject({ name: 'SvnError', code: 'ENOENT' });
    await expect(readLocalLock(missing, 'a.txt', OPTS)).rejects.toMatchObject({ name: 'SvnError', code: 'ENOENT' });
    await expect(readRemoteLock(missing, trunkUrl('a.txt'), OPTS)).rejects.toMatchObject({ name: 'SvnError', code: 'ENOENT' });
  });
});

describe('本地与远端锁读取', () => {
  it('未锁定时本地与远端都没有 lock；加锁后两端令牌一致且带持有人、创建时间与备注', async () => {
    seedLab();
    const before = await readLocalLock('svn', 'a.txt', OPTS);
    expect(before.status).toBe('ok');
    if (before.status === 'ok') {
      expect(before.lock).toBeUndefined();
      expect(before.url).toBe(trunkUrl('a.txt'));
    }
    const remoteBefore = await readRemoteLock('svn', trunkUrl('a.txt'), OPTS);
    expect(remoteBefore).toEqual({ status: 'ok' });

    const written = await writeNodeLock('svn', 'lock', 'a.txt', { comment: '首行\n第二行' }, OPTS);
    expect(written.exitCode).toBe(0);

    const local = await readLocalLock('svn', 'a.txt', OPTS);
    expect(local.status).toBe('ok');
    if (local.status !== 'ok') {
      return;
    }
    expect(local.lock?.token).toMatch(/^opaquelocktoken:/);
    expect(local.lock?.owner).toBeTruthy();
    expect(local.lock?.comment).toBe('首行\n第二行');
    expect(local.lock?.created).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const remote = await readRemoteLock('svn', trunkUrl('a.txt'), OPTS);
    expect(remote.status).toBe('ok');
    if (remote.status === 'ok') {
      expect(remote.lock?.token).toBe(local.lock?.token);
      expect(remote.lock?.owner).toBe(local.lock?.owner);
      expect(remote.lock?.comment).toBe('首行\n第二行');
    }
    // 远端原始 XML 直接核对持有人、创建时间与备注（多行原样）。
    const raw = lab.svn(['info', '--xml', '--', `${trunkUrl('a.txt')}@`], wcA);
    expect(raw).toContain('<owner>');
    expect(raw).toContain('<created>');
    expect(raw).toContain('首行');
    expect(raw).toContain('第二行');
  });

  it('远端节点不存在返回 missing 而不是抛错', async () => {
    seedLab();
    const result = await readRemoteLock('svn', trunkUrl('never.txt'), OPTS);
    expect(result.status).toBe('missing');
  });
});

describe('失败归类', () => {
  it('另一份副本持锁时再加锁报 alreadyLocked 且取出持有人', async () => {
    seedLab();
    expect((await writeNodeLock('svn', 'lock', 'a.txt', {}, OPTS)).exitCode).toBe(0);
    // 另一份副本夺锁（file:// 下同一 OS 用户，夺锁后远端令牌换成新值）。
    expect((await writeNodeLock('svn', 'lock', 'a.txt', { force: true }, { cwd: wcB })).exitCode).toBe(0);
    // 旧持锁副本再加锁（基线仍是最新）：已被持有。
    const result = await writeNodeLock('svn', 'lock', 'a.txt', {}, OPTS);
    expect(result.exitCode).not.toBe(0);
    const failure = classifyLockFailure(result.stderr);
    expect(failure.kind).toBe('alreadyLocked');
    expect(failure.owner).toBeTruthy();
  });

  it('副本基线落后时加锁报 staleBase', async () => {
    seedLab();
    // 另一份副本提交新修订，本副本不更新。
    writeFileSync(join(wcB, 'b.txt'), 'changed\n');
    lab.svn(['commit', '-q', '-m', 'r2', 'b.txt'], wcB);
    const result = await writeNodeLock('svn', 'lock', 'b.txt', {}, OPTS);
    expect(result.exitCode).not.toBe(0);
    expect(classifyLockFailure(result.stderr).kind).toBe('staleBase');
  });

  it('目录加锁报 invalidTarget（E155008）', async () => {
    seedLab();
    const result = await writeNodeLock('svn', 'lock', 'docs', {}, OPTS);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('E155008');
    expect(classifyLockFailure(result.stderr).kind).toBe('invalidTarget');
  });

  it('未提交新增节点加锁报 invalidTarget（E155010）', async () => {
    seedLab();
    writeFileSync(join(wcA, 'added.txt'), 'new\n');
    lab.svn(['add', '-q', 'added.txt'], wcA);
    const result = await writeNodeLock('svn', 'lock', 'added.txt', {}, OPTS);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('E155010');
    expect(classifyLockFailure(result.stderr).kind).toBe('invalidTarget');
  });

  it('普通解锁成功后本地与远端都没有锁', async () => {
    seedLab();
    expect((await writeNodeLock('svn', 'lock', 'a.txt', {}, OPTS)).exitCode).toBe(0);
    const unlocked = await writeNodeLock('svn', 'unlock', 'a.txt', {}, OPTS);
    expect(unlocked.exitCode).toBe(0);
    const local = await readLocalLock('svn', 'a.txt', OPTS);
    if (local.status === 'ok') {
      expect(local.lock).toBeUndefined();
    }
    const remote = await readRemoteLock('svn', trunkUrl('a.txt'), OPTS);
    expect(remote).toEqual({ status: 'ok' });
  });

  it('被夺锁后的旧副本普通解锁报 tokenReplaced，强制解锁成功且本地无残留令牌', async () => {
    seedLab();
    expect((await writeNodeLock('svn', 'lock', 'a.txt', {}, OPTS)).exitCode).toBe(0);
    expect((await writeNodeLock('svn', 'lock', 'a.txt', { force: true }, { cwd: wcB })).exitCode).toBe(0);
    const stale = await writeNodeLock('svn', 'unlock', 'a.txt', {}, OPTS);
    expect(stale.exitCode).not.toBe(0);
    expect(stale.stderr).toContain('W160040');
    expect(classifyLockFailure(stale.stderr).kind).toBe('tokenReplaced');
    // 强制解锁成功：本地与远端都不再有锁。
    const forced = await writeNodeLock('svn', 'unlock', 'a.txt', { force: true }, OPTS);
    expect(forced.exitCode).toBe(0);
    const local = await readLocalLock('svn', 'a.txt', OPTS);
    if (local.status === 'ok') {
      expect(local.lock).toBeUndefined();
    }
    const remote = await readRemoteLock('svn', trunkUrl('a.txt'), OPTS);
    expect(remote).toEqual({ status: 'ok' });
  });

  it('本副本持锁的文件被计划删除后仍能读出本地令牌（目录条目与单文件读取）', async () => {
    seedLab();
    expect((await writeNodeLock('svn', 'lock', 'a.txt', { comment: '持锁后计划删除' }, OPTS)).exitCode).toBe(0);
    const locked = await readLocalLock('svn', 'a.txt', OPTS);
    const token = locked.status === 'ok' ? locked.lock?.token : undefined;
    expect(token).toMatch(/^opaquelocktoken:/);
    lab.svn(['rm', '-q', '--force', 'a.txt'], wcA);
    lab.svn(['rm', '-q', '--force', 'b.txt'], wcA);

    vi.mocked(run).mockClear();
    const local = await readLocalLock('svn', 'a.txt', OPTS);
    expect(local.status).toBe('ok');
    if (local.status === 'ok') {
      expect(local.lock?.token).toBe(token);
      expect(local.lock?.comment).toBe('持锁后计划删除');
      expect(local.url).toBe(trunkUrl('a.txt'));
    }
    const listed = await readDirectoryFiles('svn', '.', OPTS);
    expect(listed.status).toBe('ok');
    if (listed.status === 'ok') {
      const entryOf = (name: string) => listed.entries.find((entry) => entry.path === name);
      expect(entryOf('a.txt')?.schedule).toBe('delete');
      expect(entryOf('a.txt')?.localToken).toBe(token);
      expect(entryOf('b.txt')?.schedule).toBe('delete');
      expect(entryOf('b.txt')?.localToken).toBeUndefined();
    }
    // 补读（status --xml）只发生在计划删除的条目上：a.txt 两次、b.txt 一次，正常条目不多出命令。
    const statusTargets = vi.mocked(run).mock.calls
      .filter((call) => call[1][0] === 'status')
      .map((call) => call[1][call[1].length - 1]);
    expect(statusTargets).toEqual(['a.txt', './a.txt', './b.txt']);
  });

  it('计划删除且令牌已被夺锁：补读到的是本副本记录的旧令牌，不是远端新令牌', async () => {
    seedLab();
    expect((await writeNodeLock('svn', 'lock', 'a.txt', {}, OPTS)).exitCode).toBe(0);
    const own = await readLocalLock('svn', 'a.txt', OPTS);
    expect((await writeNodeLock('svn', 'lock', 'a.txt', { force: true }, { cwd: wcB })).exitCode).toBe(0);
    lab.svn(['rm', '-q', '--force', 'a.txt'], wcA);
    const local = await readLocalLock('svn', 'a.txt', OPTS);
    const remote = await readRemoteLock('svn', trunkUrl('a.txt'), OPTS);
    expect(local.status === 'ok' && local.lock?.token).toBe(own.status === 'ok' && own.lock?.token);
    expect(remote.status === 'ok' && remote.lock?.token).not.toBe(local.status === 'ok' && local.lock?.token);
  });

  it('含 @ 的文件名被计划删除后同样能补读到令牌', async () => {
    seedLab();
    writeFileSync(join(wcA, 'at@file.txt'), 'at\n');
    lab.svn(['add', '-q', 'at@file.txt@'], wcA);
    lab.svn(['commit', '-q', '-m', 'add-at', 'at@file.txt@'], wcA);
    expect((await writeNodeLock('svn', 'lock', 'at@file.txt', {}, OPTS)).exitCode).toBe(0);
    const locked = await readLocalLock('svn', 'at@file.txt', OPTS);
    lab.svn(['rm', '-q', '--force', 'at@file.txt@'], wcA);
    const local = await readLocalLock('svn', 'at@file.txt', OPTS);
    expect(local.status === 'ok' && local.lock?.token).toBe(locked.status === 'ok' && locked.lock?.token);
    const listed = await readDirectoryFiles('svn', '.', OPTS);
    expect(listed.status === 'ok' && listed.entries.find((entry) => entry.path === 'at@file.txt')?.localToken)
      .toBe(locked.status === 'ok' && locked.lock?.token);
  });

  it('其余失败归类为 other；W160039 归 notAuthorized；E155009 归 missingNode', () => {
    expect(classifyLockFailure('svn: warning: W160039: Not authorized to perform lock operation').kind).toBe('notAuthorized');
    expect(classifyLockFailure("svn: E155009: Working copy file 'x' is missing").kind).toBe('missingNode');
    expect(classifyLockFailure('svn: E165001: something unexpected').kind).toBe('other');
  });

  it('只读账号的锁操作拒绝归 notAuthorized：HTTP 为 W160039 + E200009 或 E175013，svn:// 只有 E170001 Authorization failed', () => {
    expect(classifyLockFailure(
      "svn: warning: W160039: User 'rotest' is not authorized to perform lock operation\n"
      + "svn: E200009: Could not perform lock operation because 'a.txt' was not locked", 'http',
    ).kind).toBe('notAuthorized');
    expect(classifyLockFailure("svn: E175013: Access to '/svn/test/!svn/me' forbidden", 'http').kind).toBe('notAuthorized');
    expect(classifyLockFailure('svn: E170001: Authorization failed (svn://127.0.0.1:3694/test)', 'svn').kind)
      .toBe('notAuthorized');
    // svn:// 下同一个 E170001 也表示取不到凭据（可补录）：没有 scheme 或消息是取不到凭据时不按权限拒绝处理。
    expect(classifyLockFailure('svn: E170001: Authorization failed (svn://127.0.0.1:3694/test)').kind).toBe('other');
    expect(classifyLockFailure("svn: E170001: Can't get username or password (svn://127.0.0.1:3694/test)", 'svn').kind)
      .toBe('other');
  });

  it('被计划替换的持锁文件同样不回显锁：计划状态为 replace，令牌从 svn status 补读（目录条目与单文件读取）', async () => {
    seedLab();
    expect((await writeNodeLock('svn', 'lock', 'a.txt', { comment: '持锁后计划替换' }, OPTS)).exitCode).toBe(0);
    const locked = await readLocalLock('svn', 'a.txt', OPTS);
    const token = locked.status === 'ok' ? locked.lock?.token : undefined;
    // 计划替换：计划删除并保留本地文件，再以同名文件重新加入。
    lab.svn(['rm', '-q', '--keep-local', 'a.txt'], wcA);
    lab.svn(['add', '-q', '--force', 'a.txt'], wcA);
    expect(lab.svn(['status', 'a.txt'], wcA)).toMatch(/^R/);

    const local = await readLocalLock('svn', 'a.txt', OPTS);
    expect(local).toEqual({
      status: 'ok',
      url: trunkUrl('a.txt'),
      schedule: 'replace',
      lock: expect.objectContaining({ token, comment: '持锁后计划替换' }),
    });
    const listed = await readDirectoryFiles('svn', '.', OPTS);
    expect(listed.status).toBe('ok');
    if (listed.status === 'ok') {
      const entry = listed.entries.find((item) => item.path === 'a.txt');
      expect(entry?.schedule).toBe('replace');
      expect(entry?.localToken).toBe(token);
    }
  });

  it('令牌补读失败：单文件读取返回 error（读不到不等于没有令牌），目录列表该条目保持没有令牌', async () => {
    seedLab();
    expect((await writeNodeLock('svn', 'lock', 'a.txt', {}, OPTS)).exitCode).toBe(0);
    lab.svn(['rm', '-q', '--force', 'a.txt'], wcA);
    // 只让补读命令（status）失败，其余命令照常执行。
    const realRun = vi.mocked(run).getMockImplementation();
    if (!realRun) {
      throw new Error('run 替身没有默认实现');
    }
    vi.mocked(run).mockImplementation(async (svnPath, args, options) => (
      args[0] === 'status'
        ? { stdout: '', stderr: 'svn: E155036: 请用 svn cleanup', exitCode: 1 }
        : realRun(svnPath, args, options)
    ));
    try {
      const local = await readLocalLock('svn', 'a.txt', OPTS);
      expect(local).toEqual({ status: 'error', message: 'svn: E155036: 请用 svn cleanup' });

      const listed = await readDirectoryFiles('svn', '.', OPTS);
      expect(listed.status).toBe('ok');
      if (listed.status === 'ok') {
        expect(listed.entries.find((item) => item.path === 'a.txt')?.localToken).toBeUndefined();
      }
    } finally {
      vi.mocked(run).mockImplementation(realRun);
    }
  });
});

describe('命令参数形态', () => {
  it('远端读取与锁写命令都带 --non-interactive，并经带凭据补录的执行：认证失败时补录后重试', async () => {
    seedLab();
    // 替身 svn：不带凭据的调用以认证失败结束，带凭据的调用透传给真实 svn；
    // 每次调用的参数记入日志。
    const { mkdtempSync: mkdtemp, writeFileSync: writeFile, chmodSync: chmod, readFileSync, rmSync: rm } = await import('node:fs');
    const { join: joinPath } = await import('node:path');
    const { tmpdir: tmp } = await import('node:os');
    const dir = mkdtemp(joinPath(tmp(), 'svn-anywhere-lock-auth-'));
    const log = joinPath(dir, 'calls.log');
    writeFile(joinPath(dir, 'svn'), [
      '#!/bin/sh',
      `echo "$@" >> ${log}`,
      'case "$*" in',
      '  *--username*) ;;',
      '  *) if [ "$1" = "info" ] || [ "$1" = "lock" ] || [ "$1" = "unlock" ]; then',
      '       echo "svn: E170013: Unable to connect to a repository" >&2',
      '       echo "svn: E215004: No more credentials or we tried too many times. Authentication failed" >&2',
      '       exit 1; fi;;',
      'esac',
      'exec svn "$@"',
      '',
    ].join('\n'));
    chmod(joinPath(dir, 'svn'), 0o755);
    try {
      const scope = { scheme: 'http', host: '127.0.0.1', port: 9141 } as const;
      const getCredentials = vi.fn().mockResolvedValue({ username: 'yu', password: 's3cret' });
      const options = { cwd: wcA, authScope: scope, getCredentials };

      const remote = await readRemoteLock(joinPath(dir, 'svn'), trunkUrl('a.txt'), options);
      expect(remote.status).toBe('ok');
      const written = await writeNodeLock(joinPath(dir, 'svn'), 'lock', 'a.txt', {}, options);
      expect(written.exitCode).toBe(0);
      expect(getCredentials).toHaveBeenCalledTimes(2);

      const calls = readFileSync(log, 'utf8').trim().split('\n').map((line: string) => line.split(' '));
      expect(calls).toHaveLength(4);
      // 首次不带凭据而失败，随后带补录的凭据重试；凭据插在 -- 之前。
      expect(calls[0].slice(0, 4)).toEqual(['info', '--xml', '--non-interactive', '--']);
      expect(calls[1].slice(0, 6)).toEqual(['info', '--xml', '--non-interactive', '--username', 'yu', '--password']);
      expect(calls[2].slice(0, 3)).toEqual(['lock', '--non-interactive', '--']);
      expect(calls[3].slice(0, 6)).toEqual(['lock', '--non-interactive', '--username', 'yu', '--password', 's3cret']);
    } finally {
      rm(dir, { recursive: true, force: true });
    }
  });

  it('buildLockArgs：备注文件、--force、-- 之后的目标与含 @ 路径的 peg 转义', () => {
    expect(buildLockArgs('lock', 'a.txt', { commentFile: '/tmp/c' })).toEqual([
      'lock', '--non-interactive', '--file', '/tmp/c', '--', 'a.txt',
    ]);
    expect(buildLockArgs('lock', 'a.txt', { force: true })).toEqual([
      'lock', '--non-interactive', '--force', '--', 'a.txt',
    ]);
    expect(buildLockArgs('unlock', 'a.txt', { force: true })).toEqual([
      'unlock', '--non-interactive', '--force', '--', 'a.txt',
    ]);
    expect(buildLockArgs('unlock', 'a.txt', {})).toEqual([
      'unlock', '--non-interactive', '--', 'a.txt',
    ]);
    // 含 @ 的路径在 -- 之后仍须补 peg 转义。
    expect(buildLockArgs('lock', 'at@name.txt', {})).toEqual([
      'lock', '--non-interactive', '--', 'at@name.txt@',
    ]);
    // 短横线开头的路径不会被当成选项。
    expect(buildLockArgs('lock', '-dash.txt', {})).toEqual([
      'lock', '--non-interactive', '--', './-dash.txt',
    ]);
  });

  it('writeNodeLock：备注经 --file 临时文件传入，unlock 不带备注文件，空备注不传', async () => {
    seedLab();
    await writeNodeLock('svn', 'lock', 'a.txt', { comment: '多行\n备注' }, OPTS);
    const lockCall = vi.mocked(runWithAuthRetry).mock.calls.at(-1);
    expect(lockCall?.[1]).toEqual(['lock', '--non-interactive', '--file', expect.stringContaining('svn-anywhere-lock-comment-'), '--', 'a.txt']);
    // 经 --file 传入的备注内容与输入一致（远端 XML 原样）。
    expect(lab.svn(['info', '--xml', '--', `${trunkUrl('a.txt')}@`], wcA)).toContain('多行');
    // 解锁不带备注文件；force 在 -- 之前。
    await writeNodeLock('svn', 'unlock', 'a.txt', { force: true }, OPTS);
    expect(vi.mocked(runWithAuthRetry).mock.calls.at(-1)?.[1]).toEqual(['unlock', '--non-interactive', '--force', '--', 'a.txt']);
    // 空备注不传备注文件。
    await writeNodeLock('svn', 'lock', 'b.txt', { comment: '' }, OPTS);
    expect(vi.mocked(runWithAuthRetry).mock.calls.at(-1)?.[1]).toEqual(['lock', '--non-interactive', '--', 'b.txt']);
    expect(lab.svn(['info', '--xml', '--', `${trunkUrl('b.txt')}@`], wcA)).not.toContain('<comment>');
  });

  it('含 @ 的文件名经参数转义后可以加锁', async () => {
    seedLab();
    writeFileSync(join(wcA, 'at@file.txt'), 'v\n');
    // svn 命令行对含 @ 的路径同样要补 peg 转义（测试自身的夹具步骤）。
    lab.svn(['add', '-q', 'at@file.txt@'], wcA);
    lab.svn(['commit', '-q', '-m', 'at-file', 'at@file.txt@'], wcA);
    const written = await writeNodeLock('svn', 'lock', 'at@file.txt', {}, OPTS);
    expect(written.exitCode).toBe(0);
    const local = await readLocalLock('svn', 'at@file.txt', OPTS);
    expect(local.status).toBe('ok');
    if (local.status === 'ok') {
      expect(local.lock?.token).toMatch(/^opaquelocktoken:/);
    }
  });
});
