/**
 * 「切换（换分支或地址）」命令：本地实验仓库（trunk + 从 trunk 复制的
 * branches/dev，两边内容不同）覆盖目标解析、UUID 核对、确认与派发、
 * 按回读结算与冲突回读；派发失败场景用应答固定输出的替身 svn 构造。
 * 命令经 registerCommand 包装调用，与生产的统一错误收口一致。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as vscode from 'vscode';
import { afterEach, beforeEach, afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { OperationRegistry, setOperationRegistryForTest, type OperationRecord, type OperationStore } from '../src/core/operations';
import { WorkspaceLocks } from '../src/core/workspaceLock';
import { openConflictTarget } from '../src/host/commands/conflicts';
import { commandSwitchWorkingCopy } from '../src/host/commands/switch';
import { registerCommand } from '../src/host/commands/registry';
import { format, strings } from '../src/host/i18n';
import { createSvnLab, writeFile, type SvnLab } from './helpers';

const ui = vi.hoisted(() => ({
  config: new Map<string, unknown>(),
  /** 输入框返回值；undefined 表示取消。 */
  input: undefined as string | undefined,
  /** 最近一次输入框的选项（校验 validateInput 用）。 */
  inputOptions: undefined as Record<string, unknown> | undefined,
  /** 模态确认框与「处理冲突」按钮返回的按钮文案；undefined 表示取消。 */
  confirm: undefined as string | undefined,
  /** showWarningMessage 的按序返回队列（同一命令里先确认框、后冲突按钮）。 */
  confirmQueue: [] as Array<string | undefined>,
  information: [] as string[],
  warnings: [] as string[],
  errors: [] as string[],
}));
const logLine = vi.hoisted(() => vi.fn());
const logCommand = vi.hoisted(() => vi.fn(() => vi.fn()));
/** registerCommand 登记的命令处理函数（按命令 ID），测试据此派发。 */
const registered = vi.hoisted(() => new Map<string, unknown>());

vi.mock('vscode', () => ({
  window: {
    showInformationMessage: (message: string) => {
      ui.information.push(message);
      return Promise.resolve(undefined);
    },
    showWarningMessage: (message: string) => {
      ui.warnings.push(message);
      const next = ui.confirmQueue.length > 0 ? ui.confirmQueue.shift() : ui.confirm;
      return Promise.resolve(next);
    },
    showErrorMessage: (message: string) => {
      ui.errors.push(message);
      return Promise.resolve(undefined);
    },
    showInputBox: (options?: Record<string, unknown>) => {
      ui.inputOptions = options;
      return Promise.resolve(ui.input);
    },
    createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
  },
  workspace: {
    getConfiguration: () => ({ get: (key: string, fallback: unknown) => ui.config.get(key) ?? fallback }),
  },
  commands: {
    executeCommand: async () => undefined,
    registerCommand: (id: string, fn: unknown) => {
      registered.set(id, fn);
      return { dispose() {} };
    },
  },
  Uri: { file: (path: string) => ({ scheme: 'file', path, fsPath: path }) },
}));
vi.mock('../src/host/output', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/host/output')>()),
  logLine,
  logCommand,
  showOutput: vi.fn(),
}));
vi.mock('../src/host/commands/conflicts', () => ({ openConflictTarget: vi.fn() }));

const uri = (path: string) => ({ scheme: 'file', path, fsPath: path }) as vscode.Uri;

const lines = () => logLine.mock.calls.map(([line]) => line as string);
const CONFIRM = strings.switchCommand.confirmButton;

function memoryStore(): OperationStore & { records: OperationRecord[] } {
  const records: OperationRecord[] = [];
  return {
    records,
    load: () => records.map((record) => ({ ...record })),
    save(record) {
      const index = records.findIndex((item) => item.operationId === record.operationId);
      if (index >= 0) records[index] = { ...record };
      else records.push({ ...record });
    },
    remove(operationId) {
      const index = records.findIndex((item) => item.operationId === operationId);
      if (index >= 0) records.splice(index, 1);
    },
  };
}

let store: ReturnType<typeof memoryStore>;
let registry: OperationRegistry;
/** 替身 svn 脚本与其数据文件的临时目录。 */
let dir: string;
/** 经 registerCommand 包装的命令派发（与生产同一错误收口）。 */
let dispatch: (u?: vscode.Uri) => Promise<void>;
/** 真实工作副本锁（产品同款 helper）：begin 时取得租约，写入才能按
 * leaseOperationId 显式派发（内存 registry 不带锁组件时没有租约可绑）。 */
let locksDir: string;
let locks: WorkspaceLocks;
let helperDir: string;
let helperPath: string;

beforeAll(() => {
  helperDir = realpathSync(mkdtempSync(join(tmpdir(), 'svn-anywhere-switch-helper-')));
  helperPath = join(helperDir, 'workspace-lock');
  execFileSync(process.env.CC || 'cc', ['src/native/workspace-lock.c', '-o', helperPath]);
});

afterAll(() => {
  rmSync(helperDir, { recursive: true, force: true });
});

interface LabLayout {
  lab: SvnLab;
  other: SvnLab;
  /** 检出 trunk 的主工作副本。 */
  wc: string;
  devUrl: string;
  devHead: number;
}

let layout: LabLayout;

/** 建立 trunk 与 branches/dev（dev 上改了同一行）并检出 trunk 主副本。 */
function buildLayout(): LabLayout {
  const lab = createSvnLab('svn-anywhere-switch-');
  const other = createSvnLab('svn-anywhere-switch-other-');
  const seed = lab.checkout('seed');
  writeFile(seed, 'trunk/a.txt', 'base line', true);
  mkdirSync(join(seed, 'branches'));
  lab.svn(['add', '-q', 'branches'], seed);
  lab.svn(['commit', '-q', '-m', 'layout'], seed);
  lab.svn(['copy', '-q', '-m', 'branch', `${lab.repoUrl}/trunk`, `${lab.repoUrl}/branches/dev`]);
  const devWc = join(lab.root, 'dev-wc');
  mkdirSync(devWc);
  lab.svn(['checkout', '-q', `${lab.repoUrl}/branches/dev`, '.'], devWc);
  writeFile(devWc, 'a.txt', 'dev line');
  lab.svn(['commit', '-q', '-m', 'dev change', join(devWc, 'a.txt')]);
  const devHead = Number(lab.svn(['info', '--show-item', 'revision', `${lab.repoUrl}/branches/dev@`]).trim());
  const wc = join(lab.root, 'wc');
  mkdirSync(wc);
  lab.svn(['checkout', '-q', `${lab.repoUrl}/trunk`, '.'], wc);
  return { lab, other, wc, devUrl: `${lab.repoUrl}/branches/dev`, devHead };
}

const localUrl = (path: string): string => layout.lab.svn(['info', '--show-item', 'url', path]).trim();
const localRevision = (path: string): string => layout.lab.svn(['info', '--show-item', 'revision', path]).trim();

beforeEach(() => {
  layout = buildLayout();
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'svn-anywhere-switch-fake-')));
  locksDir = realpathSync(mkdtempSync(join(tmpdir(), 'svn-anywhere-switch-locks-')));
  locks = new WorkspaceLocks(join(locksDir, 'locks'), helperPath);
  store = memoryStore();
  registry = new OperationRegistry(store, locks);
  setOperationRegistryForTest(registry);
  ui.config.clear();
  ui.input = undefined;
  ui.inputOptions = undefined;
  ui.confirm = undefined;
  ui.confirmQueue = [];
  ui.information = [];
  ui.warnings = [];
  ui.errors = [];
  logLine.mockReset();
  logCommand.mockReset().mockImplementation(() => vi.fn());
  vi.mocked(openConflictTarget).mockReset();
  // 经 registerCommand 包装派发（与生产同一错误收口路径）。
  registered.clear();
  registerCommand({ subscriptions: [] } as unknown as vscode.ExtensionContext, 'svnAnywhere.switchWorkingCopy', commandSwitchWorkingCopy, 'merge');
  dispatch = (u?: vscode.Uri) => (registered.get('svnAnywhere.switchWorkingCopy') as (x?: vscode.Uri) => Promise<void>)(u);
});

afterEach(() => {
  setOperationRegistryForTest(undefined);
  layout.lab.cleanup();
  layout.other.cleanup();
  rmSync(dir, { recursive: true, force: true });
  rmSync(locksDir, { recursive: true, force: true });
});

/** 应答固定输出的替身 svn：本地身份与远端目标同仓库，switch 一律失败。 */
function writeFakeSvn(): string {
  const local = join(dir, 'info-local.txt');
  const remote = join(dir, 'info-remote.xml');
  writeFileSync(local, [
    'URL: https://svn.example.com/repos/trunk',
    'Repository Root: https://svn.example.com/repos',
    'Repository UUID: 11111111-2222-3333-4444-555555555555',
    'Revision: 7',
    'Node Kind: directory',
    '',
  ].join('\n'));
  writeFileSync(remote, [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<info>',
    '<entry kind="dir" revision="12" path="">',
    '<url>https://svn.example.com/repos/branches/dev</url>',
    '<relative-url>^/branches/dev</relative-url>',
    '<repository>',
    '<root>https://svn.example.com/repos</root>',
    '<uuid>11111111-2222-3333-4444-555555555555</uuid>',
    '</repository>',
    '<commit revision="4">',
    '<author>alice</author>',
    '</commit>',
    '</entry>',
    '</info>',
    '',
  ].join('\n'));
  const path = join(dir, 'fake-svn');
  writeFileSync(path, [
    '#!/bin/sh',
    'case "$1" in',
    '  info)',
    '    case "$2" in',
    `      --xml) cat ${shellQuote(remote)} ;;`,
    `      *) cat ${shellQuote(local)} ;;`,
    '    esac ;;',
    '  status)',
    "    echo '<?xml version=\"1.0\" encoding=\"UTF-8\"?>'",
    "    echo '<status></status>' ;;",
    '  switch)',
    "    echo 'svn: E195012: This operation requires a target that is related to the switch target' >&2",
    '    exit 1 ;;',
    'esac',
    '',
  ].join('\n'), { mode: 0o755 });
  return path;
}

/** 单引号包裹 shell 参数（本测试的路径不含单引号）。 */
function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

describe('切换命令的目标解析与确认', () => {
  it('输入 ^/branches/dev 切换成功：URL 变为分支、revision 为确认时读到的修订、记录移除', async () => {
    ui.input = '^/branches/dev';
    ui.confirm = CONFIRM;
    await dispatch(uri(layout.wc));
    expect(localUrl(layout.wc)).toBe(layout.devUrl);
    expect(localRevision(layout.wc)).toBe(String(layout.devHead));
    expect(await registry.loadAllRecords()).toEqual([]);
    expect(ui.information).toHaveLength(1);
    expect(ui.information[0]).toContain(layout.devUrl);
    expect(ui.information[0]).toContain(`r${layout.devHead}`);
    expect(ui.information[0]).toContain('外部定义未随切换更新');
    expect(ui.errors).toEqual([]);
  });

  it('输入完整 URL 同样切换成功', async () => {
    ui.input = layout.devUrl;
    ui.confirm = CONFIRM;
    await dispatch(uri(layout.wc));
    expect(localUrl(layout.wc)).toBe(layout.devUrl);
    expect(localRevision(layout.wc)).toBe(String(layout.devHead));
    expect(await registry.loadAllRecords()).toEqual([]);
  });

  it('目标在另一个仓库（UUID 不同）时确认前被拒绝，不弹确认框、不登记操作', async () => {
    ui.input = layout.other.repoUrl;
    ui.confirm = CONFIRM;
    await dispatch(uri(layout.wc));
    // 确认框的 message 也走 showWarningMessage：只出现 UUID 拒绝一条说明没进确认。
    expect(ui.warnings).toEqual([strings.switchCommand.uuidMismatch]);
    expect(ui.errors).toEqual([]);
    expect(localUrl(layout.wc)).toBe(`${layout.lab.repoUrl}/trunk`);
    expect(await registry.loadAllRecords()).toEqual([]);
  });

  it('取消确认时不派发命令，副本保持原地址', async () => {
    ui.input = '^/branches/dev';
    await dispatch(uri(layout.wc));
    expect(localUrl(layout.wc)).toBe(`${layout.lab.repoUrl}/trunk`);
    expect(await registry.loadAllRecords()).toEqual([]);
    // 确认框出现过（message 走 showWarningMessage），但没有执行切换。
    expect(ui.warnings).toHaveLength(1);
    expect(ui.warnings[0]).toContain(layout.devUrl);
  });

  it('右键目标是文件时提示仅支持目录，不进入目标输入', async () => {
    await dispatch(uri(join(layout.wc, 'a.txt')));
    expect(ui.information).toEqual([strings.switchCommand.dirOnly]);
    expect(ui.inputOptions).toBeUndefined();
    expect(localUrl(layout.wc)).toBe(`${layout.lab.repoUrl}/trunk`);
  });

  it('输入含空格的 ^/a b 时输入框校验返回错误消息，不派发命令', async () => {
    ui.input = '^/a b';
    await dispatch(uri(layout.wc));
    const validate = ui.inputOptions?.validateInput as ((value: string) => string | undefined) | undefined;
    expect(typeof validate).toBe('function');
    const rejection = validate?.('^/a b');
    expect(typeof rejection).toBe('string');
    expect(rejection).toContain('%XX');
    expect(localUrl(layout.wc)).toBe(`${layout.lab.repoUrl}/trunk`);
    expect(await registry.loadAllRecords()).toEqual([]);
  });
});

describe('切换命令的失败结算与冲突回读', () => {
  it('派发失败且回读未变化时记录被移除，错误原样呈现', async () => {
    ui.config.set('svnPath', writeFakeSvn());
    ui.input = '^/branches/dev';
    ui.confirm = CONFIRM;
    await dispatch(uri(layout.wc));
    // 回读确认 URL 未变：按未生效结算，记录移除、错误收口呈现。
    expect(await registry.loadAllRecords()).toEqual([]);
    expect(ui.errors).toHaveLength(1);
    expect(ui.errors[0]).toContain('E195012');
  });

  it('本地修改与目标改到同一行时切换产生冲突，提供处理冲突按钮并打开冲突面板', async () => {
    writeFile(layout.wc, 'a.txt', 'local line');
    ui.input = '^/branches/dev';
    // 第一次弹窗是确认框，第二次是冲突提示的处理冲突按钮。
    ui.confirmQueue = [CONFIRM, strings.switchCommand.buttonResolveConflicts];
    await dispatch(uri(layout.wc));
    expect(localUrl(layout.wc)).toBe(layout.devUrl);
    // 切换成功（退出码 0）：记录按完成结算移除。
    expect(await registry.loadAllRecords()).toEqual([]);
    // 有冲突时只弹一个带处理入口的警告，完成信息并入其中，不另弹信息提示。
    expect(ui.information).toHaveLength(0);
    // 确认框与冲突提示都走 showWarningMessage：确认文案在前，冲突提示在后。
    expect(ui.warnings).toHaveLength(2);
    expect(ui.warnings[1]).toBe(format(strings.switchCommand.conflictHint, {
      url: layout.devUrl, revision: String(layout.devHead), count: '1',
    }));
    expect(openConflictTarget).toHaveBeenCalledWith({
      wcRoot: layout.wc,
      scopeRelPath: '.',
      source: 'switch',
      // 三个上下文字段都取自确认与执行时已持有的值：切换前的本地 URL、
      // 解析后的目标 URL 与确认时固定的 revision。
      context: {
        sourceUrl: `${layout.lab.repoUrl}/trunk`,
        targetUrl: layout.devUrl,
        revision: layout.devHead,
      },
    });
  });

  it('没有冲突时不弹冲突提示', async () => {
    ui.input = '^/branches/dev';
    ui.confirm = CONFIRM;
    await dispatch(uri(layout.wc));
    // 确认框本身走 showWarningMessage：warnings 里只应有确认文案，没有冲突提示。
    expect(ui.warnings).toHaveLength(1);
    expect(ui.warnings[0]).toContain('将以固定');
    expect(openConflictTarget).not.toHaveBeenCalled();
    expect(lines().join('\n')).toContain(format(strings.switchCommand.reviewed, {
      url: layout.devUrl,
      revision: String(layout.devHead),
    }));
  });
});
