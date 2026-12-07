/**
 * 文件锁面板的宿主链路测试：vscode 替身 + 内存操作登记 + 真实锁助手 + 本地
 * 实验仓库（svnadmin create + file:// 检出两份副本，不碰任何远端服务器与
 * 全局配置），从面板意图驱动控制器：文件入口直接显示远端锁、目录入口先
 * 「待查询 / 本地有锁，待核实」选中后才归属、加锁与解锁闭环、被夺锁后的
 * 状态核对、夺锁与强制解锁的确认与取消、确认后锁被改变不派发、基线落后
 * 的结算、本地缺失与未提交新增条目的动作可见性、锁动作成功后面板回到
 * 可操作状态；以及读取抛出（进程级失败）时的加载失败、待重试与不卡忙碌、
 * 动作受理后的选中行与备注约束、认证失败不回读、面板关闭后停止重读。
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
import { SvnError } from '../src/core/errors';
import { inspectPanel, resetPanelRegistry } from '../src/host/panel/host';
import { disposeOutputChannel, resetOutputState } from '../src/host/output';
import { format, strings } from '../src/host/i18n';
import { createSvnLab, type SvnLab } from './helpers';

// writeNodeLock、readRemoteLock、readDirectoryFiles 与 readLocalLock 换成可
// 观察的包装（默认仍走真实实现）：确认与取消用例需要断言「没有派发写入」，
// 派发准备的用例需要挂起或让远端读取失败，读取抛出用例让读取抛 SvnError；
// 其余用例全部执行真实 svn。
vi.mock('../src/core/fileLock', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/fileLock')>();
  return {
    ...actual,
    writeNodeLock: vi.fn((...args: Parameters<typeof actual.writeNodeLock>) =>
      actual.writeNodeLock(...args)),
    readRemoteLock: vi.fn((...args: Parameters<typeof actual.readRemoteLock>) =>
      actual.readRemoteLock(...args)),
    readDirectoryFiles: vi.fn((...args: Parameters<typeof actual.readDirectoryFiles>) =>
      actual.readDirectoryFiles(...args)),
    readLocalLock: vi.fn((...args: Parameters<typeof actual.readLocalLock>) =>
      actual.readLocalLock(...args)),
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
  /** 模态确认结果：字符串（确认按钮）、undefined（取消）或挂起的 Promise。 */
  confirmResult: undefined as string | undefined,
  confirmDeferred: undefined as Promise<string> | undefined,
  config: {} as Record<string, unknown>,
  outputChannels: [] as Array<{ lines: string[]; appendLine(l: string): void; show(): void; dispose(): void }>,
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
    createOutputChannel: () => {
      const ch = {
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
      if (vscodeMock.confirmDeferred !== undefined) {
        return vscodeMock.confirmDeferred;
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

import { commandShowLocks, resetLockPanelForTest, setLockPanelContext } from '../src/host/panel/panels/locks';
import { readDirectoryFiles, readLocalLock, readRemoteLock, writeNodeLock } from '../src/core/fileLock';

const t = strings.lockPanel;

const makeUri = (fsPath: string): vscode.Uri => ({ fsPath, scheme: 'file' }) as unknown as vscode.Uri;

let lab: SvnLab;
let wcRoot: string;
let trunk: string;
let wcBTrunk: string;
/** 真实工作副本锁（产品同款 helper）：begin 时取得租约，写入才能按
 * leaseOperationId 显式派发（内存 registry 不带锁组件时没有租约可绑）。 */
let locksDir: string;
let locks: WorkspaceLocks;

beforeAll(() => {
  locksDir = join(mkdtempSync(join(tmpdir(), 'svn-anywhere-lock-flow-locks-')));
  const helper = join(locksDir, 'workspace-lock');
  execFileSync(process.env.CC || 'cc', ['src/native/workspace-lock.c', '-o', helper]);
  locks = new WorkspaceLocks(join(locksDir, 'locks'), helper);
});

afterAll(() => {
  rmSync(locksDir, { recursive: true, force: true });
});

/** 打开面板并等待出现期望文本的渲染帧。 */
async function openPanel(target: string, expectText: string): Promise<FakePanel> {
  void commandShowLocks(makeUri(target));
  const start = Date.now();
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const panel = vscodeMock.panels.at(-1);
    const render = panel?.lastRender();
    if (panel && render && render.html.includes(expectText)) {
      return panel;
    }
    if (Date.now() - start > 10000) {
      throw new Error(`文件锁面板数据帧未出现：${expectText}\nlast=${panel?.lastRender()?.html.slice(0, 300)}`);
    }
  }
}

/** 等待面板渲染帧包含期望文本。 */
async function waitForFrame(panel: FakePanel, expectText: string, timeoutMs = 10000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (panel.lastRender()?.html.includes(expectText)) {
      return;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`等待渲染超时：${expectText}\nlast=${panel.lastRender()?.html.slice(0, 400)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** 等待面板最新渲染帧满足条件。 */
async function waitUntil(panel: FakePanel, ready: (html: string) => boolean, label: string, timeoutMs = 10000): Promise<void> {
  const start = Date.now();
  for (;;) {
    const html = panel.lastRender()?.html ?? '';
    if (ready(html)) {
      return;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`等待渲染超时：${label}\nlast=${html.slice(0, 400)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** 等待面板收到包含指定文本的 toast。 */
async function waitForToast(panel: FakePanel, expectText: string, timeoutMs = 10000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (panel.toasts().some((message) => message.includes(expectText))) {
      return;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`等待 toast 超时：${expectText}\ntoasts=${JSON.stringify(panel.toasts())}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** 真实的远端锁读取（替身包装内保存的默认实现）。 */
function realReadRemoteLock(): typeof readRemoteLock {
  const original = vi.mocked(readRemoteLock).getMockImplementation();
  if (!original) {
    throw new Error('readRemoteLock 替身没有默认实现');
  }
  return original;
}

/** 暂时替换远端锁读取，用完恢复默认实现。 */
async function withReadRemoteLock(
  replacement: typeof readRemoteLock,
  work: () => Promise<void>,
): Promise<void> {
  const original = realReadRemoteLock();
  vi.mocked(readRemoteLock).mockImplementation(replacement);
  try {
    await work();
  } finally {
    vi.mocked(readRemoteLock).mockImplementation(original);
  }
}

/**
 * 暂时替换任意一个读取替身，用完恢复默认实现；replacement 收到被替换的
 * 默认实现，需要放行其余调用的场景转调它。
 */
async function withStub<T extends (...args: never[]) => Promise<unknown>>(
  stub: { getMockImplementation(): T | undefined; mockImplementation(impl: T): unknown },
  replacement: (real: T) => T,
  work: () => Promise<void>,
): Promise<void> {
  const original = stub.getMockImplementation();
  if (!original) {
    throw new Error('读取替身没有默认实现');
  }
  stub.mockImplementation(replacement(original));
  try {
    await work();
  } finally {
    stub.mockImplementation(original);
  }
}

/** 读取进程级失败（超时）抛出的错误对象：读取函数对它抛 SvnError 而不是返回 error。 */
function readTimeout(): SvnError {
  return new SvnError({
    message: 'svn info 超时（120000 毫秒），进程已终止',
    command: ['info', '--xml', '--non-interactive', '--', 'trunk/a.txt'],
    code: 'TIMEOUT',
  });
}

/** 面板里某一行的单元格。 */
function rowCellsOf(id: string): Record<string, string> | undefined {
  const row = inspectPanel('locks')?.state?.table?.rows.find((item) => item.id === id);
  return row?.cells as Record<string, string> | undefined;
}

/** 详情里加锁备注输入框的当前值。 */
function commentDraftOf(): string | undefined {
  const sections = inspectPanel('locks')?.state?.detail?.sections ?? [];
  const form = sections.find((section) => section.kind === 'form');
  return form && form.kind === 'form' ? form.form.fields[0]?.value : undefined;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetRunningOperationsForTest();
  vscodeMock.panels.length = 0;
  vscodeMock.information.length = 0;
  vscodeMock.warning.length = 0;
  vscodeMock.confirmResult = undefined;
  vscodeMock.confirmDeferred = undefined;
  vscodeMock.outputChannels.length = 0;
  setOperationRegistryForTest(new OperationRegistry(undefined, locks));
  lab = createSvnLab('svn-anywhere-lock-flow-');
  // 检出整个仓库到 wc（面板的副本根），目标目录是 wc/trunk；wcB 是另一份
  // 副本，用于夺锁与提交新修订。
  const seed = join(lab.root, 'seed');
  mkdirSync(join(seed, 'docs'), { recursive: true });
  writeFileSync(join(seed, 'a.txt'), 'a\n');
  writeFileSync(join(seed, 'b.txt'), 'b\n');
  writeFileSync(join(seed, "quo'te.txt"), 'q\n');
  writeFileSync(join(seed, 'docs', 'd.txt'), 'd\n');
  lab.svn(['import', '-q', '-m', 'r1', seed, `${lab.repoUrl}/trunk`]);
  wcRoot = lab.checkout('wc');
  trunk = join(wcRoot, 'trunk');
  const wcB = lab.checkout('wcB');
  wcBTrunk = join(wcB, 'trunk');
  setLockPanelContext({
    extensionUri: { scheme: 'file', path: '/ext', fsPath: '/ext', toString: () => 'file:///ext' } as never,
    subscriptions: [],
  } as never);
});

afterEach(() => {
  resetPanelRegistry();
  resetLockPanelForTest();
  resetOutputState();
  disposeOutputChannel();
  setOperationRegistryForTest(undefined);
  lab.cleanup();
});

describe('文件入口与目录入口的打开', () => {
  it('文件入口打开即显示远端锁（持有人与本副本持锁）', async () => {
    lab.svn(['lock', '-m', 'my-lock', '--', 'a.txt'], trunk);
    const panel = await openPanel(join(trunk, 'a.txt'), t.remoteOwn);
    const html = panel.lastRender()!.html;
    // 详情显示路径、URL、持有人与创建时间；本地令牌与远端一致为本副本持锁。
    expect(html).toContain('a.txt');
    expect(html).toContain(t.detailOwner);
    expect(html).toContain(t.detailCreated);
    expect(html).toContain('my-lock');
    const raw = lab.svn(['info', '--xml', '--', 'a.txt'], trunk);
    expect(raw).toContain('<lock>');
    // 本副本持锁时提供解锁与强制解锁，不提供锁定文件与夺锁。
    expect(html).toMatch(/data-intent="unlockFile"/);
    expect(html).not.toMatch(/data-intent="lockFile"/);
  });

  it('目录入口初始显示待查询与本地有锁，待核实；选中后才显示归属', async () => {
    lab.svn(['lock', '-m', 'mine', '--', 'a.txt'], trunk);
    const panel = await openPanel(trunk, 'a.txt');
    const html = panel.lastRender()!.html;
    // 有本地令牌的 a.txt 显示待核实；没有的 b.txt 显示待查询；不提前判定归属。
    expect(html).toContain(t.remoteLocalPending);
    expect(html).toContain(t.remotePendingQuery);
    expect(html).not.toContain(t.remoteOwn);
    expect(html).not.toContain(t.remoteOther);
    expect(html).not.toContain(t.remoteUnlocked);
    // 查询返回之前不提供锁操作。
    expect(html).not.toMatch(/data-intent="lockFile"/);
    // 选中 a.txt 后按真实 URL 查询远端锁并改写为本副本持锁。
    panel.sendIntent({ kind: 'selectLockFile', id: 'a.txt' });
    await waitForFrame(panel, t.remoteOwn);
  });

  it('另一份副本夺锁后重新打开面板先显示本地有锁，待核实，选中查询后显示其他副本持锁', async () => {
    lab.svn(['lock', '-m', 'mine', '--', 'a.txt'], trunk);
    lab.svn(['lock', '--force', '--', 'a.txt'], wcBTrunk);
    const panel = await openPanel(trunk, 'a.txt');
    expect(panel.lastRender()!.html).toContain(t.remoteLocalPending);
    panel.sendIntent({ kind: 'selectLockFile', id: 'a.txt' });
    await waitForFrame(panel, t.remoteOther);
    const html = panel.lastRender()!.html;
    expect(html).toContain(t.detailOwner);
    // 详情注明本地残留的失效令牌。
    expect(html).toContain('失效令牌');
  });
});

describe('加锁与解锁', () => {
  it('目录入口选中未锁定文件，加锁成功后显示本副本持锁且远端有令牌与备注', async () => {
    const panel = await openPanel(trunk, 'b.txt');
    panel.sendIntent({ kind: 'selectLockFile', id: 'b.txt' });
    await waitForFrame(panel, t.remoteUnlocked);
    expect(panel.lastRender()!.html).toMatch(/data-intent="lockFile"/);
    // 填写备注后加锁。
    panel.sendIntent({ kind: 'syncInput', fieldId: 'lock-comment', value: '流程备注', inputRevision: 1 });
    panel.sendIntent({ kind: 'lockFile' });
    await waitForFrame(panel, t.remoteOwn);
    expect(panel.lastRender()!.html).toContain(t.lockedNotice);
    const raw = lab.svn(['info', '--xml', '--', 'b.txt'], trunk);
    expect(raw).toContain('<lock>');
    expect(raw).toContain('流程备注');
    // 成功后没有未决记录。
    expect(getOperationRegistry().pendingForWcRoot(wcRoot)).toHaveLength(0);
  });

  it('锁动作成功后面板回到可操作状态，同一面板可以继续下一次锁动作', async () => {
    const panel = await openPanel(trunk, 'b.txt');
    panel.sendIntent({ kind: 'selectLockFile', id: 'b.txt' });
    await waitForFrame(panel, t.remoteUnlocked);
    panel.sendIntent({ kind: 'lockFile' });
    await waitForFrame(panel, t.remoteOwn);
    // 成功后必须恢复到可操作：停在忙碌会让写意图被放行表拒绝、切换目标被拒，
    // 只能关闭面板重开。
    expect(inspectPanel('locks')?.state?.busy).toBe(false);
    expect(panel.lastRender()!.html).not.toContain(t.summarySaving);
    expect(panel.lastRender()!.html).toContain(t.lockedNotice);
    panel.sendIntent({ kind: 'unlockFile' });
    await waitForFrame(panel, t.unlockedNotice);
    const state = inspectPanel('locks')?.state;
    expect(state?.busy).toBe(false);
    const row = state?.table?.rows.find((item) => item.id === 'b.txt');
    expect((row?.cells as Record<string, string> | undefined)?.remote).toBe(t.remoteUnlocked);
    expect(lab.svn(['info', '--xml', '--', 'b.txt'], trunk)).not.toContain('<lock>');
    expect(getOperationRegistry().pendingForWcRoot(wcRoot)).toHaveLength(0);
  });

  it('本副本持锁时普通解锁成功，远端锁消失', async () => {
    lab.svn(['lock', '-m', 'mine', '--', 'b.txt'], trunk);
    const panel = await openPanel(trunk, 'b.txt');
    panel.sendIntent({ kind: 'selectLockFile', id: 'b.txt' });
    await waitForFrame(panel, t.remoteOwn);
    panel.sendIntent({ kind: 'unlockFile' });
    await waitForFrame(panel, t.remoteUnlocked);
    expect(panel.lastRender()!.html).toContain(t.unlockedNotice);
    expect(lab.svn(['info', '--xml', '--', 'b.txt'], trunk)).not.toContain('<lock>');
    expect(getOperationRegistry().pendingForWcRoot(wcRoot)).toHaveLength(0);
  });
});

describe('夺锁与强制解锁的确认', () => {
  /** 预置：wcB 持锁，面板（wcA）查询显示其他副本持锁。 */
  async function prepareOtherLock(panel: FakePanel): Promise<void> {
    lab.svn(['lock', '-m', 'theirs', '--', 'a.txt'], wcBTrunk);
    panel.sendIntent({ kind: 'selectLockFile', id: 'a.txt' });
    await waitForFrame(panel, t.remoteOther);
    expect(panel.lastRender()!.html).toMatch(/data-intent="stealLock"/);
  }

  it('夺锁取消确认不派发；确认后执行并换持锁副本', async () => {
    const panel = await openPanel(trunk, 'a.txt');
    await prepareOtherLock(panel);
    // 取消：模态出现但不派发。
    vscodeMock.confirmResult = undefined;
    panel.sendIntent({ kind: 'stealLock' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(vi.mocked(writeNodeLock).mock.calls.length).toBe(0);
    // 确认：完整路径与原持有人出现在确认框；派发后本副本持锁。
    vscodeMock.confirmResult = t.confirmButton;
    panel.sendIntent({ kind: 'stealLock' });
    await waitForFrame(panel, t.remoteOwn);
    expect(vi.mocked(writeNodeLock).mock.calls.length).toBe(1);
    const warning = vscodeMock.warning.at(-1) ?? '';
    expect(warning).toContain('a.txt');
    expect(warning).not.toBe('');
    expect(lab.svn(['info', '--xml', '--', 'a.txt'], trunk)).toContain('<lock>');
  });

  it('强制解锁取消确认不派发', async () => {
    lab.svn(['lock', '-m', 'mine', '--', 'b.txt'], trunk);
    const panel = await openPanel(trunk, 'b.txt');
    panel.sendIntent({ kind: 'selectLockFile', id: 'b.txt' });
    await waitForFrame(panel, t.remoteOwn);
    expect(panel.lastRender()!.html).toMatch(/data-intent="forceUnlock"/);
    vscodeMock.confirmResult = undefined;
    panel.sendIntent({ kind: 'forceUnlock' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(vi.mocked(writeNodeLock).mock.calls.length).toBe(0);
    // 锁仍在：详情仍显示本副本持锁。
    expect(panel.lastRender()!.html).toContain(t.remoteOwn);
    expect(lab.svn(['info', '--xml', '--', 'b.txt'], trunk)).toContain('<lock>');
  });

  it('确认后锁被另一客户端改变时不派发并提示锁已变化', async () => {
    const panel = await openPanel(trunk, 'a.txt');
    await prepareOtherLock(panel);
    // 挂起确认模态：模态出现后、确认结算前，另一客户端夺锁改变远端令牌。
    let releaseConfirm!: (value: string) => void;
    vscodeMock.confirmDeferred = new Promise<string>((resolve) => { releaseConfirm = resolve; });
    panel.sendIntent({ kind: 'stealLock' });
    await vi.waitFor(() => {
      expect(vscodeMock.warning.length).toBeGreaterThan(0);
    });
    lab.svn(['lock', '--force', '--', 'a.txt'], wcBTrunk);
    releaseConfirm(t.confirmButton);
    await waitForFrame(panel, t.lockChangedTitle);
    // 未派发写入；界面回到重新读取后的实际状态（仍是其他副本持锁）。
    expect(vi.mocked(writeNodeLock).mock.calls.length).toBe(0);
    expect(panel.lastRender()!.html).toContain(t.remoteOther);
  });

  it('确认后的重读抛出：不派发，按查询失败呈现，面板回到非忙碌', async () => {
    const panel = await openPanel(trunk, 'a.txt');
    await prepareOtherLock(panel);
    vscodeMock.confirmResult = t.confirmButton;
    await withStub(vi.mocked(readRemoteLock), () => async () => {
      throw readTimeout();
    }, async () => {
      panel.sendIntent({ kind: 'stealLock' });
      await waitForFrame(panel, t.queryErrorTitle);
    });
    expect(vi.mocked(writeNodeLock)).not.toHaveBeenCalled();
    await waitUntil(panel, (html) => html.includes('data-busy="0"'), '面板恢复可操作');
    const state = inspectPanel('locks')?.state;
    expect(state?.busy).toBe(false);
    // 条目按查询失败落地（待重试并带原因），不再停在确认前的「其他副本持锁」。
    expect(rowCellsOf('a.txt')?.remote).toBe(t.remoteRetry);
    expect(panel.lastRender()!.html).toContain('超时');
    // 没有登记过操作，远端的锁没有被改动。
    expect(getOperationRegistry().pendingForWcRoot(wcRoot)).toHaveLength(0);
  });

  it('确认框挂起期间选中行保持不变，没有为另一行发起远端查询', async () => {
    const panel = await openPanel(trunk, 'a.txt');
    await prepareOtherLock(panel);
    // 挂起确认模态：模态出现后、确认结算前点击另一行。
    let releaseConfirm!: (value: string) => void;
    vscodeMock.confirmDeferred = new Promise<string>((resolve) => { releaseConfirm = resolve; });
    panel.sendIntent({ kind: 'stealLock' });
    await vi.waitFor(() => {
      expect(vscodeMock.warning.length).toBeGreaterThan(0);
    });
    const readsBefore = vi.mocked(readRemoteLock).mock.calls.length;
    panel.sendIntent({ kind: 'selectLockFile', id: 'b.txt' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    // 在途动作的目标（选中行与详情）不被切走，也没有新的远端查询。
    expect(vi.mocked(readRemoteLock).mock.calls.length).toBe(readsBefore);
    expect(rowCellsOf('a.txt')?.remote).toBe(t.remoteOther);
    expect(rowCellsOf('b.txt')?.remote).toBe(t.remotePendingQuery);
    expect(inspectPanel('locks')?.state?.detail?.id).toBe('a.txt');
    // 取消确认后面板恢复可操作，选中行才可以切换。
    releaseConfirm('');
    await waitUntil(panel, (html) => html.includes('data-busy="0"'), '取消确认后面板恢复可操作');
    panel.sendIntent({ kind: 'selectLockFile', id: 'b.txt' });
    await waitUntil(
      panel,
      () => rowCellsOf('b.txt')?.remote === t.remoteUnlocked,
      '取消确认后可以切换选中行',
    );
  });
});

describe('失败归类与结算', () => {
  it('基线落后时提示先更新，回读确认未变化后不留下未决记录', async () => {
    // 另一份副本提交新修订，本副本不更新。
    writeFileSync(join(wcBTrunk, 'b.txt'), 'changed\n');
    lab.svn(['commit', '-q', '-m', 'r2', 'b.txt'], wcBTrunk);
    const panel = await openPanel(trunk, 'b.txt');
    panel.sendIntent({ kind: 'selectLockFile', id: 'b.txt' });
    await waitForFrame(panel, t.remoteUnlocked);
    panel.sendIntent({ kind: 'lockFile' });
    await waitForFrame(panel, t.failStaleBase);
    const html = panel.lastRender()!.html;
    expect(html).toContain(t.writeErrorTitle);
    // 回读确认远端与本地都与派发前相同：记录按未生效结算。
    expect(getOperationRegistry().pendingForWcRoot(wcRoot)).toHaveLength(0);
    expect(getOperationRegistry().writeRestriction(wcRoot)).toBeUndefined();
    // 远端仍无锁。
    expect(lab.svn(['info', '--xml', '--', 'b.txt'], trunk)).not.toContain('<lock>');
  });
});

describe('状态异常的条目', () => {
  it('本地缺失的版本化文件可查询远端锁，有解锁与强制解锁入口，没有锁定文件与夺锁；普通解锁按缺失节点归类呈现', async () => {
    // 先加锁再手工删除磁盘文件（info 仍是 normal，区别于 svn delete）。
    lab.svn(['lock', '-m', 'will-miss', '--', "quo'te.txt"], trunk);
    rmSync(join(trunk, "quo'te.txt"));
    // 名称含单引号会被 HTML 转义：等待锚点用同为夹具的 a.txt（列表就绪帧）。
    const panel = await openPanel(trunk, 'a.txt');
    panel.sendIntent({ kind: 'selectLockFile', id: "quo'te.txt" });
    await waitForFrame(panel, t.remoteOwn);
    const html = panel.lastRender()!.html;
    // 解锁与强制解锁可用；锁定文件与夺锁不可用。
    expect(html).toMatch(/data-intent="unlockFile"/);
    expect(html).toMatch(/data-intent="forceUnlock"/);
    expect(html).not.toMatch(/data-intent="lockFile"/);
    expect(html).not.toMatch(/data-intent="stealLock"/);
    // 普通解锁在本地缺失节点上由 SVN 拒绝（E155009，遗留工作队列）：面板按
    // 缺失节点归类呈现失败，不伪装成成功。
    panel.sendIntent({ kind: 'unlockFile' });
    await waitForFrame(panel, t.failMissingNode);
    expect(panel.lastRender()!.html).toContain(t.writeErrorTitle);
  });

  it('未提交新增文件显示尚未提交且没有任何锁操作', async () => {
    writeFileSync(join(trunk, 'added.txt'), 'new\n');
    lab.svn(['add', '-q', 'added.txt'], trunk);
    const panel = await openPanel(trunk, 'added.txt');
    const html = panel.lastRender()!.html;
    expect(html).toContain(t.remoteNotApplicable);
    panel.sendIntent({ kind: 'selectLockFile', id: 'added.txt' });
    await waitForFrame(panel, t.remoteNotApplicable);
    const detail = panel.lastRender()!.html;
    expect(detail).not.toMatch(/data-intent="lockFile"/);
    expect(detail).not.toMatch(/data-intent="unlockFile"/);
    expect(detail).not.toMatch(/data-intent="stealLock"/);
    expect(detail).not.toMatch(/data-intent="forceUnlock"/);
    expect(detail).not.toMatch(/data-intent="queryLock"/);
  });

  it('文件入口对 svn add 过的文件同样显示尚未提交，不停在待查询', async () => {
    writeFileSync(join(trunk, 'added-file.txt'), 'new\n');
    lab.svn(['add', '-q', 'added-file.txt'], trunk);
    // 文件入口的标题带目标相对路径，首帧（读取中）就含文件名：以非忙碌帧为锚点。
    const panel = await openPanel(join(trunk, 'added-file.txt'), 'data-busy="0"');
    const html = panel.lastRender()!.html;
    expect(html).toContain(t.remoteNotApplicable);
    expect(html).not.toContain(t.remotePendingQuery);
    expect(html).not.toContain(t.remoteQuerying);
    expect(html).not.toMatch(/data-intent="(lockFile|unlockFile|stealLock|forceUnlock|queryLock)"/);
    // 未提交新增不查询远端。
    expect(vi.mocked(readRemoteLock)).not.toHaveBeenCalled();
  });
});

describe('忙碌与重复意图', () => {
  it('同目标重入面板重读并给出提示', async () => {
    const panel = await openPanel(trunk, 'a.txt');
    panel.sendIntent({ kind: 'refresh' });
    await waitForFrame(panel, t.reloadedNotice);
    expect(panel.disposed).toBe(false);
  });

  it('受限横幅的「重新读取」按钮触发重读：占用记录结束后横幅消失', async () => {
    // 同副本存在在途记录：面板只读，横幅提供重新读取。
    const registry = getOperationRegistry();
    const begin = await registry.begin({
      wcRoot, targetRelPath: 'trunk', nodeKind: 'dir', kind: 'property',
      propertyIntent: { targetRelPath: 'trunk', name: 'p-x', action: 'set', valueBytes: 1, valueDigest: 'aa' },
    });
    if (!begin.ok) {
      throw new Error('预置受限记录失败');
    }
    await registry.markPhase(begin.operationId, 'unknown');
    // 等数据帧再断言：读取中的首帧同样带受限横幅，但忙碌行不放行重读。
    const panel = await openPanel(trunk, 'a.txt');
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
    const panel = await openPanel(trunk, 'a.txt');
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
      await waitForFrame(panel, 'a.txt');
      expect(panel.lastRender()!.html).not.toContain(t.loadErrorTitle);
    } finally {
      delete vscodeMock.config.svnPath;
    }
  });
});

describe('动作受理与派发前准备', () => {
  it('动作受理后即计入忙碌：派发准备期间再次发起不重复派发，也不把面板误标为受限', async () => {
    const panel = await openPanel(trunk, 'a.txt');
    panel.sendIntent({ kind: 'selectLockFile', id: 'a.txt' });
    await waitForFrame(panel, t.remoteUnlocked);
    const original = realReadRemoteLock();
    // 派发前快照的远端读取挂起，制造受理到登记之间的异步窗口。
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let delayed = false;
    await withReadRemoteLock(async (...args) => {
      if (!delayed) {
        delayed = true;
        await gate;
      }
      return original(...args);
    }, async () => {
      panel.sendIntent({ kind: 'lockFile' });
      await waitForFrame(panel, t.summarySaving);
      const pending = panel.lastRender()!.html;
      // 受理后即忙碌：动作按钮禁用，登记表里还没有记录。
      expect(pending).toContain('data-busy="1"');
      expect(pending).toMatch(/data-intent="lockFile"[^>]*disabled/);
      expect(vi.mocked(writeNodeLock)).not.toHaveBeenCalled();
      // 异步窗口里再次发起：被忙碌守卫拒绝，不会进入第二个流程。
      panel.sendIntent({ kind: 'lockFile' });
      await waitForToast(panel, strings.panel.toastBusyRejected);
      release();
    });
    await waitUntil(
      panel,
      (html) => html.includes(t.lockedNotice) && html.includes('data-busy="0"'),
      '加锁完成后面板恢复可操作',
    );
    const html = panel.lastRender()!.html;
    expect(vi.mocked(writeNodeLock)).toHaveBeenCalledTimes(1);
    // 登记没有被并发流程争抢：面板不会被误标为只读。
    expect(html).not.toContain(t.restrictionTitle);
    expect(html).toMatch(/<button[^>]*data-intent="unlockFile"[^>]*>/);
    expect(html.match(/<button[^>]*data-intent="unlockFile"[^>]*>/)?.[0]).not.toContain('disabled');
    expect(getOperationRegistry().pendingForWcRoot(wcRoot)).toHaveLength(0);
  });

  it('派发前读不到远端锁时不派发：按查询失败呈现，面板回到可操作且不留记录', async () => {
    const panel = await openPanel(trunk, 'a.txt');
    panel.sendIntent({ kind: 'selectLockFile', id: 'a.txt' });
    await waitForFrame(panel, t.remoteUnlocked);
    await withReadRemoteLock(
      async () => ({ status: 'error', message: 'svn: E170013: Unable to connect to a repository at URL' }),
      async () => {
        panel.sendIntent({ kind: 'lockFile' });
        await waitForFrame(panel, t.queryErrorTitle);
      },
    );
    expect(vi.mocked(writeNodeLock)).not.toHaveBeenCalled();
    expect(getOperationRegistry().pendingForWcRoot(wcRoot)).toHaveLength(0);
    await waitUntil(panel, (html) => html.includes('data-busy="0"'), '面板恢复可操作');
    const html = panel.lastRender()!.html;
    expect(html).toContain('svn: E170013');
    const button = html.match(/<button[^>]*data-intent="lockFile"[^>]*>/)?.[0] ?? '';
    expect(button).not.toContain('disabled');
  });

  it('锁命令被服务端明确拒绝时按未生效结算：即使回读失败也不留下未决记录', async () => {
    const panel = await openPanel(trunk, 'a.txt');
    panel.sendIntent({ kind: 'selectLockFile', id: 'a.txt' });
    await waitForFrame(panel, t.remoteUnlocked);
    vi.mocked(writeNodeLock).mockResolvedValueOnce({
      stdout: '',
      stderr: "svn: warning: W160035: Path '/trunk/a.txt' is already locked by user 'someone' in filesystem",
      exitCode: 1,
    });
    const original = realReadRemoteLock();
    let calls = 0;
    await withReadRemoteLock(async (...args) => {
      calls += 1;
      // 派发之后的远端读取（失败后的回读与刷新）都失败。
      return calls >= 2
        ? { status: 'error', message: 'svn: E170001: Authorization failed' }
        : original(...args);
    }, async () => {
      panel.sendIntent({ kind: 'lockFile' });
      await waitForFrame(panel, t.writeErrorTitle);
    });
    const html = panel.lastRender()!.html;
    // 失败按「已被他人持有」归类呈现，不是结果未知。
    expect(html).toContain('someone');
    expect(getOperationRegistry().pendingForWcRoot(wcRoot)).toHaveLength(0);
    expect(getOperationRegistry().writeRestriction(wcRoot)).toBeUndefined();
  });

  it('锁动作后的重读并发进行：一个条目的远端读取未返回时其他条目已经在读', async () => {
    const panel = await openPanel(trunk, 'a.txt');
    panel.sendIntent({ kind: 'selectLockFile', id: 'a.txt' });
    await waitForFrame(panel, t.remoteUnlocked);
    const original = realReadRemoteLock();
    // 动作目标 a.txt 在成功后的那次远端读取挂起；其他条目的远端读取记下发起时刻。
    let ownReads = 0;
    const otherReads: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await withReadRemoteLock(async (...args) => {
      if (args[1].endsWith('/a.txt')) {
        ownReads += 1;
        if (ownReads === 2) {
          await gate;
        }
      } else {
        otherReads.push(args[1]);
      }
      return original(...args);
    }, async () => {
      panel.sendIntent({ kind: 'lockFile' });
      const deadline = Date.now() + 10000;
      while (otherReads.length < 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      release();
    });
    // a.txt 的重读一直挂着的时候，b.txt 与 quo'te.txt 的远端读取都已发起。
    expect(otherReads).toHaveLength(2);
    await waitUntil(
      panel,
      (html) => html.includes(t.lockedNotice) && html.includes('data-busy="0"'),
      '加锁完成后面板恢复可操作',
    );
    // 重读完成后列表里每个条目的远端状态都是查询后的结论。
    const html = panel.lastRender()!.html;
    expect(html).toContain(t.remoteOwn);
    expect(html).not.toContain(t.remotePendingQuery);
    expect(html).not.toContain(t.remoteQuerying);
  });

  it('锁动作受理后的准备期间切换到另一目标被拒绝：在途动作的目标不会被换成新会话', async () => {
    const panel = await openPanel(trunk, 'a.txt');
    panel.sendIntent({ kind: 'selectLockFile', id: 'a.txt' });
    await waitForFrame(panel, t.remoteUnlocked);
    const original = realReadRemoteLock();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let delayed = false;
    await withReadRemoteLock(async (...args) => {
      if (!delayed) {
        delayed = true;
        await gate;
      }
      return original(...args);
    }, async () => {
      panel.sendIntent({ kind: 'lockFile' });
      await waitForFrame(panel, t.summarySaving);
      vscodeMock.warning.length = 0;
      // 动作在途（登记之前）：打开文件锁面板到另一目录被拒绝，并给出占用提示。
      await commandShowLocks(makeUri(wcRoot));
      expect(vscodeMock.warning).toEqual([
        format(strings.panel.panelBusySwitchRejected, { target: wcRoot }),
      ]);
      release();
    });
    await waitUntil(
      panel,
      (html) => html.includes(t.lockedNotice) && html.includes('data-busy="0"'),
      '加锁完成后面板恢复可操作',
    );
    // 仍是原来那个会话：面板没有增加，目标没有换成仓库根。
    expect(vscodeMock.panels).toHaveLength(1);
    expect(panel.lastRender()!.html).toContain('a.txt');
    expect(getOperationRegistry().pendingForWcRoot(wcRoot)).toHaveLength(0);
  });

  it('文件入口按真实计划状态决定动作：计划删除或计划替换的文件没有加锁与夺锁入口', async () => {
    // 计划删除并保留本地文件（否则文件入口因目标不在磁盘上而打不开）。
    lab.svn(['rm', '-q', '--keep-local', 'b.txt'], trunk);
    const removed = await openPanel(join(trunk, 'b.txt'), t.remoteUnlocked);
    expect(removed.lastRender()!.html).not.toMatch(/data-intent="lockFile"/);
    expect(removed.lastRender()!.html).not.toMatch(/data-intent="stealLock"/);
    // 再以同名文件重新加入：计划替换。
    lab.svn(['add', '-q', '--force', 'b.txt'], trunk);
    const replaced = await openPanel(join(trunk, 'b.txt'), t.remoteUnlocked);
    expect(replaced.lastRender()!.html).not.toMatch(/data-intent="lockFile"/);
    expect(replaced.lastRender()!.html).not.toMatch(/data-intent="stealLock"/);
  });

  it('派发前快照的读取抛出：不派发，按查询失败呈现，面板回到可操作', async () => {
    const panel = await openPanel(trunk, 'a.txt');
    panel.sendIntent({ kind: 'selectLockFile', id: 'a.txt' });
    await waitForFrame(panel, t.remoteUnlocked);
    await withStub(vi.mocked(readRemoteLock), () => async () => {
      throw readTimeout();
    }, async () => {
      panel.sendIntent({ kind: 'lockFile' });
      await waitForFrame(panel, t.queryErrorTitle);
    });
    expect(vi.mocked(writeNodeLock)).not.toHaveBeenCalled();
    expect(getOperationRegistry().pendingForWcRoot(wcRoot)).toHaveLength(0);
    await waitUntil(panel, (html) => html.includes('data-busy="0"'), '面板恢复可操作');
    const html = panel.lastRender()!.html;
    expect(html).toContain('超时');
    expect(html).not.toContain(t.summarySaving);
  });

  it('受理后修改备注不影响本次派发：命令收到的是受理时的备注', async () => {
    const panel = await openPanel(trunk, 'a.txt');
    panel.sendIntent({ kind: 'selectLockFile', id: 'a.txt' });
    await waitForFrame(panel, t.remoteUnlocked);
    panel.sendIntent({ kind: 'syncInput', fieldId: 'lock-comment', value: '受理时的备注', inputRevision: 1 });
    const original = realReadRemoteLock();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let delayed = false;
    await withReadRemoteLock(async (...args) => {
      if (!delayed) {
        delayed = true;
        await gate;
      }
      return original(...args);
    }, async () => {
      panel.sendIntent({ kind: 'lockFile' });
      await waitForFrame(panel, t.summarySaving);
      // 受理后、派发前快照挂起期间，迟到的输入把备注草稿改掉。
      panel.sendIntent({ kind: 'syncInput', fieldId: 'lock-comment', value: '迟到输入', inputRevision: 2 });
      await new Promise((resolve) => setTimeout(resolve, 100));
      release();
    });
    await waitUntil(
      panel,
      (html) => html.includes(t.lockedNotice) && html.includes('data-busy="0"'),
      '加锁完成后面板恢复可操作',
    );
    // 草稿确实在受理后被改掉，命令用的仍是受理时的备注。
    expect(commentDraftOf()).toBe('迟到输入');
    expect(vi.mocked(writeNodeLock).mock.calls[0]?.[3]).toEqual({ force: false, comment: '受理时的备注' });
    const raw = lab.svn(['info', '--xml', '--', 'a.txt'], trunk);
    expect(raw).toContain('受理时的备注');
    expect(raw).not.toContain('迟到输入');
  });
});

describe('凭据补录注入', () => {
  it('file:// 目标不注入认证作用域；写入经登记与租约派发', async () => {
    const panel = await openPanel(trunk, 'b.txt');
    panel.sendIntent({ kind: 'selectLockFile', id: 'b.txt' });
    await waitForFrame(panel, t.remoteUnlocked);
    panel.sendIntent({ kind: 'lockFile' });
    await waitForFrame(panel, t.remoteOwn);
    // 写入调用带租约选项（leaseOperationId），凭据提供者为空（file 协议）。
    const call = vi.mocked(writeNodeLock).mock.calls.at(-1);
    expect(call).toBeDefined();
    const options = call?.[4] as Record<string, unknown>;
    expect(options.leaseOperationId).toBeTypeOf('string');
    expect(options.getCredentials).toBeUndefined();
    expect(getOperationRegistry().pendingForWcRoot(wcRoot)).toHaveLength(0);
  });
});

describe('读取抛出（进程级失败）', () => {
  it('打开面板时目录读取抛出：显示加载失败且面板不忙碌，重新读取后恢复', async () => {
    let failed = false;
    await withStub(vi.mocked(readDirectoryFiles), (real) => async (...args) => {
      if (!failed) {
        failed = true;
        throw readTimeout();
      }
      return real(...args);
    }, async () => {
      // 抛出前会话停在「正在读取文件列表」：等到失败横幅即验证没有卡在忙碌态。
      const panel = await openPanel(trunk, t.loadErrorTitle);
      const state = inspectPanel('locks')?.state;
      expect(state?.busy).toBe(false);
      expect(state?.banners.some((banner) => banner.id === 'error' && banner.detail?.includes('超时'))).toBe(true);
      expect(panel.lastRender()!.html).not.toContain(t.summaryLoading);
      // 重新读取（故障已排除）恢复到可操作的列表。
      panel.sendIntent({ kind: 'bannerAction', bannerId: 'error', actionId: 'refresh' });
      await waitForFrame(panel, t.reloadedNotice);
      const recovered = inspectPanel('locks')?.state;
      expect(recovered?.busy).toBe(false);
      expect(recovered?.banners.some((banner) => banner.id === 'error')).toBe(false);
      expect(panel.lastRender()!.html).toContain('b.txt');
    });
    expect(failed).toBe(true);
  });

  it('svn 路径无效（进程没能启动）同样按加载失败呈现，修正后重新读取恢复', async () => {
    vscodeMock.config.svnPath = join(lab.root, 'no-such-svn');
    try {
      const panel = await openPanel(trunk, t.loadErrorTitle);
      expect(inspectPanel('locks')?.state?.busy).toBe(false);
      expect(panel.lastRender()!.html).toContain('无法启动 svn');
      delete vscodeMock.config.svnPath;
      panel.sendIntent({ kind: 'bannerAction', bannerId: 'error', actionId: 'refresh' });
      await waitForFrame(panel, t.reloadedNotice);
      expect(inspectPanel('locks')?.state?.busy).toBe(false);
    } finally {
      delete vscodeMock.config.svnPath;
    }
  });

  it('加锁成功后的重读抛出：面板回到非忙碌，已加锁提示照常，重读失败的条目待重试', async () => {
    // b.txt 先由本副本持锁：它的本地令牌在重读前有值，用来核对「保留旧值」。
    lab.svn(['lock', '-m', 'existing', '--', 'b.txt'], trunk);
    const panel = await openPanel(trunk, 'a.txt');
    panel.sendIntent({ kind: 'selectLockFile', id: 'a.txt' });
    await waitForFrame(panel, t.remoteUnlocked);
    // 写命令派发之后的读取即成功后的重读：a.txt 的远端读取抛出，b.txt 的本地读取抛出。
    const afterDispatch = (): boolean => vi.mocked(writeNodeLock).mock.calls.length > 0;
    await withStub(vi.mocked(readLocalLock), (real) => async (...args) => {
      if (afterDispatch() && args[1] === 'trunk/b.txt') {
        throw readTimeout();
      }
      return real(...args);
    }, () => withStub(vi.mocked(readRemoteLock), (real) => async (...args) => {
      if (afterDispatch() && args[1].endsWith('/a.txt')) {
        throw readTimeout();
      }
      return real(...args);
    }, async () => {
      panel.sendIntent({ kind: 'lockFile' });
      await waitUntil(
        panel,
        (html) => html.includes(t.lockedNotice) && html.includes('data-busy="0"'),
        '加锁完成后面板恢复可操作',
      );
    }));
    const state = inspectPanel('locks')?.state;
    expect(state?.busy).toBe(false);
    expect(state?.footer?.summary).not.toBe(t.summarySaving);
    // 远端读取抛出的条目待重试；本地读取抛出的条目同样按查询失败落地，本地令牌保留旧值。
    expect(rowCellsOf('a.txt')?.remote).toBe(t.remoteRetry);
    expect(rowCellsOf('b.txt')?.remote).toBe(t.remoteRetry);
    expect(rowCellsOf('b.txt')?.localToken).toBe(t.localTokenYes);
    expect(panel.lastRender()!.html).toContain(t.lockedNotice);
    expect(panel.lastRender()!.html).toContain('超时');
    // 没有抛出的条目照常读到结论，锁确实已写入，操作按完成结算。
    expect(rowCellsOf("quo'te.txt")?.remote).toBe(t.remoteUnlocked);
    expect(lab.svn(['info', '--xml', '--', 'a.txt'], trunk)).toContain('<lock>');
    expect(getOperationRegistry().pendingForWcRoot(wcRoot)).toHaveLength(0);
  });

  it('选中查询时远端读取抛出：条目显示待重试，不停在查询中', async () => {
    const panel = await openPanel(trunk, 'a.txt');
    await withStub(vi.mocked(readRemoteLock), () => async () => {
      throw readTimeout();
    }, async () => {
      panel.sendIntent({ kind: 'selectLockFile', id: 'b.txt' });
      await waitForFrame(panel, t.remoteRetry);
    });
    const html = panel.lastRender()!.html;
    expect(html).not.toContain(t.remoteQuerying);
    expect(rowCellsOf('b.txt')?.remote).toBe(t.remoteRetry);
    expect(inspectPanel('locks')?.state?.busy).toBe(false);
    // 待重试的条目只提供重新查询。
    expect(html).toMatch(/data-intent="queryLock"/);
    expect(html).not.toMatch(/data-intent="lockFile"/);
  });

  it('文件入口打开时的远端读取抛出：条目待重试，面板非忙碌', async () => {
    await withStub(vi.mocked(readRemoteLock), () => async () => {
      throw readTimeout();
    }, async () => {
      await openPanel(join(trunk, 'a.txt'), t.remoteRetry);
    });
    expect(rowCellsOf('trunk/a.txt')?.remote).toBe(t.remoteRetry);
    expect(inspectPanel('locks')?.state?.busy).toBe(false);
    expect(inspectPanel('locks')?.state?.banners.some((banner) => banner.id === 'error')).toBe(false);
  });

  it('面板关闭后不再读取剩余条目', async () => {
    // 重读的并发度是 4：直属文件超过 4 个时，后面的条目要等前面的读完才会被取走。
    for (const name of ['c.txt', 'd.txt', 'e.txt']) {
      writeFileSync(join(trunk, name), `${name}\n`);
      lab.svn(['add', '-q', name], trunk);
    }
    lab.svn(['commit', '-q', '-m', 'more-files', 'c.txt', 'd.txt', 'e.txt'], trunk);
    const panel = await openPanel(trunk, 'a.txt');
    panel.sendIntent({ kind: 'selectLockFile', id: 'a.txt' });
    await waitForFrame(panel, t.remoteUnlocked);
    // 写命令之后的远端读取（成功后的重读）全部挂起：四个 worker 各持一条，队列里还剩两条。
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reloaded: string[] = [];
    await withStub(vi.mocked(readRemoteLock), (real) => async (...args) => {
      if (vi.mocked(writeNodeLock).mock.calls.length > 0) {
        reloaded.push(args[1]);
        await gate;
      }
      return real(...args);
    }, async () => {
      panel.sendIntent({ kind: 'lockFile' });
      await vi.waitFor(() => {
        expect(reloaded).toHaveLength(4);
      });
      panel.dispose();
      release();
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    // 在途的四条读完后就停：剩下的两条没有被读取。
    expect(reloaded).toHaveLength(4);
  });
});

describe('认证失败的结算', () => {
  /** 锁命令以认证失败结束后的远端读取都记下 URL，并模拟再次认证失败、补录被取消。 */
  async function lockWithAuthFailure(work: () => Promise<void>): Promise<string[]> {
    const panel = await openPanel(trunk, 'a.txt');
    panel.sendIntent({ kind: 'selectLockFile', id: 'a.txt' });
    await waitForFrame(panel, t.remoteUnlocked);
    vi.mocked(writeNodeLock).mockResolvedValueOnce({
      stdout: '',
      stderr: 'svn: E170001: Authentication failed for SVN Anywhere Test Realm',
      exitCode: 1,
    });
    const original = realReadRemoteLock();
    const readsAfterDispatch: string[] = [];
    await withReadRemoteLock(async (...args) => {
      if (vi.mocked(writeNodeLock).mock.calls.length > 0) {
        readsAfterDispatch.push(args[1]);
        return { status: 'error', message: 'svn: E170001: Authentication failed' };
      }
      return original(...args);
    }, work);
    return readsAfterDispatch;
  }

  it('认证失败且补录被取消：不回读也不重读，操作记录无残留', async () => {
    const reads = await lockWithAuthFailure(async () => {
      const panel = vscodeMock.panels.at(-1)!;
      panel.sendIntent({ kind: 'lockFile' });
      await waitForFrame(panel, t.writeErrorTitle);
      await waitUntil(panel, (html) => html.includes('data-busy="0"'), '面板恢复可操作');
      const html = panel.lastRender()!.html;
      // 失败原样呈现；面板没有被结果未知的记录锁成只读，条目仍是派发前的结论。
      expect(html).toContain('E170001');
      expect(html).not.toContain(t.restrictionTitle);
      expect(rowCellsOf('a.txt')?.remote).toBe(t.remoteUnlocked);
    });
    // 写命令之后的远端读取一次都没有：每一次都会再弹一次补录框。
    expect(reads).toEqual([]);
    expect(await getOperationRegistry().loadAllRecords()).toEqual([]);
    expect(getOperationRegistry().writeRestriction(wcRoot)).toBeUndefined();
    expect(lab.svn(['info', '--xml', '--', 'a.txt'], trunk)).not.toContain('<lock>');
  });

  it('其余失败照旧重读条目现状', async () => {
    const panel = await openPanel(trunk, 'a.txt');
    panel.sendIntent({ kind: 'selectLockFile', id: 'a.txt' });
    await waitForFrame(panel, t.remoteUnlocked);
    vi.mocked(writeNodeLock).mockResolvedValueOnce({
      stdout: '',
      stderr: "svn: E155009: Working copy file 'trunk/a.txt' is missing",
      exitCode: 1,
    });
    const original = realReadRemoteLock();
    const readsAfterDispatch: string[] = [];
    await withReadRemoteLock(async (...args) => {
      if (vi.mocked(writeNodeLock).mock.calls.length > 0) {
        readsAfterDispatch.push(args[1]);
      }
      return original(...args);
    }, async () => {
      panel.sendIntent({ kind: 'lockFile' });
      await waitForFrame(panel, t.failMissingNode);
      await waitUntil(panel, (html) => html.includes('data-busy="0"'), '面板恢复可操作');
    });
    // 失败后的重读覆盖全部条目。
    expect(readsAfterDispatch.filter((url) => url.endsWith('/a.txt')).length).toBeGreaterThanOrEqual(1);
    expect(readsAfterDispatch.some((url) => url.endsWith('/b.txt'))).toBe(true);
    expect(readsAfterDispatch.some((url) => url.endsWith("/quo'te.txt"))).toBe(true);
    expect(await getOperationRegistry().loadAllRecords()).toEqual([]);
  });
});
