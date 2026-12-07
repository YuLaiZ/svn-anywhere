/**
 * 显式绑定租约（RunOptions.leaseOperationId）的派发形态。测试前置文件已经
 * 加载了命令执行层，内建的 spawn 无法在测试里替换，因此改用会自报的替身
 * 锁助手：它把收到的参数、继承到的 3 号及以上描述符逐行写到 stdout，再按
 * 预定脚本回复。真实子进程继承描述符后持锁的行为由 workspaceLock.test.ts 覆盖。
 */
import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { authScopeOfUrl, run, runOrThrow, type RunResult } from '../src/core/svnCli';
import { registerWorkspaceLease, releaseWorkspaceLease, WorkspaceLocks, type WorkspaceLease } from '../src/core/workspaceLock';

const supported = process.platform === 'darwin' || process.platform === 'linux';
const hasSvn = spawnSync('svn', ['--version', '--quiet'], { stdio: 'ignore' }).error === undefined;

let dir: string;
const held: WorkspaceLease[] = [];
const bound: string[] = [];

const URL = 'http://127.0.0.1:9/svn/test/trunk';
const quote = (path: string) => "'" + path.replaceAll("'", "'\\\\''") + "'";

/**
 * 替身锁助手：每次运行先在计数文件里追加一行，再把参数与继承到的描述符
 * 逐行写到 stdout，最后执行 body 决定回复。
 */
function writeHelper(body: string = LOCKED): string {
  const path = join(dir, 'workspace-lock');
  writeFileSync(path, [
    '#!/bin/sh',
    `echo run >> ${quote(join(dir, 'runs'))}`,
    'for argument in "$@"; do echo "ARG $argument"; done',
    'for descriptor in $(seq 3 40); do',
    '  if [ -e "/dev/fd/$descriptor" ]; then echo "FD $descriptor"; fi',
    'done',
    body,
    '',
  ].join('\n'), { mode: 0o700 });
  return path;
}

const LOCKED = 'echo locked';
const AUTH_FAILURE = [
  'case " $* " in',
  "  *' --username '*) echo locked ;;",
  '  *)',
  `    echo "svn: E170013: Unable to connect to a repository at URL '${URL}'" >&2`,
  `    echo "svn: E215004: No access granted to 'trunk'" >&2`,
    '    exit 1 ;;',
  'esac',
].join('\n');
/** 首次运行报连接失败并留下标记，再次运行成功。 */
const transientFailure = () => [
  `if [ -f ${quote(join(dir, 'retried'))} ]; then`,
  '  echo ok',
  'else',
  `  : > ${quote(join(dir, 'retried'))}`,
  `  echo "svn: E120108: Unable to connect to a repository at URL '${URL}'" >&2`,
  '  exit 1',
  'fi',
].join('\n');

/** 登记一个由替身锁助手承载的租约：描述符是本进程真实打开的两个编号。 */
function hold(operationId: string, key: string, body: string = LOCKED, kind: 'path' | 'repo' = 'path'): WorkspaceLease {
  // 打开临时目录两次取得两个真实描述符：子进程按同一编号继承。
  const descriptors = [openSync(dir, 'r'), openSync(dir, 'r')];
  const lease: WorkspaceLease = {
    key, kind, helper: writeHelper(body), fds: descriptors,
    close: () => descriptors.splice(0).forEach(closeSync),
  };
  held.push(lease);
  registerWorkspaceLease(operationId, lease);
  bound.push(operationId);
  return lease;
}

/**
 * 按路径键取得真实租约：键的规范化与产品一致（替身锁助手对取锁请求一律
 * 成功），只有派发子进程时换成了会自报的替身。
 */
function holdPath(operationId: string, path: string): WorkspaceLease {
  const lease = new WorkspaceLocks(join(dir, 'locks'), writeHelper()).acquire(path);
  if (!lease) throw new Error('未能取得租约：' + path);
  held.push(lease);
  registerWorkspaceLease(operationId, lease);
  bound.push(operationId);
  return lease;
}

function runs(): string[] {
  return spawnSync('cat', [join(dir, 'runs')], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
}

interface Dispatch {
  argv: string[];
  descriptors: number[];
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** 把替身锁助手的自报行拆成参数与描述符列表，其余输出原样保留。 */
function dispatch(result: RunResult): Dispatch {
  const lines = result.stdout.split('\n');
  const argv: string[] = [];
  const descriptors: number[] = [];
  while (lines[0]?.startsWith('ARG ') || lines[0]?.startsWith('FD ')) {
    const line = lines.shift()!;
    if (line.startsWith('ARG ')) argv.push(line.slice(4));
    else descriptors.push(Number(line.slice(3)));
  }
  if (lines.at(-1) === '') lines.pop();
  return { argv, descriptors, stdout: lines.join('\n'), stderr: result.stderr, exitCode: result.exitCode };
}

/**
 * 子进程按 stdio 中的位置继承描述符：0–2 是标准流，租约的两个描述符紧随
 * 其后。断言用这个固定形态，多出任何编号都说明有描述符泄漏给了子进程。
 */
const INHERITED = [3, 4];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'svn-anywhere-dispatch-')));
});

afterEach(() => {
  for (const operationId of bound.splice(0)) releaseWorkspaceLease(operationId);
  for (const lease of held.splice(0)) lease.close();
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!supported)('显式绑定租约的派发', () => {
  it('不在写命令白名单的子命令也经锁助手启动，租约描述符按原编号继承', async () => {
    hold('op-lock', '/wc/project');
    const result = await run('svn', ['lock', '-m', 'editing', '--', '/wc/project/a.txt'], { leaseOperationId: 'op-lock' });
    expect(dispatch(result)).toEqual({
      argv: ['run', 'svn', 'lock', '-m', 'editing', '--', '/wc/project/a.txt'],
      descriptors: INHERITED,
      stdout: 'locked',
      stderr: '',
      exitCode: 0,
    });
    expect(runs()).toEqual(['run']);
  });

  it('可执行文件不是 svn 时原样交给锁助手，不按子命令名判断', async () => {
    hold('op-branch', 'repo:11111111-2222-3333-4444-555555555555', LOCKED, 'repo');
    const args = ['-m', 'create branch', '-r', '4', '--', 'cp', '1', 'http://127.0.0.1/svn/test/trunk@4', 'http://127.0.0.1/svn/test/branches/x'];
    const result = await run('svnmucc', args, { leaseOperationId: 'op-branch' });
    expect(dispatch(result)).toEqual({
      argv: ['run', 'svnmucc', ...args],
      descriptors: INHERITED,
      stdout: 'locked',
      stderr: '',
      exitCode: 0,
    });
  });

  it.skipIf(!hasSvn)('未给出 leaseOperationId 时维持按子命令名与路径反推的既有行为', async () => {
    const daily = join(dir, 'wc', 'daily');
    const elsewhere = join(dir, 'elsewhere');
    mkdirSync(daily, { recursive: true });
    mkdirSync(elsewhere);
    const lease = holdPath('op-daily', daily);
    const outside = await run('svn', ['info'], { cwd: daily });
    const matched = dispatch(await run('svn', ['update'], { cwd: daily }));
    const missed = await run('svn', ['update'], { cwd: elsewhere });
    // 路径未命中或子命令不在白名单：直接启动 svn，替身锁助手没有运行。
    for (const direct of [outside, missed]) {
      expect(direct.exitCode).toBe(1);
      expect(direct.stderr).toMatch(/E155007/);
    }
    // 路径键对目标与每级祖先各持一个描述符，数量随目录深度变化。
    const inherited = lease.fds.map((_, index) => index + 3);
    expect(matched).toEqual({
      argv: ['run', 'svn', 'update'],
      descriptors: inherited,
      stdout: 'locked',
      stderr: '',
      exitCode: 0,
    });
    // 替身先替取锁请求应答了一次，真正派发子进程只发生在路径命中的那次。
    expect(runs()).toEqual(['run', 'run']);
  });

  it('操作没有登记租约（从未取得或已释放）时拒绝启动，不派发进程', async () => {
    hold('op-released', '/wc/project');
    // 释放登记后描述符随之关闭；显式绑定拿不到租约，不能让子进程无锁运行。
    releaseWorkspaceLease('op-released');
    for (const leaseOperationId of ['op-missing', 'op-released']) {
      const pending = run('svn', ['lock', '--', '/wc/project/a.txt'], { leaseOperationId });
      await expect(pending).rejects.toMatchObject({ code: 'SPAWN_ERROR' });
      await expect(pending).rejects.toThrow('没有持有工作副本租约');
    }
    expect(runs()).toEqual([]);
  });

  it('凭据补录后的重试同样经锁助手并带租约', async () => {
    hold('op-lock', '/wc/project', AUTH_FAILURE);
    const result = await runOrThrow('svn', ['lock', '--non-interactive', '--', URL], {
      leaseOperationId: 'op-lock',
      authScope: authScopeOfUrl(URL),
      getCredentials: async () => ({ username: 'alice', password: 'secret' }),
    });
    // 凭据注入在 `--` 分隔符之前，租约与锁助手前缀在两次执行中保持不变。
    expect(dispatch(result)).toEqual({
      argv: ['run', 'svn', 'lock', '--non-interactive', '--username', 'alice', '--password', 'secret', '--', URL],
      descriptors: INHERITED,
      stdout: 'locked',
      stderr: '',
      exitCode: 0,
    });
    expect(runs()).toEqual(['run', 'run']);
  });

  it('只读命令的传输重试同样经锁助手并带租约', async () => {
    hold('op-info', '/wc/project', transientFailure());
    const result = await runOrThrow('svn', ['info', '--non-interactive', '--', URL], {
      leaseOperationId: 'op-info', retryReadOnly: { delayMs: 0 },
    });
    expect(dispatch(result)).toEqual({
      argv: ['run', 'svn', 'info', '--non-interactive', '--', URL],
      descriptors: INHERITED,
      stdout: 'ok',
      stderr: '',
      exitCode: 0,
    });
    expect(runs()).toEqual(['run', 'run']);
  });
});
