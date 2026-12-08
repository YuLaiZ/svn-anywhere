/**
 * 认证与错误（F66–F70）测试：runOrThrow 的认证失败识别、保留原始 args
 * 重放、补录取消、非认证错误不触发；host 补录弹窗的用户名预填与密码框；
 * 重试参数与错误对象中的密码脱敏；重试前 onCredentialRetry 回调的
 * 时机与参数（宿主据此回显脱敏命令行）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  authScopeOfUrl,
  runOrThrowWithRunner,
  runWithAuthRetryWithRunner,
  type RunOptions,
  type RunResult,
} from '../src/core/svnCli';
import { runToFileWithAuthRetryWithRunner } from '../src/core/remoteContent';
import { SvnError } from '../src/core/errors';

const vscodeMock = vi.hoisted(() => ({
  inputs: [] as Array<{ prompt?: string; value?: string; password?: boolean }>,
  results: [] as Array<string | undefined>,
}));

const runResult = (over: Partial<RunResult>): RunResult => ({
  stdout: '', stderr: '', exitCode: 0, ...over,
});

type Runner = NonNullable<Parameters<typeof runOrThrowWithRunner>[3]>;

describe('runWithAuthRetry：带凭据补录，命令级失败返回结果而不抛错', () => {
  /** 替身 runner 按真实 run 的契约工作：非零退出码也返回结果，只有预设了 error 才抛。 */
  const resultFake = (): {
    runner: Runner;
    push(r: RunResult): void;
    fail(error: Error): void;
    calls: Array<{ args: string[] }>;
  } => {
    const responses: Array<RunResult | Error> = [];
    const calls: Array<{ args: string[] }> = [];
    const runner = (async (_svnPath: string, args: string[]) => {
      calls.push({ args });
      const next = responses.shift();
      if (!next) throw new Error('runner 无预设响应');
      if (next instanceof Error) throw next;
      return next;
    }) as Runner;
    return { runner, push: (r) => responses.push(r), fail: (e) => responses.push(e), calls };
  };
  const scope = authScopeOfUrl('http://127.0.0.1:9141/svn/test')!;
  const authFailure = runResult({ exitCode: 1, stderr: "svn: E170013: Unable to connect\nsvn: E215004: No more credentials or we tried too many times. Authentication failed" });

  it('认证失败时补录并带凭据重试一次，成功后返回原始结果', async () => {
    const fake = resultFake();
    fake.push(authFailure);
    fake.push(runResult({ stdout: 'locked.\n', exitCode: 0 }));
    const getCredentials = vi.fn().mockResolvedValue({ username: 'yu', password: 's3cret' });
    const result = await runWithAuthRetryWithRunner('svn', ['lock', '--non-interactive', '--', 'a.txt'], {
      authScope: scope, getCredentials,
    }, fake.runner);
    expect(result.stdout).toBe('locked.\n');
    expect(getCredentials).toHaveBeenCalledTimes(1);
    expect(fake.calls.map((call) => call.args)).toEqual([
      ['lock', '--non-interactive', '--', 'a.txt'],
      ['lock', '--non-interactive', '--username', 'yu', '--password', 's3cret', '--', 'a.txt'],
    ]);
  });

  it('补录后仍被拒绝：返回最后一次的结果（stdout、stderr 完整保留），不抛错', async () => {
    const fake = resultFake();
    fake.push(authFailure);
    fake.push(runResult({ stdout: '', stderr: "svn: warning: W160035: Path '/trunk/a.txt' is already locked by user 'other'", exitCode: 1 }));
    const result = await runWithAuthRetryWithRunner('svn', ['lock', '--non-interactive', '--', 'a.txt'], {
      authScope: scope, getCredentials: async () => ({ username: 'yu', password: 's3cret' }),
    }, fake.runner);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('W160035');
  });

  it('补录取消：返回首次失败的结果，不再重试', async () => {
    const fake = resultFake();
    fake.push(authFailure);
    const result = await runWithAuthRetryWithRunner('svn', ['lock', '--non-interactive', '--', 'a.txt'], {
      authScope: scope, getCredentials: async () => undefined,
    }, fake.runner);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('E215004');
    expect(fake.calls).toHaveLength(1);
  });

  it('权限拒绝不弹补录：返回失败结果，getCredentials 不被调用', async () => {
    const fake = resultFake();
    fake.push(runResult({ exitCode: 1, stderr: "svn: warning: W160039: Not authorized to perform lock operation on 'a.txt'" }));
    const getCredentials = vi.fn();
    const result = await runWithAuthRetryWithRunner('svn', ['lock', '--non-interactive', '--', 'a.txt'], {
      authScope: scope, getCredentials,
    }, fake.runner);
    expect(result.exitCode).toBe(1);
    expect(getCredentials).not.toHaveBeenCalled();
  });

  it('进程级失败（超时、取消等没有结果的错误）仍然抛出', async () => {
    const fake = resultFake();
    fake.fail(new SvnError({ message: 'SVN 操作超时', command: ['lock'], exitCode: 1, stderr: 'svn: E175012: timed out', code: 'TIMEOUT' }));
    await expect(runWithAuthRetryWithRunner('svn', ['lock', '--non-interactive', '--', 'a.txt'], {
      authScope: scope, getCredentials: async () => ({ username: 'yu', password: 's3cret' }),
    }, fake.runner)).rejects.toBeInstanceOf(SvnError);
  });
});

describe('runOrThrow 认证重试（F66/F67）', () => {
  const runFake = (): {
    runner: Runner;
    push(r: RunResult): void;
    calls: Array<{ args: string[] }>;
  } => {
    const responses: RunResult[] = [];
    const calls: Array<{ args: string[] }> = [];
    const runner = (async (_svnPath: string, args: string[]) => {
      calls.push({ args });
      const next = responses.shift();
      if (!next) {
        throw new Error('runner 无预设响应');
      }
      if (next.exitCode !== 0) {
        throw new SvnError({
          message: next.stderr.split('\n')[0] ?? '失败',
          command: args,
          exitCode: next.exitCode,
          stderr: next.stderr,
          code: 'E170001',
        });
      }
      return next;
    }) as Runner;
    return { runner, push: (r: RunResult) => responses.push(r), calls };
  };

  it('认证失败时补录凭据并以原始 args 追加 --username/--password 重放一次', async () => {
    const fake = runFake();
    fake.push(runResult({ exitCode: 1, stderr: 'svn: E170001: Authentication failed' }));
    fake.push(runResult({ stdout: 'Updated to revision 2.\n', exitCode: 0 }));
    const getCredentials = vi.fn().mockResolvedValue({ username: 'yu', password: 's3cret' });

    const result = await runOrThrowWithRunner('svn', ['update', '--non-interactive', '.'], {
      cwd: '/wc',
      getCredentials,
    }, fake.runner);

    expect(result.stdout).toContain('Updated to revision 2.');
    expect(getCredentials).toHaveBeenCalledTimes(1);
    expect(fake.calls).toHaveLength(2);
    const retryArgs = fake.calls[1]?.args ?? [];
    expect(retryArgs.slice(0, 3)).toEqual(['update', '--non-interactive', '.']);
    expect(retryArgs.slice(3)).toEqual(['--username', 'yu', '--password', 's3cret']);
    expect(retryArgs.slice(0, 3)).toEqual(fake.calls[0]?.args ?? []);
  });

  it('args 含 -- 分隔符时，重试凭据插到 -- 之前（-- 及其后位置参数保持原序在尾部）', async () => {
    const fake = runFake();
    fake.push(runResult({ exitCode: 1, stderr: 'svn: E170001: Authentication failed' }));
    fake.push(runResult({ stdout: 'ok', exitCode: 0 }));
    const getCredentials = vi.fn().mockResolvedValue({ username: 'yu', password: 's3cret' });

    // M3 网络命令形态：`-- <URL>` 收尾（peg 防御）。
    const args = ['info', '--xml', '--non-interactive', '--', 'http://x/repo/trunk@5'];
    await runOrThrowWithRunner('svn', args, { getCredentials }, fake.runner);

    // svn 把 `--` 之后的一切参数当位置参数：凭据必须在其之前，`--` 与
    // 其后参数保持原序在尾部，否则凭据对认证不生效。
    const retryArgs = fake.calls[1]?.args ?? [];
    expect(retryArgs).toEqual([
      'info', '--xml', '--non-interactive',
      '--username', 'yu', '--password', 's3cret',
      '--', 'http://x/repo/trunk@5',
    ]);
    expect(retryArgs.indexOf('--username')).toBeLessThan(retryArgs.indexOf('--'));
    expect(retryArgs.indexOf('--password')).toBeLessThan(retryArgs.indexOf('--'));
  });

  it('args 无 -- 分隔符时，重试凭据保持尾部追加（M1/M2 命令形态不变）', async () => {
    const fake = runFake();
    fake.push(runResult({ exitCode: 1, stderr: 'svn: E170001: Authentication failed' }));
    fake.push(runResult({ stdout: 'ok', exitCode: 0 }));
    const getCredentials = vi.fn().mockResolvedValue({ username: 'yu', password: 's3cret' });

    await runOrThrowWithRunner('svn', ['update', '--non-interactive', '.'], { getCredentials }, fake.runner);

    expect(fake.calls[1]?.args).toEqual([
      'update', '--non-interactive', '.',
      '--username', 'yu', '--password', 's3cret',
    ]);
  });

  it('E215004 / authorization failed / Authentication failed 都识别为认证失败', async () => {
    for (const stderr of [
      'svn: E215004: No more credentials or we tried too many times.',
      'svn: E170001: authorization failed',
      'svn: E170001: Authentication failed',
    ]) {
      const fake = runFake();
      fake.push(runResult({ exitCode: 1, stderr }));
      fake.push(runResult({ exitCode: 0 }));
      const getCredentials = vi.fn().mockResolvedValue({ username: 'u', password: 'p' });
      await runOrThrowWithRunner('svn', ['ls', 'http://x'], { getCredentials }, fake.runner);
      expect(getCredentials).toHaveBeenCalledTimes(1);
    }
  });

  it('补录取消：按原错误抛出，不重放', async () => {
    const fake = runFake();
    fake.push(runResult({ exitCode: 1, stderr: 'svn: E215004: No more credentials' }));
    const getCredentials = vi.fn().mockResolvedValue(undefined);

    await expect(
      runOrThrowWithRunner('svn', ['update', '.'], { getCredentials }, fake.runner),
    ).rejects.toBeInstanceOf(SvnError);
    expect(getCredentials).toHaveBeenCalledTimes(1);
    expect(fake.calls).toHaveLength(1);
  });

  it('非认证错误：不触发补录，直接抛出', async () => {
    const fake = runFake();
    fake.push(runResult({ exitCode: 1, stderr: 'svn: E155007: not a working copy' }));
    const getCredentials = vi.fn();

    await expect(
      runOrThrowWithRunner('svn', ['info', '.'], { getCredentials }, fake.runner),
    ).rejects.toBeInstanceOf(SvnError);
    expect(getCredentials).not.toHaveBeenCalled();
  });

  it('重试仍失败：按重试错误抛出，错误 command 已脱敏', async () => {
    const fake = runFake();
    fake.push(runResult({ exitCode: 1, stderr: 'svn: E170001: Authentication failed' }));
    fake.push(runResult({ exitCode: 1, stderr: 'svn: E170001: Authentication failed again' }));
    const getCredentials = vi.fn().mockResolvedValue({ username: 'yu', password: 's3cret' });

    const err = await runOrThrowWithRunner('svn', ['update', '.'], { getCredentials }, fake.runner).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(SvnError);
    const svnError = err as SvnError;
    expect(svnError.command).not.toContain('s3cret');
    expect(svnError.command).toContain('***');
    expect(svnError.stderr).not.toContain('s3cret');
  });

  it('未提供 getCredentials 的调用方（本地命令）不受影响', async () => {
    const fake = runFake();
    fake.push(runResult({ stdout: 'ok', exitCode: 0 }));
    const result = await runOrThrowWithRunner('svn', ['status', '.'], {} as RunOptions, fake.runner);
    expect(result.stdout).toBe('ok');
    expect(fake.calls).toHaveLength(1);
  });

  it('认证重试执行前 onCredentialRetry 以追加凭据后的 args 调用一次', async () => {
    const fake = runFake();
    fake.push(runResult({ exitCode: 1, stderr: 'svn: E170001: Authentication failed' }));
    fake.push(runResult({ stdout: 'ok', exitCode: 0 }));
    const observed: Array<{ args: string[]; callsWhenFired: number }> = [];

    await runOrThrowWithRunner('svn', ['update', '.'], {
      cwd: '/wc',
      getCredentials: vi.fn().mockResolvedValue({ username: 'yu', password: 's3cret' }),
      onCredentialRetry: (args) => {
        observed.push({ args, callsWhenFired: fake.calls.length });
      },
    }, fake.runner);

    // 回调恰好一次；触发时机在首次执行结束之后、重试执行之前（回显先于执行）。
    expect(observed).toHaveLength(1);
    expect(observed[0]?.callsWhenFired).toBe(1);
    expect(observed[0]?.args).toEqual(['update', '.', '--username', 'yu', '--password', 's3cret']);
    expect(fake.calls[1]?.args).toEqual(observed[0]?.args);
  });

  it('无重试（首次成功）与补录取消时 onCredentialRetry 都不调用', async () => {
    // 首次成功。
    const ok = runFake();
    ok.push(runResult({ stdout: 'ok', exitCode: 0 }));
    const okRetry = vi.fn();
    await runOrThrowWithRunner('svn', ['status', '.'], { onCredentialRetry: okRetry }, ok.runner);
    expect(okRetry).not.toHaveBeenCalled();

    // 认证失败但补录取消：不重试，也不回调。
    const cancelled = runFake();
    cancelled.push(runResult({ exitCode: 1, stderr: 'svn: E215004: No more credentials' }));
    const cancelledRetry = vi.fn();
    await expect(
      runOrThrowWithRunner('svn', ['update', '.'], {
        getCredentials: vi.fn().mockResolvedValue(undefined),
        onCredentialRetry: cancelledRetry,
      }, cancelled.runner),
    ).rejects.toBeInstanceOf(SvnError);
    expect(cancelledRetry).not.toHaveBeenCalled();
  });

  it('onCredentialRetry 返回函数时，重试执行改用它作为 onExit（操作日志记录器绑定重试命令行）', async () => {
    // 捕获每次执行收到的完整 options：重试 run 的 onExit 必须是
    // onCredentialRetry 返回的记录器，而不是复用首执行的 onExit 闭包
    // （否则操作日志第二行的命令行是首执行命令，与实际执行不符）。
    const responses: RunResult[] = [];
    const observedExits: Array<unknown> = [];
    const mainExit = vi.fn();
    const retryExit = vi.fn();
    const runner = (async (_svnPath: string, _args: string[], opts: RunOptions) => {
      observedExits.push(opts.onExit);
      const next = responses.shift();
      if (!next) {
        throw new Error('runner 无预设响应');
      }
      if (next.exitCode !== 0) {
        throw new SvnError({
          message: next.stderr.split('\n')[0] ?? '失败',
          command: _args,
          exitCode: next.exitCode,
          stderr: next.stderr,
          code: 'E170001',
        });
      }
      return next;
    }) as Runner;

    responses.push(runResult({ exitCode: 1, stderr: 'svn: E170001: Authentication failed' }));
    responses.push(runResult({ stdout: 'ok', exitCode: 0 }));
    await runOrThrowWithRunner('svn', ['update', '.'], {
      getCredentials: vi.fn().mockResolvedValue({ username: 'yu', password: 's3cret' }),
      onExit: mainExit,
      onCredentialRetry: () => retryExit,
    }, runner);

    expect(observedExits).toHaveLength(2);
    expect(observedExits[0]).toBe(mainExit);
    expect(observedExits[1]).toBe(retryExit);
  });

  it('onCredentialRetry 未返回函数时，重试执行维持复用外层 onExit（兼容既有回调）', async () => {
    const responses: RunResult[] = [];
    const observedExits: Array<unknown> = [];
    const mainExit = vi.fn();
    const runner = (async (_svnPath: string, _args: string[], opts: RunOptions) => {
      observedExits.push(opts.onExit);
      const next = responses.shift();
      if (!next) {
        throw new Error('runner 无预设响应');
      }
      if (next.exitCode !== 0) {
        throw new SvnError({
          message: next.stderr.split('\n')[0] ?? '失败',
          command: _args,
          exitCode: next.exitCode,
          stderr: next.stderr,
          code: 'E170001',
        });
      }
      return next;
    }) as Runner;

    responses.push(runResult({ exitCode: 1, stderr: 'svn: E170001: Authentication failed' }));
    responses.push(runResult({ stdout: 'ok', exitCode: 0 }));
    // 回调返回数字（非函数）：不得被误当作记录器。
    await runOrThrowWithRunner('svn', ['update', '.'], {
      getCredentials: vi.fn().mockResolvedValue({ username: 'yu', password: 's3cret' }),
      onExit: mainExit,
      onCredentialRetry: () => 42 as unknown as void,
    }, runner);

    expect(observedExits).toHaveLength(2);
    expect(observedExits[0]).toBe(mainExit);
    expect(observedExits[1]).toBe(mainExit);
  });
});

describe('promptForCredentials（F67/F68）', () => {
  beforeEach(async () => {
    vscodeMock.inputs.length = 0;
    vscodeMock.results.length = 0;
    vi.resetModules();
  });

  afterEach(() => {
    vi.resetModules();
  });

  async function loadAuth() {
    vi.doMock('vscode', () => ({
      window: {
        showInputBox: (options: { prompt?: string; value?: string; password?: boolean }) => {
          vscodeMock.inputs.push(options);
          return Promise.resolve(vscodeMock.results.shift());
        },
      },
    }));
    const mod = await import('../src/host/auth');
    return mod;
  }

  it('两次输入框：用户名普通输入（预填上次）、密码 password 输入；凭据只返回不落盘', async () => {
    const { promptForCredentials } = await loadAuth();
    vscodeMock.results.push('yu', 's3cret');
    const first = await promptForCredentials();
    expect(first).toEqual({ username: 'yu', password: 's3cret' });
    expect(vscodeMock.inputs[0]?.password).toBeUndefined();
    expect(vscodeMock.inputs[1]?.password).toBe(true);

    // 第二次弹窗用户名预填上次输入（模块内存变量）。
    vscodeMock.results.push('yu2', 'p2');
    await promptForCredentials();
    expect(vscodeMock.inputs[2]?.value).toBe('yu');
  });

  it('用户名取消：不问密码，返回 undefined', async () => {
    const { promptForCredentials } = await loadAuth();
    vscodeMock.results.push(undefined);
    const result = await promptForCredentials();
    expect(result).toBeUndefined();
    expect(vscodeMock.inputs).toHaveLength(1);
  });
});

describe('会话级内存凭据缓存与两段流（authRunOptions / svnCli / remoteContent）', () => {
  beforeEach(() => {
    vscodeMock.inputs.length = 0;
    vscodeMock.results.length = 0;
    vi.resetModules();
  });

  afterEach(() => {
    vi.resetModules();
  });

  async function loadAuth() {
    const channels: Array<{ lines: string[] }> = [];
    vi.doMock('vscode', () => ({
      window: {
        showInputBox: (options: { prompt?: string; value?: string; password?: boolean }) => {
          vscodeMock.inputs.push(options);
          return Promise.resolve(vscodeMock.results.shift());
        },
        createOutputChannel: () => {
          const ch = { lines: [] as string[], appendLine: (l: string) => ch.lines.push(l), show: () => {}, dispose: () => {} };
          channels.push(ch);
          return ch;
        },
      },
      workspace: {
        getConfiguration: () => ({ get: (_k: string, fallback: unknown) => fallback }),
      },
    }));
    const mod = await import('../src/host/auth');
    mod.resetAuthCache();
    mod.resetAuthFlight();
    return { mod, channels };
  }

  it('首次补录成功后写入会话缓存，后续同源串行命令直接预注入（不再弹窗且记录脱敏用户名）', async () => {
    const { mod, channels } = await loadAuth();
    const scope = authScopeOfUrl('https://svn.example.com:443/repo/trunk')!;
    const calls: string[][] = [];
    let attempt = 0;
    const runner = (async (_svn: string, args: string[]) => {
      calls.push(args);
      attempt += 1;
      if (attempt === 1) {
        return runResult({ exitCode: 1, stderr: 'svn: E215004: Authentication failed' });
      }
      return runResult({ stdout: 'ok', exitCode: 0 });
    }) as Runner;

    vscodeMock.results.push('alice', 's3cret-pass');
    await runOrThrowWithRunner('svn', ['info', '--', 'https://svn.example.com/repo/trunk@'], mod.authRunOptions(scope), runner);
    expect(vscodeMock.inputs).toHaveLength(2);
    expect(mod.hasCachedCredentials(scope)).toBe(true);

    // 同一主机省略端口与显式 :443 共享同源缓存，直接预注入参数不弹窗。
    const sameOriginScope = authScopeOfUrl('https://svn.example.com/repo/branches')!;
    await runOrThrowWithRunner('svn', ['list', '--', 'https://svn.example.com/repo/branches@'], mod.authRunOptions(sameOriginScope), runner);
    expect(vscodeMock.inputs).toHaveLength(2);
    expect(calls[2]).toEqual([
      'list', '--username', 'alice', '--password', 's3cret-pass', '--', 'https://svn.example.com/repo/branches@',
    ]);
    const allLogs = channels.flatMap((c) => c.lines).join('\n');
    expect(allLogs).toContain('使用本次会话缓存凭据（用户：alice）');
    expect(allLogs).not.toContain('s3cret-pass');
  });

  it('服务端改密导致预注入缓存失效：立即清缓存并最多重弹一次；新凭据仍错则中止不死循环', async () => {
    const { mod } = await loadAuth();
    const scope = authScopeOfUrl('http://svn.example.com/repo')!;
    mod.setCachedCredentials(scope, { username: 'alice', password: 'old-password' });

    const calls: string[][] = [];
    const runner = (async (_svn: string, args: string[]) => {
      calls.push(args);
      if (args.includes('new-password')) {
        return runResult({ stdout: 'ok', exitCode: 0 });
      }
      return runResult({ exitCode: 1, stderr: 'svn: E170001: Authentication failed' });
    }) as Runner;

    vscodeMock.results.push('alice', 'new-password');
    const res = await runOrThrowWithRunner('svn', ['ls', '--', 'http://svn.example.com/repo@'], mod.authRunOptions(scope), runner);
    expect(res.stdout).toBe('ok');
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain('old-password');
    expect(calls[1]).toContain('new-password');
    expect(mod.getCachedCredentials(scope)).toEqual({ username: 'alice', password: 'new-password' });

    // 新凭据仍然认证失败时：清缓存、仅弹窗一次即报错，绝不死循环。
    vscodeMock.results.push('bob', 'still-wrong');
    mod.setCachedCredentials(scope, { username: 'alice', password: 'expired' });
    const alwaysFail = (async (_svn: string, args: string[]) => {
      calls.push(args);
      return runResult({ exitCode: 1, stderr: 'svn: E170001: Authentication failed' });
    }) as Runner;
    await expect(
      runOrThrowWithRunner('svn', ['ls', '--', 'http://svn.example.com/repo@'], mod.authRunOptions(scope), alwaysFail),
    ).rejects.toBeInstanceOf(SvnError);
    expect(mod.hasCachedCredentials(scope)).toBe(false);
    expect(calls).toHaveLength(4);

    // 预注入缓存失效后用户在补录弹窗点击取消：旧缓存已清除、不写回、直接报错。
    mod.setCachedCredentials(scope, { username: 'alice', password: 'expired' });
    vscodeMock.results.push(undefined);
    await expect(
      runOrThrowWithRunner('svn', ['ls', '--', 'http://svn.example.com/repo@'], mod.authRunOptions(scope), alwaysFail),
    ).rejects.toBeInstanceOf(SvnError);
    expect(mod.hasCachedCredentials(scope)).toBe(false);
    expect(calls).toHaveLength(5);
  });

  it('入缓存严格守卫：业务错误（E200009/E175013/svn:// Authorization failed）可确认入缓存，网络/证书/超时/取消/认证失败绝不入缓存', async () => {
    const { mod } = await loadAuth();
    const scope = authScopeOfUrl('https://svn.example.com/repo')!;

    // 1. 认证失败重试遇 E200009（服务端业务错误，说明身份已通过）→ 入缓存。
    let step = 0;
    const bizRunner = (async () => {
      step += 1;
      if (step === 1) return runResult({ exitCode: 1, stderr: 'svn: E215004: Authentication failed' });
      return runResult({ exitCode: 1, stderr: 'svn: E200009: Could not list all targets' });
    }) as Runner;
    vscodeMock.results.push('yu', 'good-pass');
    await expect(
      runOrThrowWithRunner('svn', ['ls', '--', 'https://svn.example.com/repo/missing@'], mod.authRunOptions(scope), bizRunner),
    ).rejects.toBeInstanceOf(SvnError);
    expect(mod.getCachedCredentials(scope)).toEqual({ username: 'yu', password: 'good-pass' });

    // 1b. HTTP 权限拒绝（实测 E170013 + E175013）表明认证已通过，不应被 E170013 误判为网络错误，须入缓存。
    mod.clearSessionCredentials();
    let httpPermStep = 0;
    const httpPermRunner = (async () => {
      httpPermStep += 1;
      if (httpPermStep === 1) return runResult({ exitCode: 1, stderr: 'svn: E170013: Unable to connect\nsvn: E215004: Authentication failed' });
      return runResult({ exitCode: 1, stderr: 'svn: E170013: Unable to connect\nsvn: E175013: Access to \'/repo/secret\' forbidden' });
    }) as Runner;
    vscodeMock.results.push('readonly', 'perm-pass');
    await expect(
      runOrThrowWithRunner('svn', ['ls', '--', 'https://svn.example.com/repo/secret@'], mod.authRunOptions(scope), httpPermRunner),
    ).rejects.toBeInstanceOf(SvnError);
    expect(mod.getCachedCredentials(scope)).toEqual({ username: 'readonly', password: 'perm-pass' });

    // 1c. svn:// 权限拒绝（E170001 Authorization failed）同样表明认证已通过，须入缓存。
    const svnScope = authScopeOfUrl('svn://svn.example.com/repo')!;
    let svnPermStep = 0;
    const svnPermRunner = (async () => {
      svnPermStep += 1;
      if (svnPermStep === 1) return runResult({ exitCode: 1, stderr: "svn: E170001: Can't get username or password" });
      return runResult({ exitCode: 1, stderr: 'svn: E170001: Authorization failed' });
    }) as Runner;
    vscodeMock.results.push('readonly-svn', 'svn-pass');
    await expect(
      runOrThrowWithRunner('svn', ['ls', '--', 'svn://svn.example.com/repo/secret@'], mod.authRunOptions(svnScope), svnPermRunner),
    ).rejects.toBeInstanceOf(SvnError);
    expect(mod.getCachedCredentials(svnScope)).toEqual({ username: 'readonly-svn', password: 'svn-pass' });

    // 2. 重试遭遇网络失败、证书校验失败（E230001）、TIMEOUT 或 CANCELLED → 绝不入缓存。
    mod.clearSessionCredentials();
    const netRunner = (async (_s: string, args: string[]) => {
      if (!args.includes('--password')) {
        return runResult({ exitCode: 1, stderr: 'svn: E215004: Authentication failed' });
      }
      throw new SvnError({ message: 'timeout', command: args, code: 'TIMEOUT', stderr: 'svn: E175012: timed out' });
    }) as Runner;
    vscodeMock.results.push('yu', 'unknown-pass');
    await expect(
      runOrThrowWithRunner('svn', ['ls', '--', 'https://svn.example.com/repo@'], mod.authRunOptions(scope), netRunner),
    ).rejects.toBeInstanceOf(SvnError);
    expect(mod.hasCachedCredentials(scope)).toBe(false);

    const certRunner = (async (_s: string, args: string[]) => {
      if (!args.includes('--password')) {
        return runResult({ exitCode: 1, stderr: 'svn: E215004: Authentication failed' });
      }
      return runResult({ exitCode: 1, stderr: 'svn: E170013: Unable to connect\nsvn: E230001: Server SSL certificate verification failed' });
    }) as Runner;
    vscodeMock.results.push('yu', 'cert-pass');
    await expect(
      runOrThrowWithRunner('svn', ['ls', '--', 'https://svn.example.com/repo@'], mod.authRunOptions(scope), certRunner),
    ).rejects.toBeInstanceOf(SvnError);
    expect(mod.hasCachedCredentials(scope)).toBe(false);

    const cancelRunner = (async (_s: string, args: string[]) => {
      if (!args.includes('--password')) {
        return runResult({ exitCode: 1, stderr: 'svn: E215004: Authentication failed' });
      }
      throw new SvnError({ message: 'cancelled', command: args, code: 'CANCELLED' });
    }) as Runner;
    vscodeMock.results.push('yu', 'cancel-pass');
    await expect(
      runOrThrowWithRunner('svn', ['ls', '--', 'https://svn.example.com/repo@'], mod.authRunOptions(scope), cancelRunner),
    ).rejects.toBeInstanceOf(SvnError);
    expect(mod.hasCachedCredentials(scope)).toBe(false);

    // 3. 预注入遇到网络错误：既不报错污染，也不错误清除已有缓存。
    mod.setCachedCredentials(scope, { username: 'yu', password: 'valid-pass' });
    const netFailWithCache = (async () =>
      runResult({ exitCode: 1, stderr: 'svn: E175002: Unexpected HTTP status 502' })) as Runner;
    await expect(
      runOrThrowWithRunner('svn', ['ls', '--', 'https://svn.example.com/repo@'], mod.authRunOptions(scope), netFailWithCache),
    ).rejects.toBeInstanceOf(SvnError);
    expect(mod.hasCachedCredentials(scope)).toBe(true);
  });

  it('scope 为 undefined 时绝对不读写缓存，不同源彼此隔离，clearSessionCredentials 清空全部', async () => {
    const { mod } = await loadAuth();
    expect(mod.authRunOptions(undefined)).toEqual({});
    mod.setCachedCredentials(undefined, { username: 'bad', password: 'bad' });
    expect(mod.getCachedCredentials(undefined)).toBeUndefined();
    expect(mod.hasCachedCredentials(undefined)).toBe(false);

    const scopeA = authScopeOfUrl('http://a.example.com/repo')!;
    const scopeB = authScopeOfUrl('https://b.example.com:8443/repo')!;
    mod.setCachedCredentials(scopeA, { username: 'ua', password: 'pa' });
    mod.setCachedCredentials(scopeB, { username: 'ub', password: 'pb' });
    expect(mod.getCachedCredentials(scopeA)?.username).toBe('ua');
    expect(mod.getCachedCredentials(scopeB)?.username).toBe('ub');

    mod.clearSessionCredentials();
    expect(mod.hasCachedCredentials(scopeA)).toBe(false);
    expect(mod.hasCachedCredentials(scopeB)).toBe(false);
  });

  it('runToFileWithAuthRetryWithRunner：同步支持预注入缓存命中与改密失效自愈', async () => {
    const { mod } = await loadAuth();
    const scope = authScopeOfUrl('https://svn.example.com/repo')!;
    mod.setCachedCredentials(scope, { username: 'yu', password: 'stale-pass' });

    const seenArgs: string[][] = [];
    const fakeRunToFile = (async (_svn: string, args: string[]) => {
      seenArgs.push(args);
      if (args.includes('fresh-pass')) {
        return { stdout: '', stderr: '', exitCode: 0, bytesWritten: 10, filePath: '/tmp/out.bin' };
      }
      return { stdout: '', stderr: 'svn: E170001: Authentication failed', exitCode: 1, bytesWritten: 0 };
    }) as unknown as Parameters<typeof runToFileWithAuthRetryWithRunner>[3];

    vscodeMock.results.push('yu', 'fresh-pass');
    const result = await runToFileWithAuthRetryWithRunner(
      'svn',
      ['cat', '-r', '1', '--non-interactive', '--', 'https://svn.example.com/repo/a.bin@1'],
      { targetPath: '/tmp/out.bin', ...mod.authRunOptions(scope, undefined, 'browse') },
      fakeRunToFile,
    );
    expect(result.exitCode).toBe(0);
    expect(seenArgs).toHaveLength(2);
    expect(seenArgs[0]).toContain('stale-pass');
    expect(seenArgs[1]).toContain('fresh-pass');
    expect(mod.getCachedCredentials(scope)).toEqual({ username: 'yu', password: 'fresh-pass' });
  });

  it('并发单飞与会话缓存协同：同源并发 401 只弹一次框写缓存，慢请求旧缓存失效不误删新凭据（CAS）', async () => {
    const { mod } = await loadAuth();
    const scope = authScopeOfUrl('https://svn.example.com/repo')!;
    const calls: string[][] = [];
    const runner = (async (_svn: string, args: string[]) => {
      calls.push(args);
      if (args.includes('pass-v1')) {
        return runResult({ stdout: `ok:${args[0]}`, exitCode: 0 });
      }
      return runResult({ exitCode: 1, stderr: 'svn: E215004: Authentication failed' });
    }) as Runner;

    // 1. 两个同源并发无缓存请求同时遇 401：单飞只弹一次输入框（2 次 showInputBox），均成功且写入缓存。
    vscodeMock.results.push('alice', 'pass-v1');
    const [r1, r2] = await Promise.all([
      runOrThrowWithRunner('svn', ['info', '--', 'https://svn.example.com/repo@'], mod.authRunOptions(scope), runner),
      runOrThrowWithRunner('svn', ['list', '--', 'https://svn.example.com/repo@'], mod.authRunOptions(scope), runner),
    ]);
    expect(r1.stdout).toBe('ok:info');
    expect(r2.stdout).toBe('ok:list');
    expect(vscodeMock.inputs).toHaveLength(2);
    expect(mod.getCachedCredentials(scope)).toEqual({ username: 'alice', password: 'pass-v1' });

    // 后续串行请求直接预注入，不再弹窗。
    const r3 = await runOrThrowWithRunner('svn', ['cat', '--', 'https://svn.example.com/repo/a@1'], mod.authRunOptions(scope), runner);
    expect(r3.stdout).toBe('ok:cat');
    expect(vscodeMock.inputs).toHaveLength(2);

    // 2. CAS 竞态防线：A 与 B 同时预注入 oldCreds，A 先失败自愈更新为 newCreds，随后慢请求 B 对 oldCreds 调 onCredentialsRejected 不误删 newCreds。
    const oldCreds = { username: 'alice', password: 'expired-pass' };
    const newCreds = { username: 'alice', password: 'new-pass' };
    mod.setCachedCredentials(scope, oldCreds);
    const authOpts = mod.authRunOptions(scope);

    let releaseSlowB!: () => void;
    const slowBGate = new Promise<void>((resolve) => {
      releaseSlowB = resolve;
    });
    const raceRunner = (async (_svn: string, args: string[]) => {
      if (args[0] === 'list' && args.includes('expired-pass')) {
        await slowBGate;
        return runResult({ exitCode: 1, stderr: 'svn: E170001: Authentication failed' });
      }
      if (args.includes('new-pass')) {
        return runResult({ stdout: `ok:${args[0]}`, exitCode: 0 });
      }
      return runResult({ exitCode: 1, stderr: 'svn: E170001: Authentication failed' });
    }) as Runner;

    vscodeMock.results.push('alice', 'new-pass');
    // 启动慢请求 B（已预注入 expired-pass）并让出事件循环，等待其进入 raceRunner；
    // 然后执行请求 A 先失败并自愈写入 new-pass；最后释放慢请求 B 触发失效回调。
    const slowBPromise = runOrThrowWithRunner('svn', ['list', '--', 'https://svn.example.com/repo@'], authOpts, raceRunner);
    await Promise.resolve();
    const fastA = await runOrThrowWithRunner('svn', ['info', '--', 'https://svn.example.com/repo@'], authOpts, raceRunner);
    expect(fastA.stdout).toBe('ok:info');
    expect(mod.getCachedCredentials(scope)).toEqual(newCreds);

    // 若此时直接按旧凭据调用 onCredentialsRejected（CAS 检查），缓存中的 newCreds 绝不能被误删；
    // 同时 B 本身也会重试并成功，最终缓存仍为 newCreds。
    authOpts.onCredentialsRejected?.(scope, oldCreds);
    expect(mod.getCachedCredentials(scope)).toEqual(newCreds);

    vscodeMock.results.push('alice', 'new-pass');
    releaseSlowB();
    const slowB = await slowBPromise;
    expect(slowB.stdout).toBe('ok:list');
    expect(mod.getCachedCredentials(scope)).toEqual(newCreds);
  });

  it('在途预注入请求完成不复活手动清除的缓存，也不覆写并发更新的新凭据；已取消信号不预注入', async () => {
    const { mod, channels } = await loadAuth();
    const scope = authScopeOfUrl('https://svn.example.com/repo')!;
    const oldCreds = { username: 'alice', password: 'old-pass' };
    const newCreds = { username: 'alice', password: 'new-pass' };

    // 1. 预注入请求在途期间执行 clearSessionCredentials()：完成后不能复活 oldCreds。
    mod.setCachedCredentials(scope, oldCreds);
    let releaseCat!: () => void;
    const catGate = new Promise<void>((resolve) => { releaseCat = resolve; });
    const inFlightRunner = (async (_svn: string, args: string[]) => {
      if (args[0] === 'cat') {
        await catGate;
        return runResult({ stdout: 'file-body', exitCode: 0 });
      }
      return runResult({ stdout: 'ok', exitCode: 0 });
    }) as Runner;
    const catPromise = runOrThrowWithRunner('svn', ['cat', '--', 'https://svn.example.com/repo/a@1'], mod.authRunOptions(scope), inFlightRunner);
    await Promise.resolve();
    mod.clearSessionCredentials();
    expect(mod.hasCachedCredentials(scope)).toBe(false);
    releaseCat();
    expect((await catPromise).stdout).toBe('file-body');
    expect(mod.hasCachedCredentials(scope)).toBe(false);

    // 2. 慢预注入请求 A（使用 oldCreds 成功）晚于请求 B（自愈写入 newCreds）结束：不能把缓存覆写回 oldCreds。
    mod.setCachedCredentials(scope, oldCreds);
    let releaseSlowA!: () => void;
    const slowAGate = new Promise<void>((resolve) => { releaseSlowA = resolve; });
    const overwriteRaceRunner = (async (_svn: string, args: string[]) => {
      if (args[0] === 'log' && args.includes('old-pass')) {
        await slowAGate;
        return runResult({ stdout: 'log-body', exitCode: 0 });
      }
      if (args[0] === 'info' && args.includes('new-pass')) {
        return runResult({ stdout: 'info-ok', exitCode: 0 });
      }
      return runResult({ exitCode: 1, stderr: 'svn: E170001: Authentication failed' });
    }) as Runner;
    const slowAPromise = runOrThrowWithRunner('svn', ['log', '--', 'https://svn.example.com/repo@'], mod.authRunOptions(scope), overwriteRaceRunner);
    await Promise.resolve();
    vscodeMock.results.push('alice', 'new-pass');
    const fastB = await runOrThrowWithRunner('svn', ['info', '--', 'https://svn.example.com/repo@'], mod.authRunOptions(scope), overwriteRaceRunner);
    expect(fastB.stdout).toBe('info-ok');
    expect(mod.getCachedCredentials(scope)).toEqual(newCreds);
    releaseSlowA();
    expect((await slowAPromise).stdout).toBe('log-body');
    expect(mod.getCachedCredentials(scope)).toEqual(newCreds);

    // 3. 已取消信号进入时（即使缓存存在）立即抛出 CANCELLED，不触发预注入日志也不调用 runner。
    mod.setCachedCredentials(scope, newCreds);
    const abort = new AbortController();
    abort.abort();
    const linesBeforeCancel = channels.flatMap((c) => c.lines).length;
    const neverCalledRunner = vi.fn() as unknown as Runner;
    await expect(
      runOrThrowWithRunner(
        'svn',
        ['info', '--', 'https://svn.example.com/repo@'],
        { ...mod.authRunOptions(scope, abort.signal), signal: abort.signal },
        neverCalledRunner,
      ),
    ).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(neverCalledRunner).not.toHaveBeenCalled();
    expect(channels.flatMap((c) => c.lines).slice(linesBeforeCancel)).toHaveLength(0);
  });
});
