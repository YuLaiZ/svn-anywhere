/**
 * 「导出目录」命令：本地实验仓库（svnadmin + file://）覆盖目的选择、
 * 路径拦截、覆盖确认、源目录预检（子树缺失文件与未纳管目录）与中途失败
 * 后的记录结算；导出包含已纳管文件的本地修改与未提交新增，不含未纳管
 * 文件和管理目录。
 * 命令经 registerCommand 包装调用，与生产的统一错误收口一致。
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as vscode from 'vscode';
import { afterEach, beforeEach, afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { commandExportDirectory } from '../src/host/commands/exportDir';
import { registerCommand } from '../src/host/commands/registry';
import * as reviewedWrite from '../src/host/commands/reviewedWrite';
import { format, strings } from '../src/host/i18n';
import { OperationRegistry, setOperationRegistryForTest, type OperationRecord, type OperationStore } from '../src/core/operations';
import { WorkspaceLocks } from '../src/core/workspaceLock';
import { createSvnLab, writeFile, type SvnLab } from './helpers';

const ui = vi.hoisted(() => ({
  config: new Map<string, unknown>(),
  /** 目录名输入框返回值；undefined 表示取消。 */
  input: undefined as string | undefined,
  /** 最近一次输入框的选项（读取默认值用）。 */
  inputOptions: undefined as Record<string, unknown> | undefined,
  /** 上级目录选择框返回的目录列表；undefined 表示取消。 */
  openDialog: undefined as string[] | undefined,
  /** 模态确认框返回的按钮文案；undefined 表示取消。 */
  confirm: undefined as string | undefined,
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
      return Promise.resolve(ui.confirm);
    },
    showErrorMessage: (message: string) => {
      ui.errors.push(message);
      return Promise.resolve(undefined);
    },
    showInputBox: (options?: Record<string, unknown>) => {
      ui.inputOptions = options;
      return Promise.resolve(ui.input);
    },
    showOpenDialog: () => Promise.resolve(ui.openDialog === undefined
      ? undefined
      : ui.openDialog.map((path) => ({ scheme: 'file', fsPath: path }))),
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

const uri = (path: string) => ({ scheme: 'file', path, fsPath: path }) as vscode.Uri;

const OVERWRITE = strings.exportDirCommand.overwriteButton;

let store: ReturnType<typeof memoryStore>;
let registry: OperationRegistry;
/** 经 registerCommand 包装的命令派发（与生产同一错误收口）。 */
let dispatch: (u?: vscode.Uri) => Promise<void>;

interface LabLayout {
  lab: SvnLab;
  /** 已纳管源目录（含本地修改、未提交新增与未纳管文件）。 */
  wc: string;
  /** 另一份独立工作副本（目的拦截用例用）。 */
  other: string;
}

let layout: LabLayout;
let scratch: string;
/** 真实工作副本锁（产品同款 helper）：begin 时取得租约，写入才能按
 * leaseOperationId 显式派发（内存 registry 不带锁组件时没有租约可绑）。 */
let locksDir: string;
let locks: WorkspaceLocks;
let helperDir: string;
let helperPath: string;

beforeAll(() => {
  helperDir = realpathSync(mkdtempSync(join(tmpdir(), 'svn-anywhere-export-helper-')));
  helperPath = join(helperDir, 'workspace-lock');
  execFileSync(process.env.CC || 'cc', ['src/native/workspace-lock.c', '-o', helperPath]);
});

afterAll(() => {
  rmSync(helperDir, { recursive: true, force: true });
});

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

/** 建立源副本：a.txt 本地修改、new.txt 未提交新增、unversioned.txt 未纳管。 */
function buildLayout(): LabLayout {
  const lab = createSvnLab('svn-anywhere-export-');
  const wc = lab.checkout('wc');
  writeFile(wc, 'a.txt', 'original', true);
  writeFile(wc, 'sub/b.txt', 'bee', true);
  lab.svn(['commit', '-q', '-m', 'seed'], wc);
  lab.svn(['update', '-q'], wc);
  writeFile(wc, 'a.txt', 'modified');
  writeFile(wc, 'new.txt', 'added', true);
  writeFileSync(join(wc, 'unversioned.txt'), 'junk');
  const other = lab.checkout('other');
  return { lab, wc, other };
}

beforeEach(() => {
  layout = buildLayout();
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'svn-anywhere-export-state-')));
  locksDir = realpathSync(mkdtempSync(join(tmpdir(), 'svn-anywhere-export-locks-')));
  locks = new WorkspaceLocks(join(locksDir, 'locks'), helperPath);
  store = memoryStore();
  registry = new OperationRegistry(store, locks);
  setOperationRegistryForTest(registry);
  ui.config.clear();
  ui.input = undefined;
  ui.openDialog = undefined;
  ui.confirm = undefined;
  ui.information = [];
  ui.warnings = [];
  ui.errors = [];
  logLine.mockReset();
  logCommand.mockReset().mockImplementation(() => vi.fn());
  registered.clear();
  registerCommand({ subscriptions: [] } as unknown as vscode.ExtensionContext, 'svnAnywhere.exportDirectory', commandExportDirectory, 'checkout');
  dispatch = (u?: vscode.Uri) => (registered.get('svnAnywhere.exportDirectory') as (x?: vscode.Uri) => Promise<void>)(u);
});

afterEach(() => {
  vi.restoreAllMocks();
  setOperationRegistryForTest(undefined);
  layout.lab.cleanup();
  rmSync(scratch, { recursive: true, force: true });
  rmSync(locksDir, { recursive: true, force: true });
});

/** 上级目录选 lab.root、目录名用输入框确认后的派发。 */
async function exportTo(parent: string, name: string, source = layout.wc): Promise<void> {
  ui.openDialog = [parent];
  ui.input = name;
  await dispatch(uri(source));
}

describe('导出目录的成功路径', () => {
  it('导出到不存在的新目录：目的含本地修改与未提交新增，不含未纳管文件与管理目录', async () => {
    const destination = join(layout.lab.root, 'out');
    await exportTo(layout.lab.root, 'out');
    expect(existsSync(destination)).toBe(true);
    expect(readFileSync(join(destination, 'a.txt'), 'utf8')).toBe('modified');
    expect(readFileSync(join(destination, 'new.txt'), 'utf8')).toBe('added');
    expect(readFileSync(join(destination, 'sub', 'b.txt'), 'utf8')).toBe('bee');
    expect(existsSync(join(destination, 'unversioned.txt'))).toBe(false);
    expect(existsSync(join(destination, '.svn'))).toBe(false);
    expect(await registry.loadAllRecords()).toEqual([]);
    expect(ui.information).toEqual([format(strings.exportDirCommand.done, { destination })]);
    expect(ui.warnings).toEqual([]);
    expect(ui.errors).toEqual([]);
  });

  it('目录名输入框默认取源目录名', async () => {
    ui.openDialog = [layout.lab.root];
    await dispatch(uri(layout.wc));
    const value = (ui.inputOptions as { value?: string } | undefined)?.value;
    expect(value).toBe('wc');
  });
});

describe('导出目录的覆盖确认', () => {
  it('目的目录已存在时先弹覆盖确认；取消后内容不变、不派发命令', async () => {
    const destination = join(layout.lab.root, 'out');
    mkdirSync(destination);
    writeFileSync(join(destination, 'a.txt'), 'old');
    ui.openDialog = [layout.lab.root];
    ui.input = 'out';
    await dispatch(uri(layout.wc));
    expect(ui.warnings).toEqual([
      format(strings.exportDirCommand.overwriteTitle, { destination }),
    ]);
    expect(readFileSync(join(destination, 'a.txt'), 'utf8')).toBe('old');
    expect(await registry.loadAllRecords()).toEqual([]);
  });

  it('确认覆盖后同名文件被覆盖、其余文件保留', async () => {
    const destination = join(layout.lab.root, 'out');
    mkdirSync(destination);
    writeFileSync(join(destination, 'a.txt'), 'old');
    writeFileSync(join(destination, 'keep.txt'), 'keep');
    ui.confirm = OVERWRITE;
    await exportTo(layout.lab.root, 'out');
    expect(readFileSync(join(destination, 'a.txt'), 'utf8')).toBe('modified');
    expect(readFileSync(join(destination, 'keep.txt'), 'utf8')).toBe('keep');
    expect(await registry.loadAllRecords()).toEqual([]);
  });
});

describe('导出目录的路径拦截', () => {
  it('目的在源目录内部时被拦截，提示重叠原因', async () => {
    await exportTo(layout.wc, 'out');
    expect(ui.information).toEqual(['目的路径与源目录重叠，请选择源目录之外的位置。']);
    expect(await registry.loadAllRecords()).toEqual([]);
    expect(existsSync(join(layout.wc, 'out'))).toBe(false);
  });

  it('目的落在另一份工作副本内时被拦截', async () => {
    await exportTo(layout.other, 'out');
    expect(ui.information).toEqual(['目的路径落在工作副本内，请选择工作副本之外的位置。']);
    expect(await registry.loadAllRecords()).toEqual([]);
  });

  it('目的的上级目录缺失时被拦截', async () => {
    await exportTo(join(layout.lab.root, 'no-such-parent'), 'out');
    expect(ui.information).toEqual(['目的位置的上级目录不存在。']);
    expect(await registry.loadAllRecords()).toEqual([]);
  });
});

describe('导出目录的目录名校验', () => {
  /** 目录名输入框的实时校验函数（未提供时为 undefined）。 */
  function nameValidator(): ((value: string) => string | undefined) | undefined {
    return ui.inputOptions?.validateInput as ((value: string) => string | undefined) | undefined;
  }

  it('目录名输入框实时校验：.、.. 与含路径分隔符的名称给出提示，普通名称与空输入不报错', async () => {
    ui.openDialog = [layout.lab.root];
    await dispatch(uri(layout.wc));
    const validate = nameValidator();
    expect(typeof validate).toBe('function');
    for (const name of ['.', '..', ' . ', 'a/b', 'a\\b']) {
      expect(validate?.(name), name).toBe(strings.exportDirCommand.nameInvalid);
    }
    // 中文、空格、@ 与 # 都是合法目录名；空输入沿用原有处理（确认后静默结束）。
    for (const name of ['out', '发布 记录', 'trunk@2x', 'a#b', '', '   ']) {
      expect(validate?.(name), name).toBeUndefined();
    }
  });

  // `.` 会落到上级目录本身（上级为空时不经确认直接导出进去），`..` 落到更上一级，
  // `a/b` 被当成两级路径；这些都不该在目录名输入处放行。
  it.each(['.', '..', 'a/b', 'a\\b'])('目录名 %s 在输入处被拒绝：提示后结束，不派发命令、不产生目的位置', async (name) => {
    await exportTo(scratch, name);
    expect(ui.information).toEqual([strings.exportDirCommand.nameInvalid]);
    expect(ui.warnings).toEqual([]);
    expect(ui.errors).toEqual([]);
    expect(logCommand).not.toHaveBeenCalled();
    expect(readdirSync(scratch)).toEqual([]);
    expect(await registry.loadAllRecords()).toEqual([]);
  });
});

describe('导出目录的预检与失败结算', () => {
  it('源子树有本地缺失的版本化文件时导出前被拦截并列出缺失文件', async () => {
    writeFile(layout.wc, 'gone.txt', 'x', true);
    rmSync(join(layout.wc, 'gone.txt'));
    const destination = join(layout.lab.root, 'out');
    await exportTo(layout.lab.root, 'out');
    expect(ui.warnings).toHaveLength(1);
    expect(ui.warnings[0]).toContain('gone.txt');
    expect(ui.warnings[0]).toContain('1');
    expect(existsSync(destination)).toBe(false);
    expect(await registry.loadAllRecords()).toEqual([]);
  });

  it('源目录是工作副本里的未纳管目录时导出前被拦截：提示源未纳管，不弹覆盖确认、不登记、不派发命令', async () => {
    // 目的目录已有内容：不拦截的话会走完覆盖确认，导出失败后目的被按「已变化」转入待核对。
    const source = join(layout.wc, 'build');
    writeFile(layout.wc, 'build/out.txt', 'x');
    const destination = join(layout.lab.root, 'out');
    mkdirSync(destination);
    writeFileSync(join(destination, 'keep.txt'), 'keep');
    ui.confirm = OVERWRITE;
    const begin = vi.spyOn(reviewedWrite, 'beginRecordedWrite');
    await exportTo(layout.lab.root, 'out', source);
    expect(ui.information).toEqual([format(strings.exportDirCommand.sourceUnversioned, { source })]);
    expect(ui.warnings).toEqual([]);
    expect(ui.errors).toEqual([]);
    expect(begin).not.toHaveBeenCalled();
    // 只执行了预检的 status，没有派发 svn export。
    expect(logCommand).toHaveBeenCalledTimes(1);
    expect(logCommand).toHaveBeenLastCalledWith('svn', ['status', '--xml', '--ignore-externals', '.'], source, 'checkout');
    expect(await registry.loadAllRecords()).toEqual([]);
    expect(registry.writeRestriction(destination)).toBeUndefined();
    expect(readdirSync(destination)).toEqual(['keep.txt']);
  });

  it('中途失败留下部分内容：错误消息含目的位置，记录保持未决且写入限制命中', async () => {
    // 目的里预先放一个与源同名文件的目录（源里是文件），覆盖导出会在该处报错中断。
    writeFile(layout.wc, 'clash', 'content', true);
    labCommitClash();
    const destination = join(layout.lab.root, 'out');
    mkdirSync(destination);
    mkdirSync(join(destination, 'clash'));
    ui.confirm = OVERWRITE;
    await exportTo(layout.lab.root, 'out');
    // 目的位置已有写出的内容：错误指向目的位置与恢复入口。
    expect(ui.errors).toHaveLength(1);
    expect(ui.errors[0]).toContain(destination);
    // 记录保持未决（结果未知），目的路径的写入限制命中。
    const records = await registry.loadAllRecords();
    expect(records).toHaveLength(1);
    expect(records[0]!.kind).toBe('export');
    expect(records[0]!.phase).toBe('unknown');
    expect(records[0]!.exportIntent?.destinationPath).toBe(destination);
    expect(registry.writeRestriction(destination)?.operationId).toBe(records[0]!.operationId);
    // 部分内容确实保留：字母序在冲突文件之前的文件已写出，clash 仍是目录。
    expect(existsSync(join(destination, 'a.txt'))).toBe(true);
    expect(statSync(join(destination, 'clash')).isDirectory()).toBe(true);
  });
});

/** 当前进程是否以 root 运行：root 不受权限位约束，chmod 000 构造不出 EACCES。 */
const isRoot = process.getuid?.() === 0;

/**
 * 只拦截 export 的替身 svn，以非零退出；其余子命令转发给真实 svn。export
 * 失败时按 residue 在目的位置留现场：不留（目的位置不存在）、留下部分
 * 内容后把目的目录或它的上级目录改成 000（模拟回读时权限不足）。
 */
function writeExportStub(residue: 'none' | 'destination' | 'parent'): void {
  const path = join(scratch, 'stub-svn');
  const leaves = residue === 'none'
    ? ['echo "svn: E170000: stub export failure" >&2']
    : [
      'mkdir -p "$destination"',
      'echo partial > "$destination/a.txt"',
      residue === 'destination' ? 'chmod 000 "$destination"' : 'chmod 000 "$(dirname "$destination")"',
    ];
  writeFileSync(path, [
    '#!/bin/sh',
    'if [ "$1" != "export" ]; then',
    '  exec svn "$@"',
    'fi',
    'for argument in "$@"; do destination="$argument"; done',
    ...leaves,
    'exit 1',
    '',
  ].join('\n'), { mode: 0o755 });
  ui.config.set('svnPath', path);
}

/** 恢复用例改成 000 的目录：清理临时目录前它必须可读。 */
function unlock(path: string): void {
  try {
    chmodSync(path, 0o755);
  } catch {
    // 目录不存在时无需恢复。
  }
}

describe('导出目录的回读结算', () => {
  it('导出失败且目的位置不存在：按未生效结算，记录移除、错误原样呈现', async () => {
    writeExportStub('none');
    const destination = join(scratch, 'out');
    await exportTo(scratch, 'out');
    expect(existsSync(destination)).toBe(false);
    expect(ui.errors).toEqual(['svn: E170000: stub export failure']);
    expect(await registry.loadAllRecords()).toEqual([]);
    expect(registry.writeRestriction(destination)).toBeUndefined();
  });

  // 目的位置已有写出的内容而回读读不了（EACCES）时，不能按「未生效」结算：
  // 记录保持待核对，写入限制保留，错误指向目的位置。
  // 目的位置已有写出的内容而回读读不了（EACCES）时，不能按「未生效」结算：
  // 记录保持待核对，写入限制保留，错误指向目的位置。
  it.skipIf(isRoot)('回读时列不出目的目录（EACCES）：按结果未知结算，记录与写入限制保留', async () => {
    writeExportStub('destination');
    const destination = join(scratch, 'out');
    try {
      await exportTo(scratch, 'out');
      expect(ui.errors).toHaveLength(1);
      expect(ui.errors[0]).toContain(destination);
      expect(ui.errors[0]).not.toContain('退出码');
      const records = await registry.loadAllRecords();
      expect(records).toHaveLength(1);
      expect(records[0]!.kind).toBe('export');
      expect(records[0]!.phase).toBe('unknown');
      expect(registry.writeRestriction(destination)?.operationId).toBe(records[0]!.operationId);
    } finally {
      unlock(destination);
    }
  });

  it.skipIf(isRoot)('回读时 stat 不到目的位置（上级目录 EACCES）：同样按结果未知结算', async () => {
    const parent = join(scratch, 'locked');
    mkdirSync(parent);
    writeExportStub('parent');
    const destination = join(parent, 'out');
    try {
      await exportTo(parent, 'out');
      expect(ui.errors).toHaveLength(1);
      expect(ui.errors[0]).toContain(destination);
      expect(ui.errors[0]).not.toContain('退出码');
      const records = await registry.loadAllRecords();
      expect(records).toHaveLength(1);
      expect(records[0]!.phase).toBe('unknown');
      expect(registry.writeRestriction(destination)?.operationId).toBe(records[0]!.operationId);
    } finally {
      unlock(parent);
    }
  });
});

/** 把 clash 文件提交进仓库（writeFile 已 add，这里只提交）。 */
function labCommitClash(): void {
  const wc = layout.wc;
  layout.lab.svn(['commit', '-q', '-m', 'clash file', join(wc, 'clash')]);
}
