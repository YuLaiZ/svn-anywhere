/**
 * 属性编辑面板的宿主链路测试：vscode 替身 + 内存操作登记 + 本地实验仓库
 * （svnadmin create + file:// 检出，不碰任何远端服务器与全局配置），从
 * 面板意图驱动控制器：打开读取、新增/修改/删除、同名停留、CRLF 与混用
 * 换行保持、二进制说明、开关属性、非法值错误呈现、回读结算、忙碌拒绝、
 * 动作在途与切换选中行。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import {
  OperationRegistry,
  getOperationRegistry,
  resetRunningOperationsForTest,
  setOperationRegistryForTest,
} from '../src/core/operations';
import { WorkspaceLocks } from '../src/core/workspaceLock';
import { readNodeProperties, type PropertyEntry } from '../src/core/properties';
import { resetPanelRegistry } from '../src/host/panel/host';
import { disposeOutputChannel, resetOutputState } from '../src/host/output';
import { strings } from '../src/host/i18n';
import { createSvnLab, type SvnLab } from './helpers';

// readNodeProperties 与 writeNodeProperty 换成可观察的包装（默认仍走真实
// 实现）：在途与忙碌用例需要把一次写入前复核或一次写入挂起在保存流程
// 中间，其余用例全部执行真实 svn。
vi.mock('../src/core/properties', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/properties')>();
  return {
    ...actual,
    readNodeProperties: vi.fn((...args: Parameters<typeof actual.readNodeProperties>) =>
      actual.readNodeProperties(...args)),
    writeNodeProperty: vi.fn((...args: Parameters<typeof actual.writeNodeProperty>) =>
      actual.writeNodeProperty(...args)),
  };
});

// 登记入口同样换成可观察的包装（默认仍走真实实现）：在途用例需要让
// 一次登记按「同资源被占用」被拒。
vi.mock('../src/host/commands/reviewedWrite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/host/commands/reviewedWrite')>();
  return {
    ...actual,
    beginRecordedWrite: vi.fn((...args: Parameters<typeof actual.beginRecordedWrite>) =>
      actual.beginRecordedWrite(...args)),
  };
});

interface FakePanel {
  viewType: string;
  title: string;
  html: string;
  posted: Array<Record<string, unknown>>;
  revealed: number;
  disposed: boolean;
  reveal(): void;
  dispose(): void;
  send(raw: unknown): Promise<void> | void;
  sendIntent(intent: Record<string, unknown>): void;
  lastSessionId(): string;
  lastRender(): { html: string; sessionId: string; formRevision: number } | undefined;
  toasts(): string[];
}

function makeFakePanel(viewType: string, title: string): FakePanel {
  let messageHandler: ((raw: unknown) => unknown) | undefined;
  let disposeHandler: (() => void) | undefined;
  let sessionId = '';
  let seq = 0;
  const panel: FakePanel = {
    viewType,
    title,
    html: '',
    posted: [],
    revealed: 0,
    disposed: false,
    reveal() {
      panel.revealed += 1;
    },
    dispose() {
      if (panel.disposed) return;
      panel.disposed = true;
      disposeHandler?.();
    },
    send(raw) {
      return messageHandler?.(raw) as void | Promise<void>;
    },
    sendIntent(intent) {
      seq += 1;
      void panel.send({
        type: 'intent',
        protocolVersion: 1,
        sessionId,
        requestId: `req-${seq}`,
        intent,
      });
    },
    lastSessionId() {
      return sessionId;
    },
    lastRender() {
      const frames = panel.posted.filter((m) => m.type === 'render');
      const last = frames[frames.length - 1];
      return last
        ? { html: String(last.html), sessionId: String(last.sessionId), formRevision: Number(last.formRevision ?? -1) }
        : undefined;
    },
    toasts() {
      return panel.posted
        .filter((m) => m.type === 'toast')
        .map((m) => String(m.message ?? ''));
    },
  };
  (panel as unknown as { webview: unknown }).webview = {
    set html(value: string) {
      panel.html = value;
    },
    get html() {
      return panel.html;
    },
    postMessage(message: unknown) {
      panel.posted.push(message as Record<string, unknown>);
      if ((message as { type?: string }).type === 'render') {
        sessionId = String((message as { sessionId?: string }).sessionId ?? '');
      }
      return Promise.resolve(true);
    },
    asWebviewUri: (uri: { toString(): string }) => ({ toString: () => `vscode-webview://test${uri.toString()}` }),
    cspSource: 'vscode-webview-test:',
    onDidReceiveMessage(handler: (raw: unknown) => unknown) {
      messageHandler = handler;
      return { dispose: () => { messageHandler = undefined; } };
    },
  };
  (panel as unknown as { onDidDispose: unknown }).onDidDispose = (handler: () => void) => {
    disposeHandler = handler;
    return { dispose: () => { disposeHandler = undefined; } };
  };
  return panel;
}

const vscodeMock = vi.hoisted(() => ({
  panels: [] as FakePanel[],
  information: [] as string[],
  warning: [] as string[],
  confirmResult: undefined as string | undefined,
  /** 设置后带按钮的模态提示改由它应答：用例可把确认框挂起在流程中间。 */
  holdConfirm: undefined as ((message: string) => Promise<string | undefined>) | undefined,
  config: {} as Record<string, unknown>,
  outputChannels: [] as Array<{ name?: string; lines: string[]; appendLine(l: string): void; show(): void; dispose(): void }>,
}));

vi.mock('vscode', () => ({
  ViewColumn: { Active: 1, Beside: 2 },
  ThemeIcon: class {
    constructor(public id: string) {}
  },
  Uri: {
    file: (path: string) => ({ scheme: 'file', path, fsPath: path, toString: () => `file://${path}` }),
    joinPath: (base: { path: string }, ...parts: string[]) => {
      const path = [base.path.replace(/\/$/, ''), ...parts].join('/');
      return { scheme: 'file', path, fsPath: path, toString: () => `file://${path}` };
    },
  },
  window: {
    createOutputChannel: (name?: string) => {
      const ch = {
        name,
        lines: [] as string[],
        appendLine(line: string) { ch.lines.push(line); },
        show() {},
        dispose() {},
      };
      vscodeMock.outputChannels.push(ch);
      return ch;
    },
    showInformationMessage: (message: string) => {
      vscodeMock.information.push(message);
      return Promise.resolve(undefined);
    },
    showWarningMessage: (message: string, _options?: unknown, ...items: string[]) => {
      vscodeMock.warning.push(message);
      if (items.length > 0 && vscodeMock.holdConfirm) {
        return vscodeMock.holdConfirm(message);
      }
      return Promise.resolve(items.length > 0 ? vscodeMock.confirmResult : undefined);
    },
    showErrorMessage: (message: string) => Promise.resolve(undefined),
    showOpenDialog: () => Promise.resolve(undefined),
    showInputBox: () => Promise.resolve(undefined),
    showQuickPick: async () => undefined,
    showTextDocument: async () => undefined,
    createWebviewPanel: (viewType: string, title: string) => {
      const panel = makeFakePanel(viewType, title);
      vscodeMock.panels.push(panel);
      return panel;
    },
    withProgress: (_options: unknown, task: (p: unknown, t: unknown) => Promise<unknown>) =>
      task({ report() {} }, { onCancellationRequested: () => ({ dispose() {} }) }),
    get activeTextEditor() {
      return undefined;
    },
  },
  workspace: {
    getConfiguration: () => ({
      get: (key: string, fallback: unknown) => (key in vscodeMock.config ? vscodeMock.config[key] : fallback),
    }),
    onDidCloseTextDocument: () => ({ dispose() {} }),
  },
  commands: {
    executeCommand: async () => undefined,
  },
  ProgressLocation: { Notification: 15 },
}));

import { commandEditProperties, setPropertyPanelContext } from '../src/host/panel/panels/properties';
import { beginRecordedWrite } from '../src/host/commands/reviewedWrite';
import { writeNodeProperty } from '../src/core/properties';
import { format } from '../src/host/i18n';

const t = strings.propertyPanel;
// 空态页脚计数(ready 帧专属锚点):loading 帧摘要为「正在读取属性…」。
const EMPTY_COUNT = format(t.summaryCount, { count: '0' });
const makeUri = (fsPath: string): vscode.Uri => ({ fsPath, scheme: 'file' }) as unknown as vscode.Uri;

let lab: SvnLab;
let wcRoot: string;
let trunk: string;
/** 真实工作副本锁（产品同款 helper）：begin 时取得租约，写入才能按
 * leaseOperationId 显式派发（内存 registry 不带锁组件时没有租约可绑）。 */
let locksDir: string;
let locks: WorkspaceLocks;

beforeAll(() => {
  locksDir = join(mkdtempSync(join(tmpdir(), 'svn-anywhere-property-flow-locks-')));
  const helper = join(locksDir, 'workspace-lock');
  execFileSync(process.env.CC || 'cc', ['src/native/workspace-lock.c', '-o', helper]);
  locks = new WorkspaceLocks(join(locksDir, 'locks'), helper);
});

afterAll(() => {
  rmSync(locksDir, { recursive: true, force: true });
});

/** 打开面板并等待出现期望文本的渲染帧。 */
async function openPanel(target: string, expectText: string): Promise<FakePanel> {
  void commandEditProperties(makeUri(target));
  return waitPanel(expectText);
}

/** 等待最近创建的面板出现期望文本的渲染帧（不再发起打开命令）。 */
async function waitPanel(expectText: string): Promise<FakePanel> {
  const start = Date.now();
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const panel = vscodeMock.panels.at(-1);
    const render = panel?.lastRender();
    if (panel && render && render.html.includes(expectText)) {
      return panel;
    }
    if (Date.now() - start > 8000) {
      throw new Error(`属性面板数据帧未出现：${expectText}\nlast=${panel?.lastRender()?.html.slice(0, 300)}`);
    }
  }
}

/** 等待面板渲染帧包含期望文本。 */
async function waitForFrame(panel: FakePanel, expectText: string, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (panel.lastRender()?.html.includes(expectText)) {
      return;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`等待渲染超时：${expectText}\nlast=${panel.lastRender()?.html.slice(0, 300)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** 当前目标的属性映射（名称 → 条目，走与产品一致的严格单目标读取）。 */
async function propsOf(targetRel: string): Promise<Record<string, PropertyEntry>> {
  const result = await readNodeProperties('svn', targetRel, { cwd: wcRoot });
  if (result.status !== 'ok') {
    throw new Error(result.message);
  }
  return Object.fromEntries((result.target?.properties ?? []).map((entry) => [entry.name, entry]));
}

/** 属性读取的累计调用次数（入口探测、会话读取、写入前复核与保存后重读都计入）。 */
function readCalls(): number {
  return vi.mocked(readNodeProperties).mock.calls.length;
}

/** 属性写入的累计调用次数。 */
function writeCalls(): number {
  return vi.mocked(writeNodeProperty).mock.calls.length;
}

/** 面板收到的全部渲染帧（断言流程全程没有出现某文案时用）。 */
function renderFramesOf(panel: FakePanel): string[] {
  return panel.posted.filter((m) => m.type === 'render').map((m) => String(m.html));
}

/** 宿主守卫以忙碌为由拒绝的意图条数。 */
function busyRejections(panel: FakePanel): number {
  return panel.toasts().filter((m) => m === strings.panel.toastBusyRejected).length;
}

/**
 * 挂起下一个确认框：opened 报告它是否已经弹出，answer 应答（确认按钮文案
 * 为确认，undefined 为取消或 Esc）。
 */
function holdNextConfirm(): { opened(): boolean; answer(picked: string | undefined): void } {
  let answer: (picked: string | undefined) => void = () => {};
  let opened = false;
  vscodeMock.holdConfirm = () =>
    new Promise((resolve) => {
      opened = true;
      answer = resolve;
    });
  return { opened: () => opened, answer: (picked) => answer(picked) };
}

/**
 * 挂起下一次属性读取（保存流程的写入前复核）：entered 报告它是否已经
 * 发出，release 放行后仍按真实 svn 读取并返回。
 */
function holdNextRead(): { entered(): boolean; release(): void } {
  let release: () => void = () => {};
  let entered = false;
  vi.mocked(readNodeProperties).mockImplementationOnce(async (...args) => {
    entered = true;
    await new Promise<void>((resolve) => { release = resolve; });
    const actual = await vi.importActual<typeof import('../src/core/properties')>('../src/core/properties');
    return actual.readNodeProperties(...args);
  });
  return { entered: () => entered, release: () => release() };
}

beforeEach(() => {
  vi.clearAllMocks();
  // 输出收口回到可写状态：上一轮 afterEach 的 disposeOutputChannel 置为
  // disposed 后，频道不再创建，断言属性频道回显的用例会拿不到替身。
  resetOutputState();
  resetRunningOperationsForTest();
  vscodeMock.panels.length = 0;
  vscodeMock.information.length = 0;
  vscodeMock.warning.length = 0;
  vscodeMock.confirmResult = undefined;
  vscodeMock.holdConfirm = undefined;
  vscodeMock.outputChannels.length = 0;
  setOperationRegistryForTest(new OperationRegistry(undefined, locks));
  lab = createSvnLab('svn-anywhere-property-flow-');
  wcRoot = join(lab.root, 'wc');
  trunk = join(wcRoot, 'trunk');
  // 夹具：trunk 下一个文件；属性写入都是本地修改（无需提交即可读取）。
  const seed = join(lab.root, 'seed');
  mkdirSync(join(seed), { recursive: true });
  writeFileSync(join(seed, 'f.txt'), 'hello\n');
  lab.svn(['import', '-q', '-m', 'r1', seed, `${lab.repoUrl}/trunk`]);
  lab.checkout('wc');
  setPropertyPanelContext({
    extensionUri: { scheme: 'file', path: '/ext', fsPath: '/ext', toString: () => 'file:///ext' } as never,
    subscriptions: [],
  } as never);
});

afterEach(() => {
  resetPanelRegistry();
  resetOutputState();
  disposeOutputChannel();
  setOperationRegistryForTest(undefined);
  lab.cleanup();
});

describe('属性面板：打开与读取', () => {
  it('打开目录读取属性：表格列出名称/类型/摘要并选中第一项', async () => {
    lab.svn(['propset', 'p-note', 'hello', '--', '.'], trunk);
    const panel = await openPanel(trunk, 'p-note');
    const html = panel.lastRender()!.html;
    expect(html).toContain('data-row-id="p-note"');
    expect(html).toContain(t.typeText);
    expect(html).toContain('>hello</td>');
    // 默认选中第一项：编辑表单显示该属性，名称禁用。
    expect(html).toMatch(/value="p-note" data-field-id="prop-name"[^>]*disabled/);
    expect(html).toContain('>hello</textarea>');
    // 页脚摘要计数。
    expect(html).toContain('1 个属性');
  });

  it('重新读取刷新列表并给出提示', async () => {
    lab.svn(['propset', 'p-note', 'hello', '--', '.'], trunk);
    const panel = await openPanel(trunk, 'p-note');
    // 面板外再设一个属性，重读后出现在列表。
    lab.svn(['propset', 'p-extra', 'x', '--', '.'], trunk);
    panel.sendIntent({ kind: 'refresh' });
    await waitForFrame(panel, t.reloadedNotice);
    expect(panel.lastRender()!.html).toContain('data-row-id="p-extra"');
  });

  it('未纳管目标提示后结束，不创建面板', async () => {
    mkdirSync(join(trunk, 'newdir'));
    void commandEditProperties(makeUri(join(trunk, 'newdir')));
    const start = Date.now();
    while (vscodeMock.information.length === 0 && Date.now() - start < 8000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(vscodeMock.information).toContain(t.notVersioned);
    expect(vscodeMock.panels.length).toBe(0);
  });
});

describe('属性面板：切换选中行', () => {
  /** 预置一条 unknown 记录占用本副本（模拟其他面板结果未决）。 */
  async function restrictWcCopy(): Promise<void> {
    const registry = getOperationRegistry();
    const begin = await registry.begin({
      wcRoot, targetRelPath: 'trunk', nodeKind: 'dir', kind: 'property',
      propertyIntent: { targetRelPath: 'trunk', name: 'p-x', action: 'set', valueBytes: 1, valueDigest: 'aa' },
    });
    if (!begin.ok) {
      throw new Error('预置受限记录失败');
    }
    await registry.markPhase(begin.operationId, 'unknown');
  }

  it('切换选中行后输入序号递增，草稿与表单跟随新选中项', async () => {
    lab.svn(['propset', 'p-a', 'one', '--', '.'], trunk);
    lab.svn(['propset', 'p-b', 'two', '--', '.'], trunk);
    const panel = await openPanel(trunk, 'p-a');
    await waitForFrame(panel, '>one</textarea>');
    const before = panel.lastRender()!.formRevision;
    panel.sendIntent({ kind: 'selectProperty', id: 'p-b' });
    await waitForFrame(panel, '>two</textarea>');
    const render = panel.lastRender()!;
    // 宿主重置了表单内容：递增输入序号让渲染值覆盖视图里未确认的输入。
    expect(render.formRevision).toBe(before + 1);
    expect(render.html).toMatch(/value="p-b" data-field-id="prop-name"[^>]*disabled/);
    expect(render.html).toMatch(/<tr data-row-id="p-b" class="selected"/);
  });

  it('只读受限态仍可切换选中行查看：草稿跟随新选中项，保存保持禁用', async () => {
    await restrictWcCopy();
    lab.svn(['propset', 'p-a', 'one', '--', '.'], trunk);
    lab.svn(['propset', 'p-b', 'two', '--', '.'], trunk);
    const panel = await openPanel(trunk, 'p-a');
    await waitForFrame(panel, t.restrictionTitle);
    const before = panel.lastRender()!.formRevision;
    // 选中行在只读放行表内：界面选中的是 p-b，草稿就必须是 p-b 的值。
    panel.sendIntent({ kind: 'selectProperty', id: 'p-b' });
    await waitForFrame(panel, '>two</textarea>');
    const render = panel.lastRender()!;
    expect(render.formRevision).toBe(before + 1);
    expect(render.html).toMatch(/value="p-b" data-field-id="prop-name"[^>]*disabled/);
    // 仍为只读：保存禁用的原因是受限，没有可放弃的编辑。
    expect(render.html).toMatch(new RegExp(`data-intent="saveProperty"[^>]*title="${t.saveBlockedRestricted}"[^>]*disabled`));
    expect(render.html).not.toContain('data-intent="cancelEdit"');
  });
});

describe('属性面板：新增、修改与删除', () => {
  it('新增多行含中文与尾随空行的属性，proplist 对照字节一致', async () => {
    lab.svn(['propset', 'p-note', 'hello', '--', '.'], trunk);
    const panel = await openPanel(trunk, 'p-note');
    const value = '中文第一行\n第二行\n\n';
    panel.sendIntent({ kind: 'newProperty' });
    await waitForFrame(panel, t.newFormHeading);
    panel.sendIntent({ kind: 'syncInput', fieldId: 'prop-name', value: 'p-story', inputRevision: 1 });
    await waitForFrame(panel, 'value="p-story"');
    panel.sendIntent({ kind: 'syncInput', fieldId: 'prop-value', value, inputRevision: 2 });
    panel.sendIntent({ kind: 'saveProperty' });
    await waitForFrame(panel, format(t.savedNotice, { name: 'p-story' }));
    const entries = await propsOf('trunk');
    expect(entries['p-story'].value.equals(Buffer.from(value, 'utf8'))).toBe(true);
    // 与 svn 原生命令输出对照（proplist --xml --verbose --depth empty）。
    const raw = lab.svn(['proplist', '--xml', '--verbose', '--depth', 'empty', '--', 'trunk'], wcRoot);
    expect(raw).toContain('p-story');
    // 成功后回到查看态并选中新属性。
    expect(panel.lastRender()!.html).toMatch(/value="p-story" data-field-id="prop-name"[^>]*disabled/);
  });

  it('修改为空值后属性仍列出且值为空', async () => {
    lab.svn(['propset', 'p-note', 'hello', '--', '.'], trunk);
    const panel = await openPanel(trunk, 'p-note');
    panel.sendIntent({ kind: 'syncInput', fieldId: 'prop-value', value: '', inputRevision: 1 });
    panel.sendIntent({ kind: 'saveProperty' });
    await waitForFrame(panel, format(t.savedNotice, { name: 'p-note' }));
    const entries = await propsOf('trunk');
    expect('p-note' in entries).toBe(true);
    expect(entries['p-note'].value.length).toBe(0);
    expect(panel.lastRender()!.html).toContain('data-row-id="p-note"');
  });

  it('取消确认不写；确认删除后条目消失', async () => {
    lab.svn(['propset', 'p-note', 'hello', '--', '.'], trunk);
    const panel = await openPanel(trunk, 'p-note');
    // 取消确认：模态框出现但没有确认按钮选择。
    vscodeMock.confirmResult = undefined;
    panel.sendIntent({ kind: 'deleteProperty' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await propsOf('trunk'))['p-note'].value.toString()).toBe('hello');
    expect(panel.disposed).toBe(false);
    // 确认删除：条目消失，面板给出删除提示。
    vscodeMock.confirmResult = t.deleteConfirmButton;
    panel.sendIntent({ kind: 'deleteProperty' });
    await waitForFrame(panel, format(t.deletedNotice, { name: 'p-note' }));
    expect('p-note' in (await propsOf('trunk'))).toBe(false);
    expect(panel.lastRender()!.html).not.toContain('data-row-id="p-note"');
  });

  it('新增同名属性停在表单并提示，不写入', async () => {
    lab.svn(['propset', 'p-note', 'hello', '--', '.'], trunk);
    const panel = await openPanel(trunk, 'p-note');
    panel.sendIntent({ kind: 'newProperty' });
    await waitForFrame(panel, t.newFormHeading);
    panel.sendIntent({ kind: 'syncInput', fieldId: 'prop-name', value: 'p-note', inputRevision: 1 });
    panel.sendIntent({ kind: 'syncInput', fieldId: 'prop-value', value: 'x', inputRevision: 2 });
    panel.sendIntent({ kind: 'saveProperty' });
    await waitForFrame(panel, t.nameDuplicateError);
    const html = panel.lastRender()!.html;
    // 停在新增表单：名称保留、错误显示在名称字段。
    expect(html).toContain(t.newFormHeading);
    expect(html).toContain('value="p-note"');
    expect(html).toContain(t.nameDuplicateError);
    // 未写入：原值不变。
    expect((await propsOf('trunk'))['p-note'].value.toString()).toBe('hello');
  });

  it('取消编辑回到查看态并恢复原值', async () => {
    lab.svn(['propset', 'p-note', 'hello', '--', '.'], trunk);
    const panel = await openPanel(trunk, 'p-note');
    panel.sendIntent({ kind: 'syncInput', fieldId: 'prop-value', value: 'changed', inputRevision: 1 });
    await waitForFrame(panel, '>changed</textarea>');
    panel.sendIntent({ kind: 'cancelEdit' });
    await waitForFrame(panel, '>hello</textarea>');
    expect((await propsOf('trunk'))['p-note'].value.toString()).toBe('hello');
  });
});

describe('属性面板：换行保持', () => {
  function setCrlfProperty(): void {
    const valueFile = join(lab.root, 'crlf-value');
    writeFileSync(valueFile, Buffer.from('a\r\nb\r\n', 'utf8'));
    lab.svn(['propset', 'p-crlf', '-F', valueFile, '--', '.'], trunk);
    // 提交出干净基线：保存前后 svn diff 都不应出现属性差异。
    lab.svn(['commit', '-q', '-m', 'set-crlf', '--', '.'], trunk);
  }

  it('CRLF 属性不改直接保存不产生属性差异', async () => {
    setCrlfProperty();
    const panel = await openPanel(trunk, 'p-crlf');
    panel.sendIntent({ kind: 'selectProperty', id: 'p-crlf' });
    await waitForFrame(panel, '>a\nb\n</textarea>');
    // 原值以 CRLF 换行：值字段下方给保持换行的帮助说明。
    expect(panel.lastRender()!.html).toContain(t.crlfHelp);
    // 未编辑时保存按钮禁用；强行发送意图也只提示未改动，不写回。
    expect(panel.lastRender()!.html).toMatch(/data-intent="saveProperty"[^>]*disabled/);
    panel.sendIntent({ kind: 'saveProperty' });
    await waitForFrame(panel, t.unchangedNotice);
    const diff = lab.svn(['diff', '--', '.'], trunk);
    expect(diff).not.toContain('p-crlf');
    expect((await propsOf('trunk'))['p-crlf'].value.toString('utf8')).toBe('a\r\nb\r\n');
  });

  it('改一行后保存，其余换行仍是 CRLF', async () => {
    setCrlfProperty();
    const panel = await openPanel(trunk, 'p-crlf');
    panel.sendIntent({ kind: 'selectProperty', id: 'p-crlf' });
    await waitForFrame(panel, '>a\nb\n</textarea>');
    panel.sendIntent({ kind: 'syncInput', fieldId: 'prop-value', value: 'A\nb\n', inputRevision: 1 });
    panel.sendIntent({ kind: 'saveProperty' });
    await waitForFrame(panel, format(t.savedNotice, { name: 'p-crlf' }));
    expect((await propsOf('trunk'))['p-crlf'].value.toString('utf8')).toBe('A\r\nb\r\n');
  });

  /** 提交出一个 CRLF 与 LF 混用的属性（a 行以 CRLF 结尾、b 行以 LF 结尾）。 */
  function setMixedEolProperty(): void {
    const valueFile = join(lab.root, 'mixed-eol-value');
    writeFileSync(valueFile, Buffer.from('a\r\nb\nc\r\n', 'utf8'));
    lab.svn(['propset', 'p-mixed', '-F', valueFile, '--', '.'], trunk);
    lab.svn(['commit', '-q', '-m', 'set-mixed-eol', '--', '.'], trunk);
  }

  it('CRLF 与 LF 混用的属性：未编辑时没有未保存改动、页脚不可保存，不写回', async () => {
    setMixedEolProperty();
    const panel = await openPanel(trunk, 'p-mixed');
    await waitForFrame(panel, '>a\nb\nc\n</textarea>');
    const html = panel.lastRender()!.html;
    // 没有未保存改动：保存禁用的原因是「没有修改」，页脚没有「取消编辑」。
    expect(html).toMatch(new RegExp(`data-intent="saveProperty"[^>]*title="${t.saveBlockedNoChange}"[^>]*disabled`));
    expect(html).not.toContain('data-intent="cancelEdit"');
    // 强行发送保存意图：只提示未改动，属性字节保持混用换行。
    panel.sendIntent({ kind: 'saveProperty' });
    await waitForFrame(panel, t.unchangedNotice);
    expect(writeCalls()).toBe(0);
    expect(lab.svn(['diff', '--', '.'], trunk)).not.toContain('p-mixed');
    expect((await propsOf('trunk'))['p-mixed'].value.toString('utf8')).toBe('a\r\nb\nc\r\n');
  });

  it('CRLF 与 LF 混用的属性：改掉其中一个换行后才算改动、可以保存', async () => {
    setMixedEolProperty();
    const panel = await openPanel(trunk, 'p-mixed');
    await waitForFrame(panel, '>a\nb\nc\n</textarea>');
    // 合并前两行（去掉一个换行）。
    panel.sendIntent({ kind: 'syncInput', fieldId: 'prop-value', value: 'ab\nc\n', inputRevision: 1 });
    await waitForFrame(panel, '>ab\nc\n</textarea>');
    const html = panel.lastRender()!.html;
    expect(html).toContain('data-intent="cancelEdit"');
    expect(html).not.toMatch(/data-intent="saveProperty"[^>]*disabled/);
  });
});

describe('属性面板：二进制与开关属性', () => {
  it('含 NUL 的二进制属性只显示字节数与十六进制，可删除且无值字段', async () => {
    const binval = join(lab.root, 'binval');
    writeFileSync(binval, Buffer.from([0x61, 0x00, 0x62, 0xff]));
    lab.svn(['propset', 'p-bin', '-F', binval, '--', '.'], trunk);
    const panel = await openPanel(trunk, 'p-bin');
    panel.sendIntent({ kind: 'selectProperty', id: 'p-bin' });
    await waitForFrame(panel, t.binaryHeading);
    const html = panel.lastRender()!.html;
    expect(html).toContain('61 00 62 ff');
    expect(html).toContain('4');
    // 无值字段（textarea），只有名称字段与二进制说明。
    expect(html).not.toContain('data-field-id="prop-value"');
    expect(html).toContain('data-field-id="prop-name"');
    // 保存禁用（只能删除），删除确认后属性消失。
    expect(html).toMatch(/data-intent="saveProperty"[^>]*disabled/);
    vscodeMock.confirmResult = t.deleteConfirmButton;
    panel.sendIntent({ kind: 'deleteProperty' });
    await waitForFrame(panel, format(t.deletedNotice, { name: 'p-bin' }));
    expect('p-bin' in (await propsOf('trunk'))).toBe(false);
  });

  /** 给 trunk 设一个含 NUL 的二进制属性（值为固定 4 字节）。 */
  function setBinaryProperty(): Buffer {
    const bytes = Buffer.from([0x61, 0x00, 0x62, 0xff]);
    const binval = join(lab.root, 'binval');
    writeFileSync(binval, bytes);
    lab.svn(['propset', 'p-bin', '-F', binval, '--', '.'], trunk);
    return bytes;
  }

  it('非空二进制属性：选中不算未保存改动，保存禁用的原因是只能删除，切换目标不弹确认', async () => {
    setBinaryProperty();
    // 另一个目标带自己的属性，用来核对切换后的面板内容。
    lab.svn(['propset', 'p-file', 'x', '--', 'f.txt'], trunk);
    const panel = await openPanel(trunk, 'p-bin');
    const html = panel.lastRender()!.html;
    // 保存禁用的原因是二进制只能删除。
    expect(html).toMatch(new RegExp(`data-intent="saveProperty"[^>]*title="${t.saveBlockedBinary}"[^>]*disabled`));
    // 没有未保存改动：页脚没有「取消编辑」，「新增属性」可用。
    expect(html).not.toContain('data-intent="cancelEdit"');
    expect(html).not.toMatch(/data-intent="newProperty"[^>]*disabled/);
    // 切换到另一目标不弹「放弃并切换」确认，原面板直接显示新目标。
    await commandEditProperties(makeUri(join(trunk, 'f.txt')));
    expect(vscodeMock.warning).toEqual([]);
    await waitForFrame(panel, 'data-row-id="p-file"');
    expect(panel.lastRender()!.html).not.toContain('data-row-id="p-bin"');
  });

  it('非空二进制属性：视图强行发来保存只提示未改动，动作在途期间的保存被拒，属性字节不变', async () => {
    const bytes = setBinaryProperty();
    const panel = await openPanel(trunk, 'p-bin');
    // 保存没有可写的改动：流程只给出「未改动」提示，不发出写入，值保持原字节。
    panel.sendIntent({ kind: 'saveProperty' });
    await waitForFrame(panel, 'class="banner info"');
    expect((await propsOf('trunk'))['p-bin'].value.equals(bytes), '二进制属性的值必须保持原字节').toBe(true);
    expect(writeCalls()).toBe(0);
    expect(vi.mocked(beginRecordedWrite)).not.toHaveBeenCalled();
    expect(panel.lastRender()!.html).toContain(t.unchangedNotice);
    // 删除确认挂起期间（动作在途）再发保存：宿主守卫拒绝，不进入写入流程。
    const confirm = holdNextConfirm();
    panel.sendIntent({ kind: 'deleteProperty' });
    await vi.waitFor(() => expect(confirm.opened()).toBe(true));
    const rejectionsBefore = busyRejections(panel);
    panel.sendIntent({ kind: 'saveProperty' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(busyRejections(panel)).toBe(rejectionsBefore + 1);
    expect(writeCalls()).toBe(0);
    expect(vi.mocked(beginRecordedWrite)).not.toHaveBeenCalled();
    // 取消删除：属性字节原样保留。
    confirm.answer(undefined);
    await waitForFrame(panel, 'data-busy="0"');
    expect(writeCalls()).toBe(0);
    expect((await propsOf('trunk'))['p-bin'].value.equals(bytes)).toBe(true);
  });

  it('文件上的 svn:executable：开启后 propget 读到 *，关闭后消失', async () => {
    const file = join(trunk, 'f.txt');
    const panel = await openPanel(file, EMPTY_COUNT);
    panel.sendIntent({ kind: 'newProperty' });
    await waitForFrame(panel, t.newFormHeading);
    panel.sendIntent({ kind: 'syncInput', fieldId: 'prop-name', value: 'svn:executable', inputRevision: 1 });
    await waitForFrame(panel, 'type="checkbox"');
    panel.sendIntent({ kind: 'syncInput', fieldId: 'prop-value', value: 'true', inputRevision: 2 });
    panel.sendIntent({ kind: 'saveProperty' });
    await waitForFrame(panel, format(t.savedNotice, { name: 'svn:executable' }));
    expect(lab.svn(['propget', 'svn:executable', '--strict', '--', 'f.txt'], trunk).trim()).toBe('*');
    // 关闭开关等同删除属性（先确认）。
    vscodeMock.confirmResult = t.toggleOffConfirmButton;
    panel.sendIntent({ kind: 'syncInput', fieldId: 'prop-value', value: 'false', inputRevision: 3 });
    panel.sendIntent({ kind: 'saveProperty' });
    await waitForFrame(panel, format(t.deletedNotice, { name: 'svn:executable' }));
    expect('svn:executable' in (await propsOf('trunk/f.txt'))).toBe(false);
  });
});

describe('属性面板：错误呈现与回读结算', () => {
  it('svn:eol-style 非法值显示 E135001，回读未变化时操作记录被移除', async () => {
    // svn:eol-style 只能设在文件上（目录上是 E200009），非法值由文件上的
    // propset 以 E135001 拒绝。
    const panel = await openPanel(join(trunk, 'f.txt'), EMPTY_COUNT);
    panel.sendIntent({ kind: 'newProperty' });
    await waitForFrame(panel, t.newFormHeading);
    panel.sendIntent({ kind: 'syncInput', fieldId: 'prop-name', value: 'svn:eol-style', inputRevision: 1 });
    panel.sendIntent({ kind: 'syncInput', fieldId: 'prop-value', value: 'bogus', inputRevision: 2 });
    panel.sendIntent({ kind: 'saveProperty' });
    await waitForFrame(panel, 'E135001');
    const html = panel.lastRender()!.html;
    // 错误落在值字段（field-error）与横幅，属性未写入。
    expect(html).toContain('class="field-error"');
    expect(html).toContain(t.writeErrorTitle);
    expect('svn:eol-style' in (await propsOf('trunk/f.txt'))).toBe(false);
    // 回读确认未生效：操作记录按未生效结算（记录移除、写限制解除）。
    const registry = getOperationRegistry();
    expect(registry.pendingForWcRoot(wcRoot)).toHaveLength(0);
    expect(registry.writeRestriction(wcRoot)).toBeUndefined();
  });

  it('忙碌期间保存意图被拒绝（toast 提示，不重复派发写入）', async () => {
    const panel = await openPanel(trunk, EMPTY_COUNT);
    panel.sendIntent({ kind: 'newProperty' });
    await waitForFrame(panel, t.newFormHeading);
    panel.sendIntent({ kind: 'syncInput', fieldId: 'prop-name', value: 'p-busy', inputRevision: 1 });
    panel.sendIntent({ kind: 'syncInput', fieldId: 'prop-value', value: 'v', inputRevision: 2 });
    let release!: (result: { exitCode: number; stdout: string; stderr: string }) => void;
    vi.mocked(writeNodeProperty).mockImplementationOnce(
      () => new Promise((resolve) => { release = resolve; }),
    );
    panel.sendIntent({ kind: 'saveProperty' });
    await vi.waitFor(() => {
      expect(vi.mocked(writeNodeProperty).mock.calls.length).toBe(1);
    });
    // 写入在途：面板 busy，保存按钮禁用。
    await waitForFrame(panel, 'data-busy="1"');
    expect(panel.lastRender()!.html).toMatch(/data-intent="saveProperty"[^>]*disabled/);
    // busy 中再次保存：宿主守卫拒绝并 toast，控制器不再收到意图。
    const toastsBefore = panel.toasts().filter((m) => m.includes('已忽略重复请求')).length;
    panel.sendIntent({ kind: 'saveProperty' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(panel.toasts().filter((m) => m.includes('已忽略重复请求')).length).toBe(toastsBefore + 1);
    expect(vi.mocked(writeNodeProperty).mock.calls.length).toBe(1);
    release({ exitCode: 0, stdout: '', stderr: '' });
    await waitForFrame(panel, format(t.savedNotice, { name: 'p-busy' }));
    expect(getOperationRegistry().pendingForWcRoot(wcRoot)).toHaveLength(0);
  });

  it('同资源被在途操作拒绝时面板转只读并放行重读', async () => {
    // 预置一条 unknown 记录占用本副本（模拟其他面板结果未决）。
    const registry = getOperationRegistry();
    const begin = await registry.begin({
      wcRoot, targetRelPath: 'trunk', nodeKind: 'dir', kind: 'property',
      propertyIntent: { targetRelPath: 'trunk', name: 'p-x', action: 'set', valueBytes: 1, valueDigest: 'aa' },
    });
    if (!begin.ok) {
      throw new Error('预置受限记录失败');
    }
    await registry.markPhase(begin.operationId, 'unknown');
    lab.svn(['propset', 'p-note', 'hello', '--', '.'], trunk);
    const panel = await openPanel(trunk, 'p-note');
    await waitForFrame(panel, t.restrictionTitle);
    const html = panel.lastRender()!.html;
    // 只读：保存/新增/删除禁用；重读入口可用（横幅与标题区动作）。
    expect(html).toMatch(/data-intent="saveProperty"[^>]*disabled/);
    expect(html).toMatch(/data-intent="newProperty"[^>]*disabled/);
    expect(html).toMatch(/data-intent="deleteProperty"[^>]*disabled/);
    expect(html).toMatch(/data-intent="bannerAction" data-banner-id="restricted" data-action-id="refresh"/);
  });

  it('受限横幅的「重新读取」按钮触发重读：占用记录结束后横幅消失', async () => {
    const registry = getOperationRegistry();
    const begin = await registry.begin({
      wcRoot, targetRelPath: 'trunk', nodeKind: 'dir', kind: 'property',
      propertyIntent: { targetRelPath: 'trunk', name: 'p-x', action: 'set', valueBytes: 1, valueDigest: 'aa' },
    });
    if (!begin.ok) {
      throw new Error('预置受限记录失败');
    }
    await registry.markPhase(begin.operationId, 'unknown');
    lab.svn(['propset', 'p-note', 'hello', '--', '.'], trunk);
    // 等数据帧再断言：读取中的首帧同样带受限横幅，但忙碌行不放行重读。
    const panel = await openPanel(trunk, 'p-note');
    const button = panel.lastRender()!.html.match(/<button[^>]*data-intent="bannerAction"[^>]*>/)?.[0] ?? '';
    expect(button).toContain('data-banner-id="restricted"');
    expect(button).toContain('data-action-id="refresh"');
    expect(button).not.toContain('disabled');
    await registry.finish(begin.operationId);
    panel.sendIntent({ kind: 'bannerAction', bannerId: 'restricted', actionId: 'refresh' });
    // 占用已解除：重读后面板脱离只读，横幅消失。
    await waitForFrame(panel, t.reloadedNotice);
    expect(panel.lastRender()!.html).not.toContain(t.restrictionTitle);
  });

  it('加载失败横幅的「重新读取」按钮在故障排除后恢复', async () => {
    lab.svn(['propset', 'p-note', 'hello', '--', '.'], trunk);
    const panel = await openPanel(trunk, 'p-note');
    // svn 命令暂时失败（替身以非零退出）：重读呈现加载失败横幅。
    vscodeMock.config.svnPath = '/usr/bin/false';
    try {
      panel.sendIntent({ kind: 'refresh' });
      await waitForFrame(panel, t.loadErrorTitle);
      const button = panel.lastRender()!.html.match(/<button[^>]*data-intent="bannerAction"[^>]*>/)?.[0] ?? '';
      expect(button).toContain('data-banner-id="error"');
      expect(button).toContain('data-action-id="refresh"');
      delete vscodeMock.config.svnPath;
      panel.sendIntent({ kind: 'bannerAction', bannerId: 'error', actionId: 'refresh' });
      await waitForFrame(panel, 'p-note');
      expect(panel.lastRender()!.html).not.toContain(t.loadErrorTitle);
    } finally {
      delete vscodeMock.config.svnPath;
    }
  });
});

describe('属性面板：动作在途', () => {
  it('保存流程的写入前复核挂起期间再次保存：不进入第二个流程，会话不被误标只读', async () => {
    lab.svn(['propset', 'p-note', 'hello', '--', '.'], trunk);
    const panel = await openPanel(trunk, 'p-note');
    panel.sendIntent({ kind: 'syncInput', fieldId: 'prop-value', value: 'changed', inputRevision: 1 });
    await waitForFrame(panel, '>changed</textarea>');
    const held = holdNextRead();
    panel.sendIntent({ kind: 'saveProperty' });
    await vi.waitFor(() => expect(held.entered()).toBe(true));
    // 动作已受理：登记与写入都还没发生，面板已在忙碌态。
    const pendingHtml = panel.lastRender()!.html;
    expect(pendingHtml).toContain('data-busy="1"');
    expect(pendingHtml).toMatch(new RegExp(`data-intent="saveProperty"[^>]*title="${t.saveBlockedBusy}"[^>]*disabled`));
    const readsBefore = readCalls();
    const rejectionsBefore = busyRejections(panel);
    panel.sendIntent({ kind: 'saveProperty' });
    panel.sendIntent({ kind: 'deleteProperty' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    // 重复请求被宿主守卫拒绝并提示，控制器没有为它们做写入前复核。
    expect(busyRejections(panel)).toBe(rejectionsBefore + 2);
    expect(readCalls()).toBe(readsBefore);
    expect(writeCalls()).toBe(0);
    held.release();
    await waitForFrame(panel, format(t.savedNotice, { name: 'p-note' }));
    expect((await propsOf('trunk'))['p-note'].value.toString()).toBe('changed');
    // 只写入一次；全程没有出现只读横幅、「外部修改」错误与占用提示。
    expect(writeCalls()).toBe(1);
    const frames = renderFramesOf(panel);
    expect(frames.some((html) => html.includes(t.restrictionTitle))).toBe(false);
    expect(frames.some((html) => html.includes(t.externalModifiedTitle))).toBe(false);
    expect(vscodeMock.warning).toEqual([]);
    // 流程结束：在途标志清除，面板回到可操作状态。
    await waitForFrame(panel, 'data-busy="0"');
    expect(panel.lastRender()!.html).not.toMatch(/data-intent="newProperty"[^>]*disabled/);
  });

  it('删除确认框打开期间面板忙碌：重复的保存与删除被拒绝，取消确认后在途标志清除', async () => {
    lab.svn(['propset', 'p-a', 'one', '--', '.'], trunk);
    lab.svn(['propset', 'p-b', 'two', '--', '.'], trunk);
    const panel = await openPanel(trunk, 'p-a');
    const confirm = holdNextConfirm();
    panel.sendIntent({ kind: 'deleteProperty' });
    await vi.waitFor(() => expect(confirm.opened()).toBe(true));
    expect(vscodeMock.warning.at(-1)).toContain(format(t.deleteConfirmTitle, { name: 'p-a' }));
    // 确认框打开期间：面板忙碌。
    expect(panel.lastRender()!.html).toContain('data-busy="1"');
    const readsBefore = readCalls();
    const rejectionsBefore = busyRejections(panel);
    // 选中行在忙碌放行表内：控制器仍守住，在途动作的目标不被切走。
    panel.sendIntent({ kind: 'selectProperty', id: 'p-b' });
    panel.sendIntent({ kind: 'saveProperty' });
    panel.sendIntent({ kind: 'deleteProperty' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(busyRejections(panel)).toBe(rejectionsBefore + 2);
    expect(readCalls()).toBe(readsBefore);
    expect(writeCalls()).toBe(0);
    expect(panel.lastRender()!.html).toMatch(/value="p-a" data-field-id="prop-name"/);
    // 取消确认：流程结束、在途标志清除，属性未删除。
    confirm.answer(undefined);
    await waitForFrame(panel, 'data-busy="0"');
    expect(writeCalls()).toBe(0);
    expect('p-a' in (await propsOf('trunk'))).toBe(true);
    // 清除后动作可再次受理：确认删除照常执行。
    vscodeMock.holdConfirm = undefined;
    vscodeMock.confirmResult = t.deleteConfirmButton;
    panel.sendIntent({ kind: 'deleteProperty' });
    await waitForFrame(panel, format(t.deletedNotice, { name: 'p-a' }));
    expect('p-a' in (await propsOf('trunk'))).toBe(false);
  });

  it('登记被其他操作占用拒绝：面板转只读、不写入，在途标志清除', async () => {
    lab.svn(['propset', 'p-note', 'hello', '--', '.'], trunk);
    const panel = await openPanel(trunk, 'p-note');
    // 登记入口按「同资源被在途/受限操作占用」拒绝（提示由登记入口负责）。
    vi.mocked(beginRecordedWrite).mockResolvedValueOnce(undefined);
    panel.sendIntent({ kind: 'syncInput', fieldId: 'prop-value', value: 'changed', inputRevision: 1 });
    panel.sendIntent({ kind: 'saveProperty' });
    await waitForFrame(panel, t.restrictionTitle);
    expect(vi.mocked(beginRecordedWrite)).toHaveBeenCalledTimes(1);
    expect(writeCalls()).toBe(0);
    expect((await propsOf('trunk'))['p-note'].value.toString()).toBe('hello');
    // 在途标志清除：忙碌结束，只剩只读受限（保存禁用的原因是受限而非忙碌），
    // 受限横幅的「重新读取」照常可用。
    const html = panel.lastRender()!.html;
    expect(html).toContain('data-busy="0"');
    expect(html).toMatch(new RegExp(`data-intent="saveProperty"[^>]*title="${t.saveBlockedRestricted}"[^>]*disabled`));
    expect(html).toMatch(/data-intent="bannerAction" data-banner-id="restricted" data-action-id="refresh"/);
  });

  it('动作在途期间同目标重入只显示面板，不重读打断在途动作', async () => {
    lab.svn(['propset', 'p-note', 'hello', '--', '.'], trunk);
    const panel = await openPanel(trunk, 'p-note');
    const confirm = holdNextConfirm();
    panel.sendIntent({ kind: 'deleteProperty' });
    await vi.waitFor(() => expect(confirm.opened()).toBe(true));
    const readsBefore = readCalls();
    const revisionBefore = panel.lastRender()!.formRevision;
    const revealedBefore = panel.revealed;
    await commandEditProperties(makeUri(trunk));
    expect(panel.revealed).toBe(revealedBefore + 1);
    // 只有入口的已纳管探测读了一次属性，会话没有重读。
    expect(readCalls()).toBe(readsBefore + 1);
    expect(panel.lastRender()!.formRevision).toBe(revisionBefore);
    expect(panel.lastRender()!.html).toContain('data-busy="1"');
    confirm.answer(undefined);
    await waitForFrame(panel, 'data-busy="0"');
    expect(writeCalls()).toBe(0);
    expect('p-note' in (await propsOf('trunk'))).toBe(true);
  });
});

describe('属性面板：切换目标', () => {
  /** 打开 trunk（p-note=hello）并把值草稿改成 changed，留下未保存改动。 */
  async function openWithUnsavedChange(): Promise<FakePanel> {
    lab.svn(['propset', 'p-note', 'hello', '--', '.'], trunk);
    // 另一个目标带自己的属性，用来核对切换后的面板内容。
    lab.svn(['propset', 'p-file', 'x', '--', 'f.txt'], trunk);
    const panel = await openPanel(trunk, 'p-note');
    panel.sendIntent({ kind: 'syncInput', fieldId: 'prop-value', value: 'changed', inputRevision: 1 });
    await waitForFrame(panel, '>changed</textarea>');
    return panel;
  }

  /** 对另一目标（trunk/f.txt）发起打开，并等到「放弃并切换」确认框弹出。 */
  async function openOtherTarget(): Promise<{ opening: Promise<void>; confirm: ReturnType<typeof holdNextConfirm> }> {
    const confirm = holdNextConfirm();
    const opening = commandEditProperties(makeUri(join(trunk, 'f.txt')));
    await vi.waitFor(() => expect(confirm.opened()).toBe(true));
    expect(vscodeMock.warning).toEqual([t.switchDiscardTitle]);
    return { opening, confirm };
  }

  it('确认框挂起期间面板被关闭：确认后命令不抛错，新目标照常打开', async () => {
    const panel = await openWithUnsavedChange();
    const { opening, confirm } = await openOtherTarget();
    // 确认框挂起期间用户关闭了面板。
    panel.dispose();
    confirm.answer(t.switchDiscardButton);
    await expect(opening).resolves.toBeUndefined();
    // 按新打开处理：新建的面板显示新目标的属性，全程只有那一次确认框。
    const reopened = await waitPanel('data-row-id="p-file"');
    expect(reopened).not.toBe(panel);
    expect(vscodeMock.panels).toHaveLength(2);
    expect(reopened.lastRender()!.html).not.toContain('data-row-id="p-note"');
    expect(vscodeMock.warning).toEqual([t.switchDiscardTitle]);
    expect(writeCalls()).toBe(0);
  });

  it('确认框挂起期间面板进入忙碌：确认后沿用「切换被拒」提示，原目标不变', async () => {
    const panel = await openWithUnsavedChange();
    const { opening, confirm } = await openOtherTarget();
    // 确认框挂起期间删除当前属性：删除确认立即通过，写入前复核挂起，面板忙碌。
    const held = holdNextRead();
    vscodeMock.holdConfirm = undefined;
    vscodeMock.confirmResult = t.deleteConfirmButton;
    panel.sendIntent({ kind: 'deleteProperty' });
    await vi.waitFor(() => expect(held.entered()).toBe(true));
    // 确认放弃并切换：面板忙碌，切换被拒并提示，原面板仍是原目标。
    confirm.answer(t.switchDiscardButton);
    await expect(opening).resolves.toBeUndefined();
    const rejected = vscodeMock.warning.at(-1) ?? '';
    expect(rejected.startsWith(strings.panel.panelBusySwitchRejected.replace('{target}', '')), rejected).toBe(true);
    expect(rejected).toContain('f.txt');
    expect(panel.lastRender()!.html).toContain('data-busy="1"');
    expect(panel.lastRender()!.html).toContain('data-row-id="p-note"');
    // 在途的删除照常完成。
    held.release();
    await waitForFrame(panel, format(t.deletedNotice, { name: 'p-note' }));
    expect('p-note' in (await propsOf('trunk'))).toBe(false);
    expect('p-file' in (await propsOf('trunk'))).toBe(false);
  });
});

describe('属性面板：属性输出频道命令回显', () => {
  /** 属性输出频道（按频道标题查找 mock 替身）的行。 */
  function propertyLines(): string[] {
    const channel = vscodeMock.outputChannels.find((ch) => ch.name === strings.output.titleProperty);
    if (!channel) {
      throw new Error('属性输出频道未创建');
    }
    return channel.lines;
  }

  it('打开面板读取后，属性频道回显 proplist 命令行与退出码', async () => {
    lab.svn(['propset', 'p-note', 'hello', '--', '.'], trunk);
    await openPanel(trunk, 'p-note');
    const lines = propertyLines();
    expect(lines).toContain(`> svn proplist --xml --verbose --depth empty -- trunk  (cwd: ${wcRoot})`);
    expect(lines).toContain('退出码: 0');
  });

  it('保存属性后，属性频道回显 propset 命令行与写入前后的读取', async () => {
    lab.svn(['propset', 'p-note', 'hello', '--', '.'], trunk);
    const panel = await openPanel(trunk, 'p-note');
    const before = propertyLines().length;
    panel.sendIntent({ kind: 'syncInput', fieldId: 'prop-value', value: 'changed', inputRevision: 1 });
    panel.sendIntent({ kind: 'saveProperty' });
    await waitForFrame(panel, format(t.savedNotice, { name: 'p-note' }));
    const lines = propertyLines().slice(before);
    // 设置经私有临时值文件传入：回显行带真实值文件路径。
    expect(lines.some((l) => l.startsWith('> svn propset p-note --file ') && l.includes(`(cwd: ${wcRoot})`))).toBe(true);
    // 写入前复核与保存后重读：保存期间至少再回显两次 proplist。
    expect(lines.filter((l) => l.includes('svn proplist')).length).toBeGreaterThanOrEqual(2);
    // 复核、propset 与保存后重读各记录一次退出码（成功路径不做回读结算）。
    expect(lines.filter((l) => l.includes('退出码: 0')).length).toBeGreaterThanOrEqual(3);
  });
});
