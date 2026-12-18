/**
 * E155004 引导按钮「执行清理」的回归测试：写入命令以残留锁失败结算为
 * unknown 后，点击弹窗按钮应转入该记录的专用恢复入口，且回扫带着用户
 * 的清理请求（svn 已断言副本有锁，不依赖 status 启发式）；无关联记录
 * 时维持普通清理派发，互斥矩阵不放宽。
 *
 * 主夹具是真实中断锁形态：WC_LOCK 行 (wc_id, '', -1)——副本根目录的
 * local_dir_relpath 为空串（另可伴随被锁子目录的行），svn status 会显示
 * L 并在 --xml 输出 wc-locked="true"，svn cleanup 正常清除。另有一组
 * 用例故意用 (wc_id, '.', -1)：这是 svn 自身不会写出的行形态，update 仍报
 * E155004，但 status 完全不报告锁——用它验证弹窗显式请求的清理不受
 * status 启发式影响。恢复回扫读取的 status 全部走真实 svn；svn 执行层
 * 仅在「清理自身失败」用例对 cleanup 注入替身错误。
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const vscodeMock = vi.hoisted(() => ({
  information: [] as string[],
  warning: [] as string[],
  error: [] as Array<unknown[]>,
  /** showErrorMessage 的应答按钮；undefined 表示取消。 */
  errorMessageResult: undefined as string | undefined,
  /** showWarningMessage（含模态确认框）按队列应答；耗尽后 undefined（取消）。 */
  warningQueue: [] as Array<string | undefined>,
  inputBoxResult: undefined as string | undefined,
  /** showQuickPick 按序号选择恢复入口列表项；undefined 表示取消。 */
  quickPickChoice: undefined as number | undefined,
  quickPickItems: [] as Array<{ label: string; description?: string; detail?: string }>,
  registered: [] as Array<{
    id: string;
    handler: (uri?: unknown, uris?: unknown[]) => unknown;
    disposable: { disposed: boolean; dispose: () => void };
  }>,
  activeCommandIds: new Set<string>(),
  executedCommands: [] as Array<[string, ...unknown[]]>,
  /** cleanup 是否注入失败；默认转发真实 svn cleanup。 */
  failCleanup: false,
}));

vi.mock('vscode', () => ({
  ProgressLocation: { Notification: 15, Window: 10 },
  window: {
    createOutputChannel: () => {
      const channel = {
        lines: [] as string[],
        shows: [] as boolean[],
        appendLine(line: string) { channel.lines.push(line); },
        show(preserveFocus: boolean) { channel.shows.push(preserveFocus); },
        dispose() {},
      };
      return channel;
    },
    showInformationMessage: (message: string) => {
      vscodeMock.information.push(message);
      return Promise.resolve(undefined);
    },
    showWarningMessage: (message: string, ...items: unknown[]) => {
      const rendered = items.length > 0 ? `${message}|${items.join(',')}` : message;
      vscodeMock.warning.push(rendered);
      return Promise.resolve(vscodeMock.warningQueue.shift());
    },
    showErrorMessage: (message: string, ...items: string[]) => {
      vscodeMock.error.push([message, ...items]);
      return Promise.resolve(vscodeMock.errorMessageResult);
    },
    showQuickPick: (items: Array<{ label: string }>) => {
      vscodeMock.quickPickItems = items;
      const index = vscodeMock.quickPickChoice;
      return Promise.resolve(index === undefined ? undefined : items[index]);
    },
    showInputBox: () => Promise.resolve(vscodeMock.inputBoxResult),
    showOpenDialog: () => Promise.resolve(undefined),
    withProgress: (_options: unknown, task: (progress: unknown, token: unknown) => Promise<unknown>) =>
      Promise.resolve(task({}, { onCancellationRequested: () => undefined, isCancellationRequested: false })),
    get activeTextEditor() { return undefined; },
  },
  workspace: {
    getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }),
  },
  Uri: {
    file: (fsPath: string) => ({ fsPath, scheme: 'file' }),
  },
  commands: {
    executeCommand: (id: string, ...rest: unknown[]) => {
      vscodeMock.executedCommands.push([id, ...rest] as [string, ...unknown[]]);
      const found = vscodeMock.registered.find((entry) => entry.id === id);
      const [, second] = rest as [unknown, unknown[] | undefined];
      return found ? Promise.resolve(found.handler(rest[0], second)) : Promise.resolve(undefined);
    },
    registerCommand: (id: string, handler: (uri?: unknown) => unknown) => {
      if (vscodeMock.activeCommandIds.has(id)) {
        throw new Error(`command '${id}' already exists`);
      }
      vscodeMock.activeCommandIds.add(id);
      const disposable = {
        disposed: false,
        dispose() {
          vscodeMock.activeCommandIds.delete(id);
          disposable.disposed = true;
        },
      };
      vscodeMock.registered.push({ id, handler, disposable });
      return disposable;
    },
  },
}));

vi.mock('../src/core/svnCli', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/svnCli')>();
  return {
    ...actual,
    runOrThrow: vi.fn(async (svnPath: string, args: string[], options = {}) => {
      if (args[0] === 'cleanup' && vscodeMock.failCleanup) {
        throw new SvnError({
          message: 'svn: E155004: cleanup failed (stub)',
          command: args,
          exitCode: 1,
          stderr: 'svn: E155004: cleanup failed (stub)',
          code: 'E155004',
        });
      }
      return actual.runOrThrow(svnPath, args, options);
    }),
  };
});

import { SvnError } from '../src/core/errors';
import { getOperationRegistry, setOperationRegistryForTest } from '../src/core/operations';
import { registerAllCommands } from '../src/host/commands/index';
import { performUpdatePaths } from '../src/host/commands/update';
import { setCleanupRecoveryContinuation, showCommandError } from '../src/host/commands/registry';
import { disposeOutputChannel, resetOutputState } from '../src/host/output';
import { strings } from '../src/host/i18n';
import { createSvnLab, writeFile, type SvnLab } from './helpers';

const KEEP = '保留现状并结束恢复';
const REPAIR = '清理后重新回扫';
const CLEANUP_BUTTON = strings.error.buttonCleanup;
const BUSY_WARNING_PATTERN = /未完成操作（unknown）/;

const flushAsync = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** 真实 svn 夹具较慢，统一放宽异步等待窗口。 */
const WAIT_OPTIONS = { timeout: 15_000, interval: 200 };

async function runCommand(id: string, fsPath?: string): Promise<void> {
  const found = vscodeMock.registered.find((entry) => entry.id === id);
  if (!found) throw new Error(`命令未注册：${id}`);
  await found.handler(fsPath === undefined ? undefined : { fsPath, scheme: 'file' });
}

/**
 * 向工作副本的 wc.db 插入 WC_LOCK 行。relpath 传 '' 是 svn 中断留下的
 * 真实形态（副本根被锁，status 报 wc-locked）；'.' 是 svn 自身不会写出的
 * 行形态（仅让 update 报 E155004，status 不报告锁）。
 */
function insertLock(wc: string, relpath: '' | '.'): void {
  const db = join(wc, '.svn', 'wc.db');
  const wcId = execFileSync('sqlite3', [db, 'select id from WCROOT order by id limit 1;'], { encoding: 'utf8' }).trim();
  execFileSync('sqlite3', [db, `insert into WC_LOCK (wc_id, local_dir_relpath, locked_levels) values (${wcId}, '${relpath}', -1);`]);
}

function lockRows(wc: string): string {
  const db = join(wc, '.svn', 'wc.db');
  return execFileSync('sqlite3', [db, 'select wc_id, local_dir_relpath, locked_levels from WC_LOCK;'], { encoding: 'utf8' }).trim();
}

/** 真实 svn status --xml（与恢复回扫同参数），用于锁形态的前置校验。 */
function realStatusXml(wc: string): string {
  return execFileSync('svn', ['status', '--xml', '--ignore-externals', '.'], { cwd: wc, encoding: 'utf8' });
}

/**
 * 触发一次以 E155004 失败的右键更新（与命令入口同一执行链），返回抛出的
 * 错误对象（executeRecordedWrite 已把它与 unknown 记录关联）。
 */
async function failUpdateWithLock(wc: string): Promise<unknown> {
  let thrown: unknown;
  try {
    await performUpdatePaths(wc, ['.'], '.', 'svn', {});
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(SvnError);
  expect((thrown as SvnError).code).toBe('E155004');
  const restriction = getOperationRegistry().writeRestriction(wc);
  expect(restriction?.phase).toBe('unknown');
  expect(restriction?.writeAction).toBe('update');
  return thrown;
}

/** 弹窗点击引导路径：应答「执行清理」，恢复确认框按队列应答。 */
function armGuideClick(): void {
  vscodeMock.errorMessageResult = CLEANUP_BUTTON;
}

/** 点击弹窗按钮并等待该记录被结算移除（恢复回扫完成的收敛点）。
 * 先让弹窗按钮的微任务链启动（恢复回扫发出真实 svn 调用），再进入等待；
 * waitFor 回调用返回布尔表达轮询条件，避免在轮询里抛断言错误。 */
async function clickCleanupAndWait(wc: string, thrown: unknown, kind: 'update' | 'other'): Promise<void> {
  showCommandError(thrown, kind);
  await flushAsync();
  const registry = getOperationRegistry();
  // 显式轮询：每次让出事件循环（真实 svn 子进程与 promise 链推进），
  // 直到该记录被结算移除；不用 vi.waitFor（其轮询对本链路不稳定）。
  const deadline = Date.now() + 15_000;
  while (registry.writeRestriction(wc) !== undefined) {
    if (Date.now() > deadline) {
      throw new Error('恢复回扫未在 15 秒内完成');
    }
    await flushAsync();
  }
}

let lab: SvnLab;
let wcRoot = '';
let wcB = '';

beforeEach(async () => {
  disposeOutputChannel();
  resetOutputState();
  vscodeMock.information.length = 0;
  vscodeMock.warning.length = 0;
  vscodeMock.error.length = 0;
  vscodeMock.errorMessageResult = undefined;
  vscodeMock.warningQueue = [];
  vscodeMock.inputBoxResult = undefined;
  vscodeMock.quickPickChoice = undefined;
  vscodeMock.quickPickItems = [];
  vscodeMock.registered.length = 0;
  vscodeMock.activeCommandIds.clear();
  vscodeMock.executedCommands.length = 0;
  vscodeMock.failCleanup = false;
  lab = createSvnLab('svn-anywhere-lockrec-');
  wcRoot = lab.checkout('wcA');
  wcB = lab.checkout('wcB');
  writeFile(wcRoot, 'a.txt', 'a\n');
  // 真实命令总表：executeCommand 分发到注册的 handler（恢复接续经 index 注入）。
  // globalState 用内存实现：initializeOperationStore 会以它构造 memento 存储，
  // load/save 必须一致，否则恢复入口的记录列表读不到命令登记的记录。
  const memento = new Map<string, unknown>();
  const context = {
    subscriptions: [],
    extensionUri: { fsPath: wcRoot },
    globalState: {
      get: (key: string, fallback?: unknown) => (memento.has(key) ? memento.get(key) : fallback),
      update: async (key: string, value: unknown) => { memento.set(key, value); },
    },
  } as never;
  await registerAllCommands(context);
});

afterEach(() => {
  // 让全局注册表随用例丢弃（内存模式无外部状态）。
  setOperationRegistryForTest(undefined);
  lab.cleanup();
});

describe('E155004 引导按钮「执行清理」', () => {
  it.each([true, false])('清理后根节点仍 incomplete，显式同意补完更新=%s', async (resume) => {
    writeFile(wcB, 'remote.txt', 'remote', true);
    lab.svn(['commit', '-m', 'remote'], wcB);
    insertLock(wcRoot, '');
    await failUpdateWithLock(wcRoot);
    execFileSync('sqlite3', [join(wcRoot, '.svn', 'wc.db'),
      "update NODES set presence='incomplete' where local_relpath='' and op_depth=0;"]);
    expect(realStatusXml(wcRoot)).toContain('item="incomplete"');
    vscodeMock.quickPickChoice = 0;
    vscodeMock.warningQueue = resume ? [REPAIR, '更新至 HEAD 并回扫', KEEP] : [REPAIR];
    await runCommand('svnAnywhere.recoverOperation', wcRoot);
    expect(vscodeMock.warning.some((m) => m.includes('更新至 HEAD 并回扫'))).toBe(true);
    expect(realStatusXml(wcRoot).includes('item="incomplete"')).toBe(!resume);
    expect(Boolean(getOperationRegistry().writeRestriction(wcRoot))).toBe(!resume);
    if (resume) expect(lab.svn(['cat', 'remote.txt'], wcRoot)).toBe('remote');
  });

  it('真实形态残留锁：点击后进恢复入口，真实清理、读回并保留现状解锁', async () => {
    // 真实中断锁形态（根目录 local_dir_relpath 为空串）。
    insertLock(wcRoot, '');
    // 前置校验：夹具必须让真实 status 报告 wc-locked，防止悄悄退回错误形态。
    expect(realStatusXml(wcRoot)).toContain('wc-locked="true"');
    const thrown = await failUpdateWithLock(wcRoot);
    // 点击「执行清理」→ 恢复回扫（status 真实读取）→ 确认外部进程退出（点
    // 「清理后重新回扫」）→ 真实 svn cleanup → 读回干净 → 确认保留现状。
    armGuideClick();
    vscodeMock.warningQueue = [REPAIR, KEEP];
    await clickCleanupAndWait(wcRoot, thrown, 'update');
    const registry = getOperationRegistry();
    // 清理由真实 svn cleanup 完成。
    expect(lockRows(wcRoot)).toBe('');
    expect(registry.pendingForWcRoot(wcRoot).filter((record) => record.phase !== 'done')).toEqual([]);
    expect(vscodeMock.warning.some((m) => m.includes(REPAIR))).toBe(true);
    expect(vscodeMock.warning.some((m) => m.includes(KEEP))).toBe(true);
    // 解锁后的更新不再被拒：右键更新正常派发（无 busy 警告）。
    await runCommand('svnAnywhere.update', join(wcRoot, 'a.txt'));
    expect(vscodeMock.warning.some((m) => BUSY_WARNING_PATTERN.test(m))).toBe(false);
  });

  it('复现缺陷：无接续钩子时点击后派发普通清理并被 unknown 记录拒绝', async () => {
    insertLock(wcRoot, '');
    const thrown = await failUpdateWithLock(wcRoot);
    // 模拟修复前行为：卸载接续钩子后按钮只能派发普通清理命令。
    setCleanupRecoveryContinuation(undefined);
    armGuideClick();
    showCommandError(thrown, 'update');
    // cleanup 命令链（commandCleanup → beginDailyWrite 拒绝）异步落定。
    await vi.waitFor(() => vscodeMock.warning.some((m) => BUSY_WARNING_PATTERN.test(m)), WAIT_OPTIONS);
    expect(vscodeMock.executedCommands.some(([id]) => id === 'svnAnywhere.cleanup')).toBe(true);
    // 缺陷证据：恢复确认框没有出现，WC_LOCK 与 unknown 记录都保留。
    expect(vscodeMock.warning.some((m) => m.includes(REPAIR))).toBe(false);
    expect(vscodeMock.warning.some((m) => m.includes(KEEP))).toBe(false);
    expect(lockRows(wcRoot)).not.toBe('');
    expect(getOperationRegistry().writeRestriction(wcRoot)?.phase).toBe('unknown');
  });

  it('status 读不出锁的夹具形态 + 弹窗清理请求：仍弹「清理后重新回扫」并清锁', async () => {
    // (wc_id, '.', -1) 是 svn 自身不会写出的行形态：update 报 E155004，
    // 但 status 不报告 wc-locked——验证显式清理请求独立于 status 启发式。
    insertLock(wcRoot, '.');
    expect(realStatusXml(wcRoot)).not.toContain('wc-locked');
    const thrown = await failUpdateWithLock(wcRoot);
    armGuideClick();
    vscodeMock.warningQueue = [REPAIR, KEEP];
    await clickCleanupAndWait(wcRoot, thrown, 'update');
    expect(vscodeMock.warning.some((m) => m.includes(REPAIR))).toBe(true);
    expect(vscodeMock.warning.some((m) => m.includes(KEEP))).toBe(true);
    // 清理由真实 svn cleanup 完成（该行形态同样可被清除）。
    expect(lockRows(wcRoot)).toBe('');
    // 解锁后的更新不再被拒。
    await runCommand('svnAnywhere.update', join(wcRoot, 'a.txt'));
    expect(vscodeMock.warning.some((m) => BUSY_WARNING_PATTERN.test(m))).toBe(false);
  });

  it('同夹具走右键恢复入口（不传标志）：不进入清理分支，行为与现状一致', async () => {
    insertLock(wcRoot, '.');
    const thrown = await failUpdateWithLock(wcRoot);
    expect(thrown).toBeInstanceOf(SvnError);
    // 右键「查看与恢复未完成操作」：QuickPick 选第一条（该 unknown 记录）。
    // 回扫没有清理请求，status 读不出锁（'.'形态不报告）→ 不进清理分支，
    // 与现状一致：直接读回现状，弹「保留现状并结束恢复」。
    vscodeMock.quickPickChoice = 0;
    vscodeMock.warningQueue = [KEEP];
    await runCommand('svnAnywhere.recoverOperation', wcRoot);
    await vi.waitFor(() => vscodeMock.warning.some((m) => m.includes(KEEP)), WAIT_OPTIONS);
    expect(vscodeMock.warning.some((m) => m.includes(REPAIR))).toBe(false);
    // 没有清理：锁行保留；用户确认保留现状后记录结算，写限制解除。
    expect(lockRows(wcRoot)).not.toBe('');
    const registry = getOperationRegistry();
    expect(registry.pendingForWcRoot(wcRoot).filter((record) => record.phase !== 'done')).toEqual([]);
  });

  it('引导路径在第一个确认框取消：不清理，记录与写限制保留', async () => {
    insertLock(wcRoot, '.');
    const thrown = await failUpdateWithLock(wcRoot);
    armGuideClick();
    vscodeMock.warningQueue = [undefined]; // 用户取消第一个确认框
    showCommandError(thrown, 'update');
    await flushAsync();
    const registry = getOperationRegistry();
    expect(registry.writeRestriction(wcRoot)?.phase).toBe('unknown');
    // 没有派发清理：WC_LOCK 仍在。
    expect(lockRows(wcRoot)).not.toBe('');
    expect(vscodeMock.warning.some((m) => m.includes(KEEP))).toBe(false);
  });

  it('清理成功后在第二个确认框取消：锁已清但记录保留，后续更新仍被拒', async () => {
    insertLock(wcRoot, '.');
    const thrown = await failUpdateWithLock(wcRoot);
    armGuideClick();
    vscodeMock.warningQueue = [REPAIR, undefined]; // 第二个确认框取消
    showCommandError(thrown, 'update');
    // 恢复中真实 cleanup 执行（清掉 '.'形态锁行），但用户取消保留现状确认。
    await vi.waitFor(() => lockRows(wcRoot) === '', WAIT_OPTIONS);
    const registry = getOperationRegistry();
    expect(registry.writeRestriction(wcRoot)?.phase).toBe('unknown');
    // 锁已清但 unknown 记录仍在：再次更新被互斥拒绝（矩阵未放宽）。
    await runCommand('svnAnywhere.update', join(wcRoot, 'a.txt'));
    expect(vscodeMock.warning.some((m) => BUSY_WARNING_PATTERN.test(m))).toBe(true);
  });

  it('清理自身失败：错误经统一收口呈现，记录仍 unknown、写限制保留', async () => {
    insertLock(wcRoot, '.');
    const thrown = await failUpdateWithLock(wcRoot);
    vscodeMock.failCleanup = true;
    armGuideClick();
    vscodeMock.warningQueue = [REPAIR];
    showCommandError(thrown, 'update');
    // 恢复流程中 cleanup 抛错 → 钩子 catch → showCommandError 统一收口再弹窗。
    await vi.waitFor(() => vscodeMock.error.length > 1, WAIT_OPTIONS);
    const recoveryErrorDialog = vscodeMock.error.at(-1) as unknown[];
    expect(recoveryErrorDialog[0]).toContain('E155004');
    const registry = getOperationRegistry();
    expect(registry.writeRestriction(wcRoot)?.phase).toBe('unknown');
    expect(lockRows(wcRoot)).not.toBe('');
    expect(vscodeMock.warning.some((m) => m.includes(KEEP))).toBe(false);
  });

  it('添加以 E155004 失败：点击清理同样转入恢复入口', async () => {
    writeFile(wcRoot, 'new.txt', 'x\n');
    insertLock(wcRoot, '.');
    const { commandAdd } = await import('../src/host/commands/add');
    let thrown: unknown;
    try {
      await commandAdd({ fsPath: join(wcRoot, 'new.txt'), scheme: 'file' } as never);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as SvnError)?.code).toBe('E155004');
    const registry = getOperationRegistry();
    expect(registry.writeRestriction(wcRoot)?.writeAction).toBe('add');
    expect(registry.writeRestriction(wcRoot)?.phase).toBe('unknown');
    armGuideClick();
    vscodeMock.warningQueue = [REPAIR, KEEP];
    await clickCleanupAndWait(wcRoot, thrown, 'other');
    expect(lockRows(wcRoot)).toBe('');
    expect(vscodeMock.warning.some((m) => m.includes(KEEP))).toBe(true);
  });

  it('移动以 E155004 失败：点击清理同样转入恢复入口', async () => {
    // 临时仓库没有种子文件：先把 a.txt 纳入版本控制再插锁。
    execFileSync('svn', ['add', '-q', 'a.txt'], { cwd: wcRoot });
    execFileSync('svn', ['commit', '-q', '-m', 'seed a.txt', 'a.txt'], { cwd: wcRoot });
    insertLock(wcRoot, '.');
    vscodeMock.inputBoxResult = join(wcRoot, 'dst.txt');
    const { commandMove } = await import('../src/host/commands/move');
    let thrown: unknown;
    try {
      await commandMove({ fsPath: join(wcRoot, 'a.txt'), scheme: 'file' } as never);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as SvnError)?.code).toBe('E155004');
    const registry = getOperationRegistry();
    expect(registry.writeRestriction(wcRoot)?.writeAction).toBe('move');
    expect(registry.writeRestriction(wcRoot)?.phase).toBe('unknown');
    armGuideClick();
    vscodeMock.warningQueue = [REPAIR, KEEP];
    await clickCleanupAndWait(wcRoot, thrown, 'other');
    expect(lockRows(wcRoot)).toBe('');
    expect(vscodeMock.warning.some((m) => m.includes(KEEP))).toBe(true);
  });

  it('无关联错误 + 副本已有其它 unknown 记录：仍派发普通清理并被拒绝，记录不自动结算', async () => {
    // 其它操作留下的 unknown 记录（与后面的 E155004 错误对象无关联）。
    const registry = getOperationRegistry();
    const begin = await registry.begin({ wcRoot, targetRelPath: '.', nodeKind: 'dir', kind: 'daily' });
    expect(begin.ok).toBe(true);
    await registry.markPhase(begin.ok ? begin.operationId : '', 'unknown');
    // 无关联的 E155004 错误（不经 executeRecordedWrite，WeakMap 无条目）。
    const stderr = "svn: E155004: Working copy 'x' locked.";
    armGuideClick();
    showCommandError(new SvnError({
      message: stderr, command: ['update'], cwd: wcRoot, exitCode: 1, stderr, code: 'E155004',
    }), 'other');
    await flushAsync();
    expect(vscodeMock.executedCommands.some(([id]) => id === 'svnAnywhere.cleanup')).toBe(true);
    expect(vscodeMock.warning.some((m) => BUSY_WARNING_PATTERN.test(m))).toBe(true);
    // 恢复回扫没有发生：无确认框，其它记录不被自动结算。
    expect(vscodeMock.warning.some((m) => m.includes(REPAIR))).toBe(false);
    expect(registry.writeRestriction(wcRoot)?.phase).toBe('unknown');
  });

  it('关联记录已移除而副本上是另一条 unknown 记录：不转入那条记录', async () => {
    insertLock(wcRoot, '');
    const thrown = await failUpdateWithLock(wcRoot);
    const registry = getOperationRegistry();
    const failedId = registry.writeRestriction(wcRoot)?.operationId;
    // 关联记录被外部流程移除（模拟另一窗口已处理）。
    await registry.finish(failedId);
    // 副本上换成另一条 unknown 记录。
    const begin = await registry.begin({ wcRoot, targetRelPath: '.', nodeKind: 'dir', kind: 'daily' });
    await registry.markPhase(begin.ok ? begin.operationId : '', 'unknown');
    armGuideClick();
    showCommandError(thrown, 'update');
    // 关联 ID 不在限制集合里 → 派发普通清理并被另一条记录拒绝。
    await vi.waitFor(() => vscodeMock.warning.some((m) => BUSY_WARNING_PATTERN.test(m)), WAIT_OPTIONS);
    expect(vscodeMock.warning.some((m) => m.includes(REPAIR))).toBe(false);
    expect(registry.writeRestriction(wcRoot)?.operationId).toBe(begin.ok ? begin.operationId : undefined);
  });

  it('其它工作副本不受影响：恢复与清理只落在本副本', async () => {
    insertLock(wcRoot, '.');
    const thrown = await failUpdateWithLock(wcRoot);
    armGuideClick();
    vscodeMock.warningQueue = [REPAIR, KEEP];
    await clickCleanupAndWait(wcRoot, thrown, 'update');
    // wcB 从头到尾没有记录、没有被触碰（本来无锁，仍无锁）。
    const registry = getOperationRegistry();
    expect(registry.writeRestriction(wcB)).toBeUndefined();
    expect(registry.pendingForWcRoot(wcB)).toEqual([]);
    expect(lockRows(wcB)).toBe('');
  });

  it('无关联记录时点击清理直接派发普通清理命令（既有行为保持）', async () => {
    insertLock(wcRoot, '');
    // 无 unknown 记录：错误对象也无关联（不经 executeRecordedWrite）。
    const stderr = "svn: E155004: Working copy 'x' locked.";
    armGuideClick();
    showCommandError(new SvnError({
      message: stderr, command: ['update'], cwd: wcRoot, exitCode: 1, stderr, code: 'E155004',
    }), 'other');
    await flushAsync();
    expect(vscodeMock.executedCommands.some(([id]) => id === 'svnAnywhere.cleanup')).toBe(true);
    // 派发的是普通清理命令：commandCleanup 走完（自身记录随成功结算移除），
    // 真实 svn cleanup 清锁。显式轮询等 finalize 与锁行同时收敛。
    const deadline = Date.now() + 15_000;
    while (getOperationRegistry().writeRestriction(wcRoot) !== undefined || lockRows(wcRoot) !== '') {
      if (Date.now() > deadline) {
        throw new Error('普通清理未在 15 秒内完成');
      }
      await flushAsync();
    }
  });
});
