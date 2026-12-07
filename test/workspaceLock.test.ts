import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import {
  FileOperationStore,
  WorkspaceLocks,
  registerWorkspaceLease,
  releaseWorkspaceLease,
  repoLockKey,
  workspaceLeasesForOperation,
} from '../src/core/workspaceLock';
import {
  OperationRegistry, getOperationRegistry, initializeOperationStore, lockKeyKindOf, type OperationRecord,
} from '../src/core/operations';
import { run } from '../src/core/svnCli';
import { createSvnLab, writeFile } from './helpers';

const supported = process.platform === 'darwin' || process.platform === 'linux';

function hasTool(name: string): boolean {
  return spawnSync(name, ['--version'], { stdio: 'ignore' }).error === undefined;
}

/** 轮询等待条件成立，最多约 5 秒。 */
async function until(condition: () => boolean): Promise<void> {
  for (let index = 0; index < 100 && !condition(); index++) await delay(50);
  expect(condition()).toBe(true);
}

function compileHelper(dir: string): string {
  const helper = join(dir, 'workspace-lock');
  execFileSync(process.env.CC || 'cc', ['src/native/workspace-lock.c', '-o', helper]);
  return helper;
}

it.skipIf(!supported)('SVN 子进程跨宿主退出窗口持锁，切斷后仍须核实操作记录', async () => {
  const lab = createSvnLab('svn-anywhere-lock-');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'svn-anywhere-lock-state-')));
  const helper = join(dir, 'workspace-lock');
  const reached = join(dir, 'commit-reached');
  const release = join(dir, 'continue');
  const quote = (path: string) => "'" + path.replaceAll("'", "'\\''") + "'";
  let childExited: Promise<unknown> | undefined;
  try {
    execFileSync(process.env.CC || 'cc', ['src/native/workspace-lock.c', '-o', helper]);
    const wc = lab.checkout('main');
    const sibling = lab.checkout('another');
    const nested = join(wc, 'some-directory');
    mkdirSync(nested);
    writeFile(wc, 'seed.txt', 'x', true);
    const hook = join(fileURLToPath(lab.repoUrl), 'hooks', 'pre-commit');
    writeFileSync(hook, `#!/bin/sh\n: > ${quote(reached)}\nwhile [ ! -f ${quote(release)} ]; do sleep 0.08; done\n`, { mode: 0o700 });
    const locks = new WorkspaceLocks(join(dir, 'locks'), helper);
    const store = new FileOperationStore(join(dir, 'ops'));
    const lease = locks.acquire(wc);
    expect(lease).toBeDefined();
    if (!lease) return;
    const actual = spawn(helper, ['run', 'svn', 'commit', '-m', 'lock-fixture', '--', wc], {
      cwd: wc,
      stdio: ['ignore', 'ignore', 'ignore', ...lease.fds],
    });
    childExited = new Promise((resolve) => actual.once('exit', resolve));
    try {
      for (let index = 0; index < 70 && !existsSync(reached); index++) await delay(50);
      expect(existsSync(reached)).toBe(true);
    } finally {
      lease.close();
    }
    expect(locks.acquire(wc)).toBeUndefined();
    expect(locks.acquire(nested)).toBeUndefined();
    const unrelated = locks.acquire(sibling);
    expect(unrelated).toBeDefined();
    unrelated?.close();
    // Kill only the supervisor. The real svn process also inherited the descriptors.
    actual.kill('SIGKILL');
    await childExited;
    expect(locks.acquire(wc)).toBeUndefined();
    writeFileSync(release, '');
    let next = locks.acquire(wc);
    for (let index = 0; index < 70 && !next; index++) {
      await delay(50);
      next = locks.acquire(wc);
    }
    expect(next).toBeDefined();
    next?.close();

    await store.save({
      operationId: 'crashed-depth', phase: 'running', kind: 'depth-edit', updatedAt: 100, wcRoot: wc,
      depthProgress: { verified: 0, dispatching: 0 }, targetRelPath: '.', nodeKind: 'dir', knownRevisions: [],
    });
    const registry = new OperationRegistry(store, locks);
    await registry.loadPending();
    expect(registry.writeRestriction(wc)?.phase).toBe('unknown');
    await expect(registry.begin({ wcRoot: wc, targetRelPath: '.', nodeKind: 'dir', kind: 'daily' }))
      .resolves.toMatchObject({ ok: false, reason: 'busy' });
  } finally {
    writeFileSync(release, '');
    await childExited;
    lab.cleanup();
    rmSync(dir, { recursive: true });
  }
}, 15_000);

it.skipIf(!supported)('旧 Profile 独立迁移记录，另一个窗口可读且已结算记录不会复活', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'svn-anywhere-migration-')));
  try {
    const helper = join(dir, 'workspace-lock');
    execFileSync(process.env.CC || 'cc', ['src/native/workspace-lock.c', '-o', helper]);
    const current = { directory: join(dir, 'shared'), helper };
    const record: OperationRecord = {
      operationId: 'legacy-commit', phase: 'unknown', updatedAt: 100,
      wcRoot: join(dir, 'target'), targetRelPath: '.', nodeKind: 'dir', knownRevisions: [],
    };
    function profile(legacy: OperationRecord[]) {
      const state = new Map<string, unknown>([['svnAnywhere.operations', legacy]]);
      return {
        get<T>(key: string, fallback?: T) { return (state.get(key) ?? fallback) as T; },
        async update(key: string, value: unknown) { state.set(key, value); },
      };
    }
    const first = profile([record]);
    const second = profile([]);
    await initializeOperationStore(first, current);
    expect(getOperationRegistry().writeRestriction(record.wcRoot)?.operationId).toBe(record.operationId);
    await initializeOperationStore(second, current);
    const crossWindow = getOperationRegistry();
    expect(crossWindow.writeRestriction(record.wcRoot)?.kind).toBeUndefined();
    await crossWindow.withRecoveryLease(record.operationId, async () => {
      await crossWindow.finalizeOperation(record.operationId, 'done');
    });
    await initializeOperationStore(first, current);
    expect(await getOperationRegistry().loadAllRecords()).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

it.skipIf(!supported)('仓库键只占单个锁文件，与路径键双向不冲突，也不做路径规范化', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'svn-anywhere-repokey-')));
  try {
    const locks = new WorkspaceLocks(join(dir, 'locks'), compileHelper(dir));
    const key = repoLockKey('11111111-2222-3333-4444-555555555555');
    const pathKey = join(dir, 'wc-a');
    mkdirSync(pathKey);

    const lease = locks.acquire(key, 'repo');
    expect(lease).toBeDefined();
    if (!lease) return;
    // 键原样保留：没有被拼进当前工作目录，也没有大小写折叠。
    expect(lease.key).toBe(key);
    expect(lease.kind).toBe('repo');
    // 锁目录里只有这一个文件：没有为任何祖先目录开共享锁。
    const lockDir = join(dir, 'locks');
    expect(readdirSync(lockDir)).toEqual([createHash('sha256').update(key).digest('hex') + '.lock']);

    expect(locks.acquire(key, 'repo'), '同一仓库键互斥').toBeUndefined();
    const otherRepo = locks.acquire(repoLockKey('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'), 'repo');
    expect(otherRepo?.kind).toBe('repo');
    otherRepo?.close();
    const pathLease = locks.acquire(pathKey);
    expect(pathLease, '仓库键持有中路径键不受影响').toBeDefined();
    pathLease?.close();
    // 同一字符串按路径键取时走的是另一套命名，不与仓库键冲突。
    const asPath = locks.acquire(key);
    expect(asPath?.kind).toBe('path');
    expect(asPath?.key).not.toBe(key);
    asPath?.close();
    lease.close();

    const again = locks.acquire(key, 'repo');
    expect(again, '释放后可重新取得').toBeDefined();
    // 交错方向：仓库键重新持有后，路径键仍然可取。
    const held = locks.acquire(pathKey);
    expect(held).toBeDefined();
    held?.close();
    again?.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.skipIf(!supported || !hasTool('svnmucc'))('svnmucc 经显式绑定的租约启动，宿主释放登记后在途进程仍持仓库键', async () => {
  const lab = createSvnLab('svn-anywhere-svnmucc-');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'svn-anywhere-svnmucc-state-')));
  const reached = join(dir, 'reached');
  const release = join(dir, 'continue');
  const quote = (path: string) => "'" + path.replaceAll("'", "'\\''") + "'";
  let pending: Promise<unknown> | undefined;
  try {
    const helper = compileHelper(dir);
    const wc = lab.checkout('main');
    writeFile(wc, 'trunk/a.txt', 'x', true);
    writeFile(wc, 'branches/.keep', '', true);
    lab.svn(['commit', '-q', '-m', 'layout'], wc);
    const uuid = lab.svn(['info', '--show-item', 'repos-uuid'], wc).trim();
    const head = lab.svn(['info', '--show-item', 'revision', `${lab.repoUrl}@`]).trim();
    const hook = join(fileURLToPath(lab.repoUrl), 'hooks', 'pre-commit');
    writeFileSync(hook, `#!/bin/sh\n: > ${quote(reached)}\nwhile [ ! -f ${quote(release)} ]; do sleep 0.08; done\n`, { mode: 0o700 });

    const locks = new WorkspaceLocks(join(dir, 'locks'), helper);
    const key = repoLockKey(uuid);
    const lease = locks.acquire(key, 'repo');
    expect(lease).toBeDefined();
    if (!lease) return;
    registerWorkspaceLease('op-svnmucc', lease);
    expect(workspaceLeasesForOperation('op-svnmucc')).toEqual([lease]);
    pending = run('svnmucc', [
      '--non-interactive', '--no-auth-cache', '-m', 'create branch', '--revision', head, '--',
      'cp', '1', `${lab.repoUrl}/trunk`, `${lab.repoUrl}/branches/develop`,
    ], { leaseOperationId: 'op-svnmucc', cwd: wc });
    await until(() => existsSync(reached));
    // 宿主一方释放登记并关闭自己的描述符：在途的 svnmucc 仍持有仓库键。
    releaseWorkspaceLease('op-svnmucc');
    expect(locks.acquire(key, 'repo'), '在途子进程仍持仓库键').toBeUndefined();
    const unrelated = locks.acquire(wc);
    expect(unrelated, '同仓库的副本不受远端写入影响').toBeDefined();
    unrelated?.close();

    writeFileSync(release, '');
    const result = (await pending) as { exitCode: number; stdout: string };
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/committed by/);
    expect(() => workspaceLeasesForOperation('op-svnmucc'), '登记已释放，显式绑定不能再拿到租约').toThrow();
    const next = locks.acquire(key, 'repo');
    expect(next, '子进程退出后仓库键可重新取得').toBeDefined();
    next?.close();
  } finally {
    writeFileSync(release, '');
    await pending;
    lab.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

it.skipIf(!supported)('svn export 经显式绑定的目的路径租约启动，在途时只占目的键、不占源副本键', async () => {
  const lab = createSvnLab('svn-anywhere-export-');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'svn-anywhere-export-state-')));
  try {
    const helper = compileHelper(dir);
    const wc = lab.checkout('main');
    for (let index = 0; index < 300; index++) writeFile(wc, `files/f${index}.txt`, `content ${index}\n`);
    lab.svn(['add', '-q', 'files'], wc);
    lab.svn(['commit', '-q', '-m', 'many files'], wc);
    const locks = new WorkspaceLocks(join(dir, 'locks'), helper);
    // 目的目录尚不存在：路径键按最近现存的祖先加余下段命名。
    const destination = join(dir, 'export-destination');
    const lease = locks.acquire(destination);
    expect(lease).toBeDefined();
    if (!lease) return;
    registerWorkspaceLease('op-export', lease);
    const observed: string[] = [];
    const result = await run('svn', ['export', '--non-interactive', '--', wc, destination], {
      leaseOperationId: 'op-export',
      cwd: dir,
      // 首个输出块到达时子进程必然在途：此时释放宿主登记，再探目的键与源副本键。
      onStdoutChunk: () => {
        if (observed.length) return;
        releaseWorkspaceLease('op-export');
        const destinationLease = locks.acquire(destination);
        observed.push(destinationLease ? 'destination-free' : 'destination-held');
        destinationLease?.close();
        const sourceLease = locks.acquire(wc);
        observed.push(sourceLease ? 'source-free' : 'source-held');
        sourceLease?.close();
      },
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Export complete.');
    expect(observed).toEqual(['destination-held', 'source-free']);
    const after = locks.acquire(destination);
    expect(after, '导出结束后目的键可重新取得').toBeDefined();
    after?.close();
  } finally {
    lab.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

it.skipIf(!supported)('旧记录没有键种类字段时按路径键读取，带仓库键前缀的记录按仓库键识别', () => {
  const legacy: OperationRecord = {
    operationId: 'legacy', phase: 'unknown', updatedAt: 100, wcRoot: '/wc/old', targetRelPath: '.', nodeKind: 'dir', knownRevisions: [],
  };
  expect(lockKeyKindOf(legacy)).toBe('path');
  expect(lockKeyKindOf({ ...legacy, lockKey: '/wc/other' })).toBe('path');
  expect(lockKeyKindOf({ ...legacy, lockKey: repoLockKey('uuid'), wcRoot: '/wc/old' })).toBe('repo');
  expect(lockKeyKindOf({ ...legacy, wcRoot: '/wc/old', lockKeyKind: 'repo' })).toBe('repo');
  // 显式字段优先于前缀。
  expect(lockKeyKindOf({ ...legacy, wcRoot: repoLockKey('uuid'), lockKeyKind: 'path' })).toBe('path');
});
