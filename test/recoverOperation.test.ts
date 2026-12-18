/**
 * 「查看与恢复未完成操作」入口的分诊：右键入口按记录类别列出、选定后按该
 * 记录自己的键刷新、按类别回扫。仓库类与导出类用本地实验仓库和临时目录
 * 取证；仓库浏览器只接受可补录凭据的协议，这一分支用应答固定 XML 的替身
 * svn 覆盖。
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import type * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OperationRegistry, setOperationRegistryForTest, type OperationRecord, type OperationStore } from '../src/core/operations';
import { propertyDigest } from '../src/core/properties';
import { repoLockKey } from '../src/core/workspaceLock';
import { commandRecoverOperation, listDirectory } from '../src/host/commands/recoverOperation';
import { showOutput } from '../src/host/output';
import { createSvnLab, writeFile, type SvnLab } from './helpers';

const ui = vi.hoisted(() => ({
  config: new Map<string, unknown>(),
  items: [] as Array<{ label: string; description?: string; detail?: string }>,
  /** 选中的 QuickPick 项序号；undefined 表示取消。 */
  choice: undefined as number | undefined,
  /** 模态确认框返回的按钮；undefined 表示取消。 */
  confirm: undefined as string | undefined,
  information: [] as string[],
  warnings: [] as string[],
}));
const logLine = vi.hoisted(() => vi.fn());
const fsPromisesProbe = vi.hoisted(() => ({ readdirCalls: [] as string[] }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: (async (
      path: Parameters<typeof actual.readdir>[0],
      options: { withFileTypes: true },
    ) => {
      fsPromisesProbe.readdirCalls.push(String(path));
      return actual.readdir(path, { withFileTypes: true });
    }) as typeof actual.readdir,
  };
});
const openBrowseTarget = vi.hoisted(() => vi.fn());
const openConflictTarget = vi.hoisted(() => vi.fn());
const openDepthPanel = vi.hoisted(() => vi.fn());
const openLocksPanel = vi.hoisted(() => vi.fn());
const openPropertiesPanel = vi.hoisted(() => vi.fn());
const openMergePanel = vi.hoisted(() => vi.fn());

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
    showQuickPick: (items: Array<{ label: string; description?: string; detail?: string }>) => {
      ui.items = items;
      return Promise.resolve(ui.choice === undefined ? undefined : items[ui.choice]);
    },
  },
  workspace: {
    getConfiguration: () => ({ get: (key: string, fallback: unknown) => ui.config.get(key) ?? fallback }),
  },
  commands: { executeCommand: async () => undefined },
  Uri: { file: (path: string) => ({ scheme: 'file', path, fsPath: path }) },
}));
vi.mock('../src/host/output', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/host/output')>()),
  logLine,
  showOutput: vi.fn(),
}));
vi.mock('../src/host/panel/panels/depth', () => ({ openDepthPanel }));
vi.mock('../src/host/panel/panels/locks', () => ({ openLocksPanel }));
vi.mock('../src/host/panel/panels/properties', () => ({ openPropertiesPanel }));
vi.mock('../src/host/panel/panels/merge', () => ({ openMergePanel }));
vi.mock('../src/host/commands/browse', () => ({ openBrowseTarget }));
vi.mock('../src/host/commands/conflicts', () => ({ openConflictTarget }));

const KEEP = '保留现状并结束恢复';
const UUID = '11111111-2222-3333-4444-555555555555';
const HTTP_ROOT = 'http://127.0.0.1:9/svn/test';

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

function record(partial: Partial<OperationRecord> & Pick<OperationRecord, 'operationId' | 'wcRoot'>): OperationRecord {
  return { phase: 'unknown', targetRelPath: '.', nodeKind: 'dir', knownRevisions: [], updatedAt: 100, ...partial };
}

const uri = (path: string) => ({ scheme: 'file', path, fsPath: path }) as vscode.Uri;

let lab: SvnLab;
let dir: string;
let store: ReturnType<typeof memoryStore>;
let registry: OperationRegistry;

beforeEach(async () => {
  lab = createSvnLab('svn-anywhere-recover-');
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'svn-anywhere-recover-state-')));
  store = memoryStore();
  registry = new OperationRegistry(store);
  setOperationRegistryForTest(registry);
  ui.config.clear();
  ui.items = [];
  ui.choice = undefined;
  ui.confirm = undefined;
  ui.information = [];
  ui.warnings = [];
  logLine.mockReset();
  fsPromisesProbe.readdirCalls.length = 0;
  openBrowseTarget.mockReset();
  openConflictTarget.mockReset();
  openDepthPanel.mockReset();
  openLocksPanel.mockReset();
  openPropertiesPanel.mockReset();
  openMergePanel.mockReset();
  vi.mocked(showOutput).mockReset();
});

afterEach(() => {
  setOperationRegistryForTest(undefined);
  lab.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

async function seed(...records: OperationRecord[]): Promise<void> {
  for (const item of records) await store.save(item);
  await registry.loadPending();
}

const lines = () => logLine.mock.calls.map(([line]) => line as string);

function exportRecord(destination: string, source: string, operationId = 'op-export'): OperationRecord {
  return record({
    operationId, kind: 'export', wcRoot: destination,
    exportIntent: { sourcePath: source, destinationPath: destination, overwrite: false },
  });
}

/** 建立 trunk 与 branches，返回布局提交后的最新修订。 */
function layout(): number {
  const seedWc = lab.checkout('seed');
  writeFile(seedWc, 'trunk/a.txt', 'x', true);
  mkdirSync(join(seedWc, 'branches'));
  lab.svn(['add', '-q', 'branches'], seedWc);
  lab.svn(['commit', '-q', '-m', 'layout'], seedWc);
  return Number(lab.svn(['info', '--show-item', 'revision', lab.repoUrl + '@']).trim());
}

/**
 * 构造带文本冲突的 trunk 检出：本地与远端改同一行，再对同一 URL 执行
 * switch（与 update 一样做合并），回读 status 恰好有一条冲突。返回检出
 * 路径与切换后的最新修订。
 */
function conflictedTrunkWc(): { wc: string; head: number } {
  const base = layout();
  const seedWc = join(lab.root, 'seed');
  const wc = join(lab.root, 'trunk-wc');
  mkdirSync(wc);
  lab.svn(['checkout', '-q', `${lab.repoUrl}/trunk`, '.'], wc);
  writeFileSync(join(wc, 'a.txt'), 'local line\n');
  writeFile(seedWc, 'trunk/a.txt', 'remote line\n');
  lab.svn(['commit', '-q', '-m', 'remote change', join(seedWc, 'trunk', 'a.txt')]);
  lab.svn(['switch', `${lab.repoUrl}/trunk`, wc]);
  const conflicted = lab.svn(['status', wc]).split('\n').filter((line) => line.startsWith('C'));
  if (conflicted.length !== 1) {
    throw new Error(`夹具未产生文本冲突：${lab.svn(['status', wc])}`);
  }
  return { wc, head: base + 1 };
}

function repoRecord(
  action: 'cp' | 'rm', name: string, baseRevision: number, operationId = 'op-repo', rootUrl = lab.repoUrl,
): OperationRecord {
  return record({
    operationId, kind: 'repo-write', wcRoot: repoLockKey(UUID), lockKey: repoLockKey(UUID), lockKeyKind: 'repo',
    repoWriteIntent: {
      repositoryRootUrl: rootUrl, action, targetUrl: `${rootUrl}/${name}`, baseRevision,
      ...(action === 'cp' ? { sourceUrl: `${rootUrl}/trunk`, sourceRevision: baseRevision } : {}),
    },
  });
}

describe('恢复入口的列出规则', () => {
  async function seedAll(a: string, b: string, destination: string): Promise<void> {
    await seed(
      record({ operationId: 'op-a', kind: 'daily', wcRoot: a }),
      record({ operationId: 'op-b', kind: 'daily', wcRoot: b }),
      repoRecord('cp', 'branches/dev', 2),
      exportRecord(destination, a),
    );
  }

  it('右键路径在副本内时只列出该副本的工作副本记录', async () => {
    const a = lab.checkout('a');
    const b = lab.checkout('b');
    const destination = join(dir, 'export-out');
    await seedAll(a, b, destination);
    await commandRecoverOperation(uri(join(a, 'notes.txt')));
    expect(ui.items.map((item) => [item.label, item.description])).toEqual([['daily', a]]);
    // 取消选择：没有任何回扫发生。
    expect(logLine).not.toHaveBeenCalled();
  });

  it('命令面板入口没有右键路径，列出全部未决记录，仓库类的说明是仓库根 URL', async () => {
    const a = lab.checkout('a');
    const b = lab.checkout('b');
    const destination = join(dir, 'export-out');
    await seedAll(a, b, destination);
    await commandRecoverOperation();
    expect(ui.items.map((item) => [item.label, item.description])).toEqual([
      ['daily', a],
      ['daily', b],
      ['repo-write', lab.repoUrl],
      ['export', destination],
    ]);
  });

  it('右键路径不在任何副本内时同样列出全部', async () => {
    const a = lab.checkout('a');
    const b = lab.checkout('b');
    const destination = join(dir, 'export-out');
    mkdirSync(destination);
    await seedAll(a, b, destination);
    await commandRecoverOperation(uri(join(destination, 'a.txt')));
    expect(ui.items.map((item) => item.label)).toEqual(['daily', 'daily', 'repo-write', 'export']);
  });

  it('右键路径位于导出目的目录内时列出导出记录，不列其他副本的记录', async () => {
    const b = lab.checkout('b');
    // 目的目录里恰好有一个副本：右键路径有副本上下文，但仍在目的路径内。
    const destination = join(lab.root, 'export-out');
    const nested = lab.checkout('export-out/wc');
    await seed(record({ operationId: 'op-b', kind: 'daily', wcRoot: b }), exportRecord(destination, b));
    await commandRecoverOperation(uri(join(nested, 'notes.txt')));
    expect(ui.items.map((item) => item.label)).toEqual(['export']);
  });

  it('终态记录不列出，没有未决记录时给出提示', async () => {
    const a = lab.checkout('a');
    await seed(record({ operationId: 'op-done', kind: 'daily', wcRoot: a, phase: 'done' }));
    await commandRecoverOperation(uri(join(a, 'notes.txt')));
    expect(ui.items).toEqual([]);
    expect(ui.information).toEqual(['没有待恢复的 SVN 操作。']);
  });
});

describe('工作副本类记录的回扫', () => {
  it('确认后保留现状并结束恢复', async () => {
    const a = lab.checkout('a');
    await seed(record({ operationId: 'op-a', kind: 'daily', wcRoot: a }));
    ui.choice = 0;
    ui.confirm = KEEP;
    await commandRecoverOperation(uri(join(a, 'notes.txt')));
    // 空仓库的检出位于 r0。
    expect(lines()).toEqual(['操作回扫 · ' + a + ' · r0']);
    expect(showOutput).toHaveBeenCalledWith(true);
    expect(await registry.loadAllRecords()).toEqual([]);
  });

  it('属性写入记录：比较该属性的当前值与记录的目标值，不一致时列出当前值', async () => {
    const a = lab.checkout('a');
    ui.confirm = KEEP;
    writeFile(a, 'a.txt', 'x', true);
    lab.svn(['commit', '-q', '-m', 'add file', a]);
    lab.svn(['propset', '-q', 'p', 'current value\n', '--', 'a.txt'], a);
    const intended = Buffer.from('intended value\n', 'utf8');
    const propertyRecord = (intent: OperationRecord['propertyIntent'], operationId: string) => record({
      operationId, kind: 'property', wcRoot: a, targetRelPath: 'a.txt', nodeKind: 'file', propertyIntent: intent,
    });
    // 副本根在空仓库时检出，之后只在子目录提交，根节点的 revision 仍是 0。
    const header = '操作回扫 · ' + a + ' · r0';

    await seed(propertyRecord({
      targetRelPath: 'a.txt', name: 'p', action: 'set', valueBytes: intended.length, valueDigest: propertyDigest(intended),
    }, 'op-differs'));
    ui.choice = 0;
    await commandRecoverOperation(uri(join(a, 'a.txt')));
    // 标题行、目标的状态条目各占一行，比较结果紧随其后。
    expect(lines()[0]).toBe(header);
    expect(lines()[2]).toBe('属性 p 的当前值与记录不一致（记录为设置另一个值）：current value\n');

    store.records.splice(0);
    registry = new OperationRegistry(store);
    setOperationRegistryForTest(registry);
    logLine.mockClear();
    await seed(propertyRecord({
      targetRelPath: 'a.txt', name: 'p', action: 'set', valueBytes: 14, valueDigest: propertyDigest(Buffer.from('current value\n')),
    }, 'op-same'));
    ui.choice = 0;
    await commandRecoverOperation(uri(join(a, 'a.txt')));
    expect(lines()[2]).toBe('属性 p 的当前值与记录的目标值一致（14 字节）');

    store.records.splice(0);
    registry = new OperationRegistry(store);
    setOperationRegistryForTest(registry);
    logLine.mockClear();
    await seed(propertyRecord({ targetRelPath: 'a.txt', name: 'p', action: 'del' }, 'op-delete'));
    ui.choice = 0;
    await commandRecoverOperation(uri(join(a, 'a.txt')));
    expect(lines()[2]).toBe('属性 p 的当前值与记录不一致（记录为删除）：current value\n');

    store.records.splice(0);
    registry = new OperationRegistry(store);
    setOperationRegistryForTest(registry);
    logLine.mockClear();
    await seed(propertyRecord({ targetRelPath: 'a.txt', name: 'absent', action: 'del' }, 'op-absent'));
    ui.choice = 0;
    await commandRecoverOperation(uri(join(a, 'a.txt')));
    expect(lines()[2]).toBe('属性 absent 当前不存在');
    // 没有冲突时结束恢复并回到属性编辑面板。
    expect(openPropertiesPanel).toHaveBeenCalledWith({ wcRoot: a, targetPath: join(a, 'a.txt') });
  });

  it('回扫发现冲突时按记录类别选择冲突面板来源与展示上下文', async () => {
    const { wc, head } = conflictedTrunkWc();
    ui.confirm = KEEP;

    // 切换记录：以 switch 来源打开并带原 URL、目标 URL 与固定 revision。
    await seed(record({
      operationId: 'op-switch', kind: 'switch', wcRoot: wc,
      switchIntent: {
        targetRelPath: '.', sourceUrl: `${lab.repoUrl}/trunk`,
        targetUrl: `${lab.repoUrl}/branches/dev`, pinnedRevision: head,
      },
    }));
    ui.choice = 0;
    await commandRecoverOperation(uri(join(wc, 'a.txt')));
    expect(openConflictTarget).toHaveBeenCalledTimes(1);
    expect(openConflictTarget).toHaveBeenCalledWith({
      wcRoot: wc, scopeRelPath: '.', source: 'switch',
      context: {
        sourceUrl: `${lab.repoUrl}/trunk`,
        targetUrl: `${lab.repoUrl}/branches/dev`,
        revision: head,
      },
    });
    expect(await registry.loadAllRecords()).toEqual([]);

    // 合并记录：以 merge 来源打开，rangeArgs 为 -r 5:3 时方式是反向范围；
    // 回扫没有段输出，各段范围为空。
    store.records.splice(0);
    registry = new OperationRegistry(store);
    setOperationRegistryForTest(registry);
    logLine.mockClear();
    openConflictTarget.mockClear();
    await seed(record({
      operationId: 'op-merge', kind: 'merge', wcRoot: wc,
      mergeIntent: {
        targetRelPath: '.', sourceUrl: `${lab.repoUrl}/branches/dev`, sourcePegRevision: head,
        rangeArgs: ['-r', '5:3'], direction: 'reverse',
      },
    }));
    ui.choice = 0;
    await commandRecoverOperation(uri(join(wc, 'a.txt')));
    expect(openConflictTarget).toHaveBeenCalledTimes(1);
    // 合并记录的交接强制重新扫描：回扫刚发现的冲突不能被该作用域的旧扫描快照掩盖。
    expect(openConflictTarget).toHaveBeenCalledWith({
      wcRoot: wc, scopeRelPath: '.', source: 'merge', forceScan: true,
      context: {
        sourceUrl: `${lab.repoUrl}/branches/dev`,
        request: { kind: 'range', start: 5, end: 3 },
        sections: [],
      },
    });

    // 无意图的记录保持 update 来源（不带上下文）。
    store.records.splice(0);
    registry = new OperationRegistry(store);
    setOperationRegistryForTest(registry);
    logLine.mockClear();
    openConflictTarget.mockClear();
    await seed(record({ operationId: 'op-daily', kind: 'daily', wcRoot: wc }));
    ui.choice = 0;
    await commandRecoverOperation(uri(join(wc, 'a.txt')));
    expect(openConflictTarget).toHaveBeenCalledTimes(1);
    expect(openConflictTarget).toHaveBeenCalledWith({ wcRoot: wc, scopeRelPath: '.', source: 'update' });

    // 文件锁记录没有冲突时回到文件锁面板。
    const b = lab.checkout('b');
    store.records.splice(0);
    registry = new OperationRegistry(store);
    setOperationRegistryForTest(registry);
    logLine.mockClear();
    openConflictTarget.mockClear();
    openLocksPanel.mockClear();
    await seed(record({
      operationId: 'op-lock', kind: 'lock', wcRoot: b, targetRelPath: 'trunk/a.txt', nodeKind: 'file',
      lockIntent: { targetRelPath: 'trunk/a.txt', fileUrl: `${lab.repoUrl}/trunk/a.txt`, action: 'lock', force: false },
    }));
    ui.choice = 0;
    await commandRecoverOperation(uri(join(b, 'trunk', 'a.txt')));
    expect(openConflictTarget).not.toHaveBeenCalled();
    expect(openLocksPanel).toHaveBeenCalledWith({ wcRoot: b, targetPath: join(b, 'trunk', 'a.txt') });

    // 合并记录没有冲突时回到合并预览面板，目标是记录里的合并目标目录。
    store.records.splice(0);
    registry = new OperationRegistry(store);
    setOperationRegistryForTest(registry);
    logLine.mockClear();
    openConflictTarget.mockClear();
    openMergePanel.mockClear();
    await seed(record({
      operationId: 'op-merge', kind: 'merge', wcRoot: b, targetRelPath: 'trunk', nodeKind: 'dir',
      mergeIntent: {
        targetRelPath: 'trunk', sourceUrl: `${lab.repoUrl}/branches/dev`, sourcePegRevision: head,
        rangeArgs: [], direction: 'forward',
      },
    }));
    ui.choice = 0;
    await commandRecoverOperation(uri(join(b, 'trunk', 'a.txt')));
    expect(openConflictTarget).not.toHaveBeenCalled();
    expect(openMergePanel).toHaveBeenCalledWith({ wcRoot: b, targetPath: join(b, 'trunk') });
  });
});

describe('导出类记录的回扫', () => {
  it('列出目的目录的实际内容，确认后保留现状并结束恢复', async () => {
    const destination = join(dir, 'export-out');
    const source = lab.checkout('src');
    mkdirSync(join(destination, 'sub'), { recursive: true });
    writeFileSync(join(destination, 'a.txt'), 'x');
    writeFileSync(join(destination, 'sub', 'b.txt'), 'y');
    symlinkSync('a.txt', join(destination, 'link'));
    await seed(exportRecord(destination, source));
    ui.choice = 0;
    ui.confirm = KEEP;
    await commandRecoverOperation();
    expect(lines()).toEqual([
      `操作回扫 · 导出 · ${source} → ${destination}`,
      'a.txt', 'link', 'sub/', 'sub/b.txt', '共 4 项',
    ]);
    expect(ui.warnings).toEqual(['导出中断时已写入目的目录的内容会保留。确认后保留现状并结束恢复，导出可以重新发起。']);
    expect(await registry.loadAllRecords()).toEqual([]);
    expect(registry.writeRestriction(destination)).toBeUndefined();
  });

  it('取消确认时记录与写入限制都保留', async () => {
    const destination = join(dir, 'export-out');
    await seed(exportRecord(destination, lab.checkout('src')));
    ui.choice = 0;
    await commandRecoverOperation();
    expect((await registry.loadAllRecords()).map((item) => item.phase)).toEqual(['unknown']);
    expect(registry.writeRestriction(destination)?.operationId).toBe('op-export');
  });

  it('目的目录不存在时说明没有留下内容', async () => {
    const destination = join(dir, 'export-out');
    await seed(exportRecord(destination, lab.checkout('src')));
    ui.choice = 0;
    ui.confirm = KEEP;
    await commandRecoverOperation();
    expect(lines().slice(-1)).toEqual(['目的目录不存在，没有留下内容。']);
  });

  it('目的目录为空与内容超过 200 项时的说明', async () => {
    const destination = join(dir, 'export-out');
    mkdirSync(destination);
    await seed(exportRecord(destination, lab.checkout('src')));
    ui.choice = 0;
    await commandRecoverOperation();
    expect(lines().slice(-1)).toEqual(['目的目录为空。']);

    store.records.splice(0);
    registry = new OperationRegistry(store);
    setOperationRegistryForTest(registry);
    for (let index = 0; index < 205; index++) writeFileSync(join(destination, `f${String(index).padStart(3, '0')}.txt`), 'x');
    await seed(exportRecord(destination, lab.checkout('src')));
    logLine.mockClear();
    ui.choice = 0;
    await commandRecoverOperation();
    const listed = lines();
    // 回扫标题一行、前 200 项、截断说明一行。
    expect(listed).toHaveLength(202);
    expect(listed.slice(-1)).toEqual(['… 超过 200 项，仅列出前 200 项']);
  });

  it('恰好 limit 项不截断并返回精确 total', async () => {
    const destination = join(dir, 'exact-limit');
    mkdirSync(destination, { recursive: true });
    for (let index = 0; index < 200; index += 1) {
      writeFileSync(join(destination, `f${String(index).padStart(3, '0')}.txt`), 'x');
    }

    const listing = await listDirectory(destination, 200);

    expect(listing).toBeDefined();
    expect(listing!.truncated).toBe(false);
    expect(listing!.entries).toHaveLength(200);
    expect(listing!.total).toBe(200);
  });

  it('达到截断上限后只探测下一项并提前终止', async () => {
    const destination = join(dir, 'early-stop');
    mkdirSync(join(destination, 'a'), { recursive: true });
    mkdirSync(join(destination, 'b'), { recursive: true });
    for (let index = 0; index < 200; index += 1) {
      writeFileSync(join(destination, 'a', `f${String(index).padStart(3, '0')}.txt`), 'x');
    }
    writeFileSync(join(destination, 'b', 'x.txt'), 'x');
    fsPromisesProbe.readdirCalls.length = 0;

    const listing = await listDirectory(destination, 200);

    expect(listing).toBeDefined();
    expect(listing!.truncated).toBe(true);
    expect(listing!.entries).toHaveLength(200);
    expect(listing!.entries[0]).toBe('a/');
    expect(listing!.total).toBeUndefined();
    // DFS 候选顺序：填满 a 后下一项是 b；确认溢出后不得 readdir b。
    const bDir = join(destination, 'b');
    expect(fsPromisesProbe.readdirCalls).toContain(destination);
    expect(fsPromisesProbe.readdirCalls).toContain(join(destination, 'a'));
    expect(fsPromisesProbe.readdirCalls.some((path) => path === bDir || path.startsWith(bDir + sep))).toBe(false);
  });
});

describe('仓库类记录的回扫', () => {
  it('目标已创建：读出目标现状与基线之后触及目标的修订，确认后结束恢复', async () => {
    const base = layout();
    lab.svn(['copy', '-q', '-m', 'branch', `${lab.repoUrl}/trunk@${base}`, `${lab.repoUrl}/branches/dev`]);
    const key = repoLockKey(UUID);
    await seed(repoRecord('cp', 'branches/dev', base));
    ui.choice = 0;
    ui.confirm = KEEP;
    await commandRecoverOperation();
    expect(lines()).toEqual([
      `操作回扫 · 版本库 · ${lab.repoUrl}`,
      `目标当前存在 · /branches/dev · 最后修改 r${base + 1}`,
      expect.stringMatching(new RegExp(`^r${base + 1} · A /branches/dev（复制自 /trunk@r${base}）( · .+)?$`)),
    ]);
    expect(await registry.loadAllRecords()).toEqual([]);
    expect(registry.writeRestriction(key)).toBeUndefined();
    // 本地实验仓库不是仓库浏览器可打开的协议，不打开浏览器。
    expect(openBrowseTarget).not.toHaveBeenCalled();
  });

  it('目标名称是百分号编码形态时按段解码后比对变更路径', async () => {
    const base = layout();
    // 创建分支时目标 URL 用 encodeURIComponent 逐段编码，记录里保留编码形态；
    // `svn log` 回显的 path 是原始文本。
    const chinese = '中文分支';
    const encodedChinese = encodeURIComponent(chinese);
    lab.svn(['copy', '-q', '-m', 'branch', `${lab.repoUrl}/trunk@${base}`, `${lab.repoUrl}/branches/${encodedChinese}`]);
    await seed(repoRecord('cp', `branches/${encodedChinese}`, base));
    ui.choice = 0;
    ui.confirm = KEEP;
    await commandRecoverOperation();
    expect(lines()).toEqual([
      `操作回扫 · 版本库 · ${lab.repoUrl}`,
      `目标当前存在 · /branches/${chinese} · 最后修改 r${base + 1}`,
      expect.stringMatching(new RegExp(`^r${base + 1} · A /branches/${chinese}（复制自 /trunk@r${base}）( · .+)?$`)),
    ]);
    expect(await registry.loadAllRecords()).toEqual([]);
  });

  it('目标名称含空格时同样按编码形态记录并解码比对', async () => {
    const base = layout();
    const spaced = 'dev branch';
    const encodedSpaced = encodeURIComponent(spaced);
    lab.svn(['copy', '-q', '-m', 'branch', `${lab.repoUrl}/trunk@${base}`, `${lab.repoUrl}/branches/${encodedSpaced}`]);
    await seed(repoRecord('cp', `branches/${encodedSpaced}`, base));
    ui.choice = 0;
    ui.confirm = KEEP;
    await commandRecoverOperation();
    expect(lines()).toEqual([
      `操作回扫 · 版本库 · ${lab.repoUrl}`,
      `目标当前存在 · /branches/${spaced} · 最后修改 r${base + 1}`,
      expect.stringMatching(new RegExp(`^r${base + 1} · A /branches/${spaced}（复制自 /trunk@r${base}）( · .+)?$`)),
    ]);
    expect(await registry.loadAllRecords()).toEqual([]);
  });

  it('目标名称含非法百分号转义时保持原样比对，不抛错', async () => {
    const base = layout();
    // 字面 % 后面不是两位十六进制，svn 仓库里目录名就是这个字面形态。
    const name = 'bad%2Z';
    lab.svn(['copy', '-q', '-m', 'branch', `${lab.repoUrl}/trunk@${base}`, `${lab.repoUrl}/branches/${name}`]);
    await seed(repoRecord('cp', `branches/${name}`, base));
    ui.choice = 0;
    ui.confirm = KEEP;
    await commandRecoverOperation();
    expect(lines()).toEqual([
      `操作回扫 · 版本库 · ${lab.repoUrl}`,
      `目标当前存在 · /branches/${name} · 最后修改 r${base + 1}`,
      expect.stringMatching(new RegExp(`^r${base + 1} · A /branches/${name}（复制自 /trunk@r${base}）( · .+)?$`)),
    ]);
    expect(await registry.loadAllRecords()).toEqual([]);
  });

  it('目标未创建：从父节点读最新修订，基线之后没有触及目标的修订，取消则记录保留', async () => {
    const base = layout();
    // 与目标无关的一次提交，使最新修订越过基线。
    const seedWc = join(lab.root, 'seed');
    writeFile(seedWc, 'trunk/a.txt', 'y');
    lab.svn(['commit', '-q', '-m', 'unrelated', join(seedWc, 'trunk')]);
    const key = repoLockKey(UUID);
    await seed(repoRecord('cp', 'branches/dev', base));
    ui.choice = 0;
    await commandRecoverOperation();
    expect(lines()).toEqual([
      `操作回扫 · 版本库 · ${lab.repoUrl}`,
      '目标当前不存在 · /branches/dev',
      `基线 r${base} 之后没有触及目标的修订`,
    ]);
    expect((await registry.loadAllRecords()).map((item) => item.phase)).toEqual(['unknown']);
    expect(registry.writeRestriction(key)?.operationId).toBe('op-repo');
  });

  it('删除已生效：从父节点的日志读到目标的删除记录', async () => {
    const base = layout();
    const branch = `${lab.repoUrl}/branches/dev`;
    lab.svn(['copy', '-q', '-m', 'branch', `${lab.repoUrl}/trunk@${base}`, branch]);
    const created = base + 1;
    lab.svn(['delete', '-q', '-m', 'remove', branch]);
    await seed(repoRecord('rm', 'branches/dev', created));
    ui.choice = 0;
    ui.confirm = KEEP;
    await commandRecoverOperation();
    expect(lines().slice(1)).toEqual([
      '目标当前不存在 · /branches/dev',
      expect.stringMatching(new RegExp(`^r${created + 1} · D /branches/dev( · .+)?$`)),
    ]);
    expect(await registry.loadAllRecords()).toEqual([]);
  });

  it('固定意图缺失或目标不在记录的仓库根之下时拒绝回扫，记录保留', async () => {
    const base = layout();
    await seed(record({ operationId: 'op-no-intent', kind: 'repo-write', wcRoot: repoLockKey(UUID), lockKeyKind: 'repo' }));
    ui.choice = 0;
    await expect(commandRecoverOperation()).rejects.toThrow('仓库写入记录缺少固定意图');
    expect((await registry.loadAllRecords()).map((item) => item.operationId)).toEqual(['op-no-intent']);

    store.records.splice(0);
    registry = new OperationRegistry(store);
    setOperationRegistryForTest(registry);
    // 仓库根记成了 trunk，目标却在 branches 之下。
    const misplaced = repoRecord('cp', 'branches/dev', base, 'op-bad-root');
    misplaced.repoWriteIntent!.repositoryRootUrl = `${lab.repoUrl}/trunk`;
    misplaced.repoWriteIntent!.sourceUrl = `${lab.repoUrl}/trunk`;
    await seed(misplaced);
    ui.choice = 0;
    await expect(commandRecoverOperation()).rejects.toThrow('目标 URL 不在记录的仓库根之下');
    expect((await registry.loadAllRecords()).map((item) => item.operationId)).toEqual(['op-bad-root']);
  });
});

/**
 * 应答固定 XML 的替身 svn：`info` 对路径含 missing 的目标报告节点不存在，
 * 其余节点回报仓库 r12；`log` 回报 r10 删除了 /branches/missing。
 */
function writeFakeSvn(): string {
  const info = join(dir, 'info.xml');
  const log = join(dir, 'log.xml');
  writeFileSync(info, [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<info>',
    '<entry kind="dir" revision="12" path="node">',
    '<url>' + HTTP_ROOT + '/branches</url>',
    '<relative-url>^/branches</relative-url>',
    '<repository>',
    '<root>' + HTTP_ROOT + '</root>',
    `<uuid>${UUID}</uuid>`,
    '</repository>',
    '<commit revision="4">',
    '<author>alice</author>',
    '</commit>',
    '</entry>',
    '</info>',
    '',
  ].join('\n'));
  writeFileSync(log, [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<log>',
    '<logentry revision="10">',
    '<author>alice</author>',
    '<paths>',
    '<path action="D" kind="dir">/branches/missing</path>',
    '</paths>',
    '<msg>remove</msg>',
    '</logentry>',
    '</log>',
    '',
  ].join('\n'));
  const path = join(dir, 'fake-svn');
  writeFileSync(path, [
    '#!/bin/sh',
    'for argument in "$@"; do url="$argument"; done',
    'case "$1" in',
    '  info)',
    '    case "$url" in',
    '      *missing*)',
    '        echo "svn: warning: W170000: URL \\"$url\\" non-existent in revision HEAD" >&2',
    "        echo \"svn: E200009: Could not display info for all targets because some targets don't exist\" >&2",
    '        exit 1 ;;',
    '    esac',
    `    cat ${info} ;;`,
    '  log)',
    `    cat ${log} ;;`,
    'esac',
    '',
  ].join('\n'), { mode: 0o755 });
  return path;
}

describe('仓库类记录的回扫：可由仓库浏览器打开的协议', () => {
  it('目标不存在时定位到父节点', async () => {
    ui.config.set('svnPath', writeFakeSvn());
    await seed(repoRecord('rm', 'branches/missing', 9, 'op-http', HTTP_ROOT));
    ui.choice = 0;
    ui.confirm = KEEP;
    await commandRecoverOperation();
    expect(lines().slice(1)).toEqual(['目标当前不存在 · /branches/missing', 'r10 · D /branches/missing · alice']);
    expect(openBrowseTarget).toHaveBeenCalledWith({ source: 'remote', url: HTTP_ROOT + '/branches' });
    expect(await registry.loadAllRecords()).toEqual([]);
  });

  it('目标存在时定位到目标', async () => {
    ui.config.set('svnPath', writeFakeSvn());
    await seed(repoRecord('rm', 'branches/dev', 9, 'op-http', HTTP_ROOT));
    ui.choice = 0;
    ui.confirm = KEEP;
    await commandRecoverOperation();
    // 日志里的删除记录针对的是另一个节点，不作为目标的证据。
    expect(lines().slice(1)).toEqual(['目标当前存在 · /branches/dev · 最后修改 r4', '基线 r9 之后没有触及目标的修订']);
    expect(openBrowseTarget).toHaveBeenCalledWith({ source: 'remote', url: HTTP_ROOT + '/branches/dev' });
  });
});
