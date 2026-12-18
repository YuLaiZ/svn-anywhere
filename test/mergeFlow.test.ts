/**
 * 合并预览面板的宿主链路测试：vscode 替身 + 内存操作登记 + 编译锁助手 +
 * 本地实验仓库（svnadmin create + file:// 直接检出目标 URL，不碰任何远端
 * 服务器与全局配置），从面板意图驱动控制器：预览展示与副本不变、预览失效、
 * 复核一致执行、复核不一致重新确认、复核取消、冲突交接、反向范围、跨仓库
 * 与非法输入拒绝、含 @ 的目标目录与在途操作拒绝转只读，以及确认流程与
 * 读取窗口里面板关闭/目标切换的收口、复核的目标身份核对、未纳管目标与
 * 合并记录回读失败。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
import { SvnError } from '../src/core/errors';
import { runStatus } from '../src/core/status';
import { WorkspaceLocks } from '../src/core/workspaceLock';
import type { ConflictOpenTarget } from '../src/host/commands/conflicts';
import { resetPanelRegistry } from '../src/host/panel/host';
import { disposeOutputChannel, getOutputChannel, resetOutputState } from '../src/host/output';
import { format, strings } from '../src/host/i18n';
import { createSvnLab, writeFile, type SvnLab } from './helpers';

// run 换成可观察的包装（默认照原样透传真实实现）：复核取消用例需要把
// 带取消信号的复核预览挂起，其余用例全部执行真实 svn。
const actualRunRef = vi.hoisted(() => ({
  current: null as null | ((svnPath: string, args: string[], options?: Record<string, unknown>) => Promise<unknown>),
}));
vi.mock('../src/core/svnCli', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/svnCli')>();
  actualRunRef.current = actual.run as never;
  const runMock = vi.fn(((svnPath: string, args: string[], options?: Record<string, unknown>) =>
    actualRunRef.current!(svnPath, args, options)) as typeof actual.run);
  return {
    ...actual,
    run: runMock,
    // 合并的预览、复核与执行经带凭据补录的入口：把它接到同一个可替换的
    // run 上，对 run 的覆盖（复核取消用例）对合并命令同样生效。
    runWithAuthRetry: vi.fn(((svnPath: string, args: string[], options?: Record<string, unknown>) =>
      actual.runWithAuthRetryWithRunner(svnPath, args, (options ?? {}) as never, runMock)) as typeof actual.runWithAuthRetry),
    // 身份读取、状态与合并记录回读经 runOrThrow：同样接到该 run 上，面板
    // 关闭与回读失败的用例据此挂起只读命令或注入失败。
    runOrThrow: vi.fn(((svnPath: string, args: string[], options?: Record<string, unknown>) =>
      actual.runOrThrowWithRunner(svnPath, args, (options ?? {}) as never, runMock)) as typeof actual.runOrThrow),
  };
});

// readNodeIdentity 换成可观察的包装（默认照原样透传真实实现）：复核取消
// 用例需要挂起复核阶段的身份读取并查看它拿到的运行选项，其余调用全部读
// 真实副本。
const actualIdentityRef = vi.hoisted(() => ({
  current: null as null | ((...args: Parameters<typeof import('../src/core/nodeIdentity').readNodeIdentity>) => Promise<unknown>),
}));
vi.mock('../src/core/nodeIdentity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/nodeIdentity')>();
  actualIdentityRef.current = actual.readNodeIdentity as never;
  return {
    ...actual,
    readNodeIdentity: vi.fn((...args: Parameters<typeof actual.readNodeIdentity>) =>
      actual.readNodeIdentity(...args)),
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
  /** 模态确认的挂起 Promise：设置后确认框一直等到它有结果（确认窗口用例）。 */
  confirmDeferred: undefined as Promise<string | undefined> | undefined,
  /** 模态确认框的调用次数（只统计带确认按钮的消息）。 */
  confirmCalls: 0,
  config: {} as Record<string, unknown>,
  outputChannels: [] as Array<{ lines: string[]; appendLine(l: string): void; show(preserveFocus: boolean): void; dispose(): void }>,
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
        // 可观察：面板关闭后旧流程不应再把输出频道带到前台。
        show: vi.fn(),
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
      if (items.length > 0) {
        vscodeMock.confirmCalls += 1;
      }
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

import { commandMergePreview, setMergePanelContext } from '../src/host/panel/panels/merge';
import { run } from '../src/core/svnCli';
import { readNodeIdentity, type NodeIdentity } from '../src/core/nodeIdentity';
import { setConflictPanelOpener } from '../src/host/commands/conflicts';

const t = strings.mergePanel;
const makeUri = (fsPath: string): vscode.Uri => ({ fsPath, scheme: 'file' }) as unknown as vscode.Uri;

let lab: SvnLab;
let wc: string;
let devUrl: string;
let conflictTargets: ConflictOpenTarget[] = [];
/** 真实工作副本锁（产品同款 helper）：begin 时取得租约，写入才能按
 * leaseOperationId 显式派发（内存 registry 不带锁组件时没有租约可绑）。 */
let locksDir: string;
let locks: WorkspaceLocks;

beforeAll(() => {
  locksDir = join(mkdtempSync(join(tmpdir(), 'svn-anywhere-merge-flow-locks-')));
  const helper = join(locksDir, 'workspace-lock');
  execFileSync(process.env.CC || 'cc', ['src/native/workspace-lock.c', '-o', helper]);
  locks = new WorkspaceLocks(join(locksDir, 'locks'), helper);
});

afterAll(() => {
  rmSync(locksDir, { recursive: true, force: true });
});

/** 直接检出给定 URL 到新建目录（目录内用 `.` 检出；目录名可含 @）。 */
function checkoutUrl(url: string, name: string): string {
  const path = join(lab.root, name);
  mkdirSync(path, { recursive: true });
  lab.svn(['checkout', '-q', url, '.'], path);
  return path;
}

/** 段行展示文本（详情区说明行的锚点）。 */
function sectionLine(range: string, direction: string = t.directionForward): string {
  return format(t.sectionLine, { direction, range, target: '.' });
}

/** 执行完成提示的前缀（变更数按实际输出解析，不作为等待锚点）。 */
const MERGED_PREFIX = t.mergedNotice.split('{')[0] ?? '合并完成';

let inputRevision = 0;

beforeEach(() => {
  vi.clearAllMocks();
  // 每用例把 run 复位为纯透传（取消用例在用例内再覆盖，不跨用例泄漏）。
  vi.mocked(run).mockImplementation(((svnPath: string, args: string[], options?: Record<string, unknown>) =>
    actualRunRef.current!(svnPath, args, options)) as typeof run);
  // 身份读取同样复位为纯透传（复核取消用例在用例内再覆盖，不跨用例泄漏）。
  vi.mocked(readNodeIdentity).mockImplementation(((...args: Parameters<typeof readNodeIdentity>) =>
    actualIdentityRef.current!(...args)) as typeof readNodeIdentity);
  resetRunningOperationsForTest();
  vscodeMock.panels.length = 0;
  vscodeMock.information.length = 0;
  vscodeMock.warning.length = 0;
  vscodeMock.confirmResult = undefined;
  vscodeMock.confirmDeferred = undefined;
  vscodeMock.confirmCalls = 0;
  vscodeMock.outputChannels.length = 0;
  vscodeMock.config = {};
  setOperationRegistryForTest(new OperationRegistry(undefined, locks));
  conflictTargets = [];
  setConflictPanelOpener(async (target) => { conflictTargets.push(target); });
  inputRevision = 0;

  lab = createSvnLab('svn-anywhere-merge-flow-');
  // 布局：r1 导入 trunk+branches；r2 建分支 dev；r3 dev 改 a.txt 并新增
  // new.txt；r4 trunk 改 conflict.txt；r5 dev 改 conflict.txt 同一行（制造
  // 潜在文本冲突）。目标副本直接检出 trunk URL（祖先检查会拒绝从仓库根
  // 切换的路径，直接检出目标 URL 才能合并）。
  const seed = join(lab.root, 'seed');
  writeFile(seed, 'trunk/a.txt', 't1\n');
  writeFile(seed, 'trunk/conflict.txt', 'c1\n');
  writeFile(seed, 'trunk/sub/s.txt', 's1\n');
  writeFile(seed, 'branches/.keep', '');
  lab.svn(['import', '-q', '-m', 'r1 layout', seed, `${lab.repoUrl}/`]);
  lab.svn(['copy', '-q', '-m', 'r2 branch', `${lab.repoUrl}/trunk`, `${lab.repoUrl}/branches/dev`]);
  const dev = checkoutUrl(`${lab.repoUrl}/branches/dev`, 'dev');
  writeFile(dev, 'a.txt', 't1-dev\n');
  writeFile(dev, 'new.txt', 'n\n', true);
  lab.svn(['commit', '-q', '-m', 'r3 dev changes', dev]);
  const trunkWc = checkoutUrl(`${lab.repoUrl}/trunk`, 'trunk-wc');
  writeFile(trunkWc, 'conflict.txt', 'c1-trunk\n');
  lab.svn(['commit', '-q', '-m', 'r4 trunk change', trunkWc]);
  writeFile(dev, 'conflict.txt', 'c1-dev\n');
  lab.svn(['commit', '-q', '-m', 'r5 dev conflict line', dev]);
  devUrl = `${lab.repoUrl}/branches/dev`;
  wc = checkoutUrl(`${lab.repoUrl}/trunk`, 'wc');

  setMergePanelContext({
    extensionUri: { scheme: 'file', path: '/ext', fsPath: '/ext', toString: () => 'file:///ext' } as never,
    subscriptions: [],
  } as never);
});

afterEach(() => {
  setConflictPanelOpener(undefined);
  resetPanelRegistry();
  resetOutputState();
  disposeOutputChannel();
  setOperationRegistryForTest(undefined);
  lab.cleanup();
});

/** 打开面板并等待表单就绪帧。 */
async function openPanel(target = wc): Promise<FakePanel> {
  void commandMergePreview(makeUri(target));
  const start = Date.now();
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const panel = vscodeMock.panels.at(-1);
    const render = panel?.lastRender();
    if (panel && render && render.html.includes(t.sourceFieldLabel)) {
      return panel;
    }
    if (Date.now() - start > 12000) {
      throw new Error(`合并面板数据帧未出现\ninfo=${vscodeMock.information}\nwarning=${vscodeMock.warning}\npanels=${vscodeMock.panels.length}\nlast=${panel?.lastRender()?.html.slice(0, 400)}`);
    }
  }
}

/** 等待面板渲染帧包含期望文本。 */
async function waitForFrame(panel: FakePanel, expectText: string, timeoutMs = 12000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (panel.lastRender()?.html.includes(expectText)) {
      return;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`等待渲染超时：${expectText}\nlast=${panel.lastRender()?.html.slice(0, 600)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** 等待面板渲染帧不再包含指定文本（合并面板重读不产生提示文案，以横幅消失为证）。 */
async function waitGone(panel: FakePanel, goneText: string, timeoutMs = 12000): Promise<void> {
  const start = Date.now();
  for (;;) {
    const render = panel.lastRender();
    if (render && !render.html.includes(goneText)) {
      return;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`等待文本消失超时：${goneText}\nlast=${panel.lastRender()?.html.slice(0, 600)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** 等待任意条件成立（轮询；超时给出最后一帧便于定位）。 */
async function waitFor(panel: FakePanel, check: () => boolean, label: string, timeoutMs = 12000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (check()) {
      return;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`等待超时：${label}\nlast=${panel.lastRender()?.html.slice(0, 600)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** 同步来源/方式/范围草稿并等待宿主确认到最后的输入序号。 */
async function fillForm(
  panel: FakePanel,
  values: { source?: string; mode?: string; range?: string },
): Promise<void> {
  if (values.source !== undefined) {
    inputRevision += 1;
    panel.sendIntent({ kind: 'syncInput', fieldId: 'merge-source', value: values.source, inputRevision });
  }
  if (values.mode !== undefined) {
    inputRevision += 1;
    panel.sendIntent({ kind: 'syncInput', fieldId: 'merge-mode', value: values.mode, inputRevision });
  }
  if (values.range !== undefined) {
    inputRevision += 1;
    panel.sendIntent({ kind: 'syncInput', fieldId: 'merge-range', value: values.range, inputRevision });
  }
  const target = inputRevision;
  const start = Date.now();
  for (;;) {
    if ((panel.lastRender()?.formRevision ?? 0) >= target) {
      return;
    }
    if (Date.now() - start > 12000) {
      throw new Error(`等待输入确认超时（${target}）\nlast=${panel.lastRender()?.html.slice(0, 400)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** 填表并点预览，等待出现期望的段行锚点。 */
async function preview(
  panel: FakePanel,
  values: { source?: string; mode?: string; range?: string },
  expectAnchor: string,
): Promise<void> {
  await fillForm(panel, values);
  panel.sendIntent({ kind: 'mergePreview' });
  await waitForFrame(panel, expectAnchor);
}

/** 目标副本范围的状态条目路径集合（与产品同源读取）。 */
async function statusPaths(target = wc): Promise<Set<string>> {
  const result = await runStatus('svn', '.', { cwd: target });
  return new Set(result.entries.map((entry) => entry.path));
}

function mergeInfoOf(target = wc): string {
  return lab.svn(['propget', 'svn:mergeinfo', '-R', '--', '.'], target).trim();
}

describe('合并面板：预览', () => {
  it('指定范围与单修订的预览展示段头范围、路径动作与冲突数，预览前后目标副本不变', async () => {
    const panel = await openPanel();
    await preview(panel, { source: '^/branches/dev', mode: 'revision', range: '3' }, sectionLine('r3'));
    let html = panel.lastRender()!.html;
    // 变更表格列出路径动作；详情段给出来源 URL 与固定 peg（最新修订 r5）。
    expect(html).toContain('>a.txt</td>');
    expect(html).toContain('>new.txt</td>');
    expect(html).toContain(`>${devUrl}</dd>`);
    expect(html).toContain('>r5</dd>');
    expect(html).toContain(format(t.modeRevision, { revision: '3' }));
    // 预览前后：status 无条目、文件内容不变（--dry-run 不改副本）。
    expect(await statusPaths()).toEqual(new Set());
    expect(readFileSync(join(wc, 'a.txt'), 'utf8')).toBe('t1\n');

    await preview(panel, { mode: 'range', range: '2:5' }, sectionLine('r3–r5'));
    html = panel.lastRender()!.html;
    expect(html).toContain(format(t.modeRange, { range: '2:5' }));
    expect(await statusPaths()).toEqual(new Set());
    expect(readFileSync(join(wc, 'a.txt'), 'utf8')).toBe('t1\n');
  });

  it('来源、方式或范围变化后预览失效，必须重新预览才能确认', async () => {
    const panel = await openPanel();
    await preview(panel, { source: '^/branches/dev', mode: 'revision', range: '3' }, sectionLine('r3'));
    expect(panel.lastRender()!.html).not.toMatch(/data-intent="mergeConfirm"[^>]*disabled/);
    // 改范围：失效横幅出现，确认禁用并说明原因。
    await fillForm(panel, { range: '5' });
    expect(panel.lastRender()!.html).toContain(t.staleTitle);
    expect(panel.lastRender()!.html).toContain(t.blockedStale);
    expect(panel.lastRender()!.html).toMatch(/data-intent="mergeConfirm"[^>]*disabled/);
    // 重新预览后恢复可确认。
    await preview(panel, { range: '5' }, sectionLine('r5'));
    expect(panel.lastRender()!.html).not.toMatch(/data-intent="mergeConfirm"[^>]*disabled/);
    expect(panel.lastRender()!.html).not.toContain(t.staleTitle);
  });

  it('来源含空格与起止值相同的范围在校验时报错，预览按钮禁用', async () => {
    const panel = await openPanel();
    await fillForm(panel, { source: '^/a b' });
    let html = panel.lastRender()!.html;
    expect(html).toContain('仓库相对路径含未编码字符');
    expect(html).toMatch(/data-intent="mergePreview"[^>]*disabled/);
    await fillForm(panel, { source: '^/branches/dev', mode: 'range', range: '4:4' });
    html = panel.lastRender()!.html;
    expect(html).toContain('没有可合并的修订');
    expect(html).toMatch(/data-intent="mergePreview"[^>]*disabled/);
  });

  it('来源在另一个仓库时预览前被拒绝，不进预览', async () => {
    const otherRepo = join(lab.root, 'other-repo');
    execFileSync('svnadmin', ['create', otherRepo]);
    const otherUrl = `file://${otherRepo}`;
    const otherSeed = join(lab.root, 'other-seed');
    writeFile(otherSeed, 'trunk/x.txt', 'x\n');
    lab.svn(['import', '-q', '-m', 'other repository', otherSeed, `${otherUrl}/`]);
    const panel = await openPanel();
    await fillForm(panel, { source: `${otherUrl}/trunk`, mode: 'revision', range: '1' });
    panel.sendIntent({ kind: 'mergePreview' });
    await waitForFrame(panel, t.uuidMismatch);
    // 不进预览：没有合并参数区，目标副本不变。
    expect(panel.lastRender()!.html).not.toContain(t.paramsHeading);
    expect(await statusPaths()).toEqual(new Set());
  });

  it('目标目录名含 @ 时预览与合并正常，预览列出的路径相对目标目录', async () => {
    const atWc = checkoutUrl(`${lab.repoUrl}/trunk`, 'target@dir');
    const panel = await openPanel(atWc);
    await preview(panel, { source: '^/branches/dev', mode: 'revision', range: '3' }, sectionLine('r3'));
    expect(panel.lastRender()!.html).toContain('>a.txt</td>');
    expect(panel.lastRender()!.html).not.toContain('>trunk/a.txt</td>');
    // 执行合并也以该目录为工作目录：内容与 mergeinfo 正常落盘。
    vscodeMock.confirmResult = t.confirmButton;
    panel.sendIntent({ kind: 'mergeConfirm' });
    await waitForFrame(panel, MERGED_PREFIX);
    expect(readFileSync(join(atWc, 'a.txt'), 'utf8')).toBe('t1-dev\n');
    expect(mergeInfoOf(atWc)).toContain('/branches/dev:3');
  });

  it('工作副本内的未纳管目录提示未纳入版本控制，不创建面板', async () => {
    mkdirSync(join(wc, 'newdir'));
    void commandMergePreview(makeUri(join(wc, 'newdir')));
    const start = Date.now();
    while (vscodeMock.information.length === 0 && vscodeMock.warning.length === 0 && Date.now() - start < 8000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(vscodeMock.information).toContain(t.targetNotVersioned);
    expect(vscodeMock.panels).toHaveLength(0);
  });
});

describe('合并面板：确认与执行', () => {
  it('复核与原预览一致时执行合并：文件内容与 svn:mergeinfo 变化，操作记录移除', async () => {
    const panel = await openPanel();
    await preview(panel, { source: '^/branches/dev', mode: 'revision', range: '3' }, sectionLine('r3'));
    vscodeMock.confirmResult = t.confirmButton;
    panel.sendIntent({ kind: 'mergeConfirm' });
    await waitForFrame(panel, MERGED_PREFIX);
    expect(panel.lastRender()!.html).toContain(format(t.mergedNotice, { changes: '3', conflicts: '0' }));
    expect(readFileSync(join(wc, 'a.txt'), 'utf8')).toBe('t1-dev\n');
    expect(readFileSync(join(wc, 'new.txt'), 'utf8')).toBe('n\n');
    expect(mergeInfoOf()).toContain('/branches/dev:3');
    const registry = getOperationRegistry();
    expect(registry.pendingForWcRoot(wc)).toHaveLength(0);
    expect(registry.writeRestriction(wc)).toBeUndefined();
    // 结果区给出实际各段范围与实际 mergeinfo（结论以回读为准）。
    const html = panel.lastRender()!.html;
    expect(html).toContain(t.resultHeading);
    expect(html).toContain('/branches/dev:3');
  });

  it('复核结果与原预览不一致时展示新预览并要求重新确认，合并没有发出且记录移除', async () => {
    const panel = await openPanel();
    await preview(panel, { source: '^/branches/dev', mode: 'revision', range: '3' }, sectionLine('r3'));
    // 目标侧制造差异：未纳管 new.txt 阻挡合并新增，复核输出出现跳过行。
    writeFileSync(join(wc, 'new.txt'), 'local\n');
    vscodeMock.confirmResult = t.confirmButton;
    panel.sendIntent({ kind: 'mergeConfirm' });
    await waitForFrame(panel, t.mismatchNotice);
    // 新预览展示（跳过行进入详情），确认重新可用（新预览未失效）。
    const html = panel.lastRender()!.html;
    expect(html).toContain(format(t.skippedLine, { path: 'new.txt', reason: t.skippedObstructed }));
    expect(html).not.toMatch(/data-intent="mergeConfirm"[^>]*disabled/);
    // 合并没有发出：文件不变、无 mergeinfo、记录移除。
    expect(readFileSync(join(wc, 'a.txt'), 'utf8')).toBe('t1\n');
    expect(mergeInfoOf()).toBe('');
    expect(getOperationRegistry().pendingForWcRoot(wc)).toHaveLength(0);
  });

  it('复核期间取消：合并未发出，记录移除，同副本写入口恢复可用，预览保持原状', async () => {
    const panel = await openPanel();
    await preview(panel, { source: '^/branches/dev', mode: 'revision', range: '3' }, sectionLine('r3'));
    // 拦截带取消信号的复核预览并挂起（其余调用照常透传）。
    const base = vi.mocked(run).getMockImplementation();
    if (!base) {
      throw new Error('缺少 svn run 基线实现');
    }
    vi.mocked(run).mockImplementation(((svnPath: string, args: string[], options?: Record<string, unknown>) => {
      const signal = options?.signal as AbortSignal | undefined;
      if (args[0] === 'merge' && args.includes('--dry-run') && signal !== undefined) {
        // 与真实 spawnSvn 同语义：信号已中止立即按取消拒绝，否则监听中止。
        const cancelled = () => new SvnError({ message: 'svn merge 已被取消', command: args, code: 'CANCELLED' });
        if (signal.aborted) {
          return Promise.reject(cancelled()) as never;
        }
        return new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(cancelled()), { once: true });
        }) as never;
      }
      return base(svnPath, args, options as never) as never;
    }) as typeof run);
    vscodeMock.confirmResult = t.confirmButton;
    panel.sendIntent({ kind: 'mergeConfirm' });
    // 复核中：页脚进入复核摘要，取消按钮可用。
    await waitForFrame(panel, t.summaryReviewing);
    expect(panel.lastRender()!.html).toContain('data-intent="cancelMergeReview"');
    expect(panel.lastRender()!.html).not.toMatch(/data-intent="cancelMergeReview"[^>]*disabled/);
    panel.sendIntent({ kind: 'cancelMergeReview' });
    await waitForFrame(panel, t.canceledNotice);
    // 合并未发出、记录移除、写入口恢复；原预览保持展示。
    expect(readFileSync(join(wc, 'a.txt'), 'utf8')).toBe('t1\n');
    expect(mergeInfoOf()).toBe('');
    const registry = getOperationRegistry();
    expect(registry.pendingForWcRoot(wc)).toHaveLength(0);
    expect(registry.writeRestriction(wc)).toBeUndefined();
    const begin = await registry.begin({
      wcRoot: wc, targetRelPath: '.', nodeKind: 'dir', kind: 'merge',
      mergeIntent: { targetRelPath: '.', sourceUrl: devUrl, sourcePegRevision: 5, rangeArgs: [], direction: 'forward' },
    });
    expect(begin.ok).toBe(true);
    expect(panel.lastRender()!.html).toContain(sectionLine('r3'));
    if (begin.ok) {
      await registry.finalizeOperation(begin.operationId, 'failed-unconfirmed');
    }
  });

  it('两侧改到同一行：预览只显示预计冲突；确认后真实冲突出现，处理入口以 merge 来源打开冲突面板', async () => {
    // 目标本地改 conflict.txt 同一行（不提交），来源 r5 也改了该行。
    writeFileSync(join(wc, 'conflict.txt'), 'c1-local\n');
    const panel = await openPanel();
    await preview(panel, { source: '^/branches/dev', mode: 'revision', range: '5' }, sectionLine('r5'));
    let html = panel.lastRender()!.html;
    // 预览标 C 并计入文本冲突；目标副本未变（辅助文件尚不存在）。
    expect(html).toContain('>conflict.txt</td>');
    expect(html).toContain(format(t.summaryLine, {
      text: '1', property: '0', tree: '0', skipped: '0',
    }));
    expect(await statusPaths()).toEqual(new Set(['conflict.txt']));
    expect(existsSync(join(wc, 'conflict.txt.merge-left.r4'))).toBe(false);

    vscodeMock.confirmResult = t.confirmButton;
    panel.sendIntent({ kind: 'mergeConfirm' });
    await waitForFrame(panel, MERGED_PREFIX);
    // 真实冲突与辅助文件存在。
    expect(readFileSync(join(wc, 'conflict.txt'), 'utf8')).toContain('<<<<<<<');
    const auxiliaries = readdirSync(wc).filter((name) => name.startsWith('conflict.txt.merge-'));
    expect(auxiliaries.length).toBeGreaterThanOrEqual(2);
    // 处理入口以 merge 来源携带上下文（来源 URL、方式、各段范围）。
    panel.sendIntent({ kind: 'openMergeConflicts' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(conflictTargets).toHaveLength(1);
    const target = conflictTargets[0];
    expect(target.source).toBe('merge');
    expect(target.wcRoot).toBe(wc);
    if (target.source === 'merge') {
      expect(target.scopeRelPath).toBe('.');
      // 合并刚产生的冲突不能被该作用域上次的扫描快照掩盖：交接要求重新扫描。
      expect(target.forceScan).toBe(true);
      expect(target.context?.sourceUrl).toBe(devUrl);
      expect(target.context?.request).toEqual({ kind: 'revision', revision: 5 });
      expect(target.context?.sections).toEqual([
        { direction: 'forward', from: 5, to: 5, target: '.' },
      ]);
    } else {
      throw new Error('冲突面板收到的是其他来源');
    }
    void html;
  });

  it.each([true, false])('合并记录回读失败后按 showOutputOnError=%s 显示日志', async (enabled) => {
    resetOutputState();
    vscodeMock.config.showOutputOnError = enabled;
    const panel = await openPanel();
    await previewRevision3(panel);
    // 真实合并发出之后的合并记录读取失败：E200005 不是「没有合并记录」。
    const base = runBase();
    let executed = false;
    vi.mocked(run).mockImplementation(((svnPath: string, args: string[], options?: Record<string, unknown>) => {
      if (args[0] === 'merge' && !args.includes('--dry-run')) {
        executed = true;
      }
      if (executed && args[0] === 'propget') {
        return Promise.resolve({
          stdout: '', stderr: "svn: E200005: Could not read mergeinfo of '.'", exitCode: 1,
        }) as never;
      }
      return base(svnPath, args, options as never);
    }) as typeof run);
    vscodeMock.confirmResult = t.confirmButton;
    panel.sendIntent({ kind: 'mergeConfirm' });
    await waitForFrame(panel, 'data-busy="0"');
    // 合并本身已经执行，记录按完成结算。
    expect(realMergeCalls()).toBe(1);
    expect(readFileSync(join(wc, 'a.txt'), 'utf8')).toBe('t1-dev\n');
    expect(mergeInfoOf()).toContain('/branches/dev:3');
    expect(getOperationRegistry().pendingForWcRoot(wc)).toHaveLength(0);
    // 面板提示回读失败并给出原因；结果区不展示，失败没有被显示成「没有合并记录」。
    const html = panel.lastRender()!.html;
    expect(html).toContain(t.reviewedFailed.replace('{message}', ''));
    expect(html).toContain('E200005');
    const channel = getOutputChannel('merge')!;
    expect(vi.mocked(channel.show).mock.calls).toEqual(enabled ? [[true]] : []);
    expect(outputShowCalls()).toBe(enabled ? 1 : 0);
    expect(html).not.toContain(t.resultHeading);
    expect(html).not.toContain(t.mergeinfoNone);
    expect(html).not.toContain(MERGED_PREFIX);
  }, 30000);

  it('合并记录读取报属性不存在（W200017）时仍按没有合并记录处理', async () => {
    const panel = await openPanel();
    await previewRevision3(panel);
    // 不带 -R 的旧形态才会报 W200017：真实命令不会出现，由替身注入。
    const base = runBase();
    let executed = false;
    vi.mocked(run).mockImplementation(((svnPath: string, args: string[], options?: Record<string, unknown>) => {
      if (args[0] === 'merge' && !args.includes('--dry-run')) {
        executed = true;
      }
      if (executed && args[0] === 'propget') {
        return Promise.resolve({
          stdout: '',
          stderr: "svn: warning: W200017: Property 'svn:mergeinfo' not found on '.'",
          exitCode: 1,
        }) as never;
      }
      return base(svnPath, args, options as never);
    }) as typeof run);
    vscodeMock.confirmResult = t.confirmButton;
    panel.sendIntent({ kind: 'mergeConfirm' });
    await waitForFrame(panel, MERGED_PREFIX);
    // 按没有合并记录展示结果区，不报回读失败。
    const html = panel.lastRender()!.html;
    expect(html).not.toContain(t.reviewedFailed.replace('{message}', ''));
    expect(html).toContain(t.resultHeading);
    expect(html).toContain(t.mergeinfoNone);
  }, 30000);
});

describe('合并面板：反向范围', () => {
  it('已合入的副本反向合并撤销修订并更新 mergeinfo；未合入的副本说明没有可撤销的变更', async () => {
    // 制造「已合入 r3」的副本：正向合并并提交，再 update 到整副本同一修订
    //（混合修订会被带合并跟踪的合并以 E195020 拒绝）。
    lab.svn(['merge', '-q', '-c', '3', '--non-interactive', '--', `${devUrl}@3`, '.'], wc);
    lab.svn(['commit', '-q', '-m', 'merge r3 from dev', wc]);
    lab.svn(['update', '-q'], wc);
    expect(readFileSync(join(wc, 'a.txt'), 'utf8')).toBe('t1-dev\n');
    expect(mergeInfoOf()).toContain('/branches/dev:3');

    const panel = await openPanel();
    await preview(
      panel,
      { source: '^/branches/dev', mode: 'range', range: '3:2' },
      sectionLine('r3', t.directionReverse),
    );
    // 段头为反向合并且界面标明方向。
    expect(panel.lastRender()!.html).toContain(t.directionReverse);
    vscodeMock.confirmResult = t.confirmButton;
    panel.sendIntent({ kind: 'mergeConfirm' });
    await waitForFrame(panel, MERGED_PREFIX);
    // 修订被撤销：内容回到合并前，mergeinfo 相应变化。
    expect(readFileSync(join(wc, 'a.txt'), 'utf8')).toBe('t1\n');
    expect(mergeInfoOf()).not.toContain('/branches/dev:3');

    // 尚未合入过的副本：反向预览输出完全为空，界面说明没有可撤销的变更。
    const fresh = checkoutUrl(`${lab.repoUrl}/trunk`, 'fresh');
    const freshPanel = await openPanel(fresh);
    await preview(
      freshPanel,
      { source: '^/branches/dev', mode: 'range', range: '5:3' },
      t.emptyReverseNote,
    );
    // 空输出仍可确认（说明只提示没有可撤销的变更，不阻止合并）。
    expect(freshPanel.lastRender()!.html).not.toMatch(/data-intent="mergeConfirm"[^>]*disabled/);
  });
});

describe('合并面板：占用与受限', () => {
  it('被同副本的在途操作拒绝时面板转只读并放行重新读取', async () => {
    const panel = await openPanel();
    await preview(panel, { source: '^/branches/dev', mode: 'revision', range: '3' }, sectionLine('r3'));
    // 预置一条 running 记录占用本副本（模拟其他面板写入在途）：内存登记下
    // 互斥由真实租约承载、写限制由 running 相位命中，合并的登记入口将被
    // busy 拒绝，且重新读取后受限态保持。
    const registry = getOperationRegistry();
    const begin = await registry.begin({
      wcRoot: wc, targetRelPath: '.', nodeKind: 'dir', kind: 'property',
      propertyIntent: { targetRelPath: '.', name: 'p-x', action: 'set', valueBytes: 1, valueDigest: 'aa' },
    });
    if (!begin.ok) {
      throw new Error('预置受限记录失败');
    }
    await registry.markPhase(begin.operationId, 'running');
    vscodeMock.confirmResult = t.confirmButton;
    panel.sendIntent({ kind: 'mergeConfirm' });
    await waitForFrame(panel, t.restrictionTitle);
    const html = panel.lastRender()!.html;
    // 面板只读：确认与预览禁用；放行重新读取（横幅与标题区动作）。
    expect(html).toMatch(/data-intent="mergeConfirm"[^>]*disabled/);
    expect(html).toMatch(/data-intent="mergePreview"[^>]*disabled/);
    expect(html).toMatch(/data-intent="bannerAction" data-banner-id="restricted" data-action-id="refresh"/);
    // 登记被拒后确认流程已收口：面板不忙碌，禁用来自受限而不是在途。
    expect(html).toContain('data-busy="0"');
    expect(html).toContain(t.blockedRestricted);
    expect(html).not.toContain(t.blockedBusy);
    // 重新读取仍可用且不报错（记录仍在时保持只读）。
    panel.sendIntent({ kind: 'refresh' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(panel.lastRender()!.html).toContain(t.restrictionTitle);
    expect(getOperationRegistry().writeRestriction(wc)).toBeDefined();
  });

  it('受限横幅的「重新读取」按钮触发重读：占用记录结束后横幅消失', async () => {
    const registry = getOperationRegistry();
    const begin = await registry.begin({
      wcRoot: wc, targetRelPath: '.', nodeKind: 'dir', kind: 'property',
      propertyIntent: { targetRelPath: '.', name: 'p-x', action: 'set', valueBytes: 1, valueDigest: 'aa' },
    });
    if (!begin.ok) {
      throw new Error('预置受限记录失败');
    }
    await registry.markPhase(begin.operationId, 'unknown');
    const panel = await openPanel();
    await waitForFrame(panel, t.restrictionTitle);
    const button = panel.lastRender()!.html.match(/<button[^>]*data-intent="bannerAction"[^>]*>/)?.[0] ?? '';
    expect(button).toContain('data-banner-id="restricted"');
    expect(button).toContain('data-action-id="refresh"');
    expect(button).not.toContain('disabled');
    await registry.finish(begin.operationId);
    panel.sendIntent({ kind: 'bannerAction', bannerId: 'restricted', actionId: 'refresh' });
    // 占用已解除：重读后面板脱离只读，横幅消失。
    await waitGone(panel, t.restrictionTitle);
  });
});

/** 面板至今派发过的 svn merge 命令数（预览、复核与执行都计入）。 */
function mergeCalls(): number {
  return vi.mocked(run).mock.calls.filter(([, args]) => args[0] === 'merge').length;
}

/** 面板至今派发过的真实合并命令数（不带 --dry-run 的 merge）。 */
function realMergeCalls(): number {
  return vi.mocked(run).mock.calls
    .filter(([, args]) => args[0] === 'merge' && !args.includes('--dry-run')).length;
}

/** 可手动放行的闸门：把某个异步窗口挂起，用例核对后再放行。 */
function gateOf(): { gate: Promise<void>; release: () => void } {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { gate, release };
}

/** 当前生效的 run 实现：用例内的包装都转发给它，其余调用照常执行真实 svn。 */
function runBase() {
  const base = vi.mocked(run).getMockImplementation();
  if (!base) {
    throw new Error('缺少 svn run 基线实现');
  }
  return base;
}

/** 等被挂起的调用返回后再让出一个宏任务：调用方之后的同步收尾都已执行。 */
async function afterReturn(held: Promise<unknown>): Promise<void> {
  await held.catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** 带超时等待：超时报出等待对象，而不是让用例挂到全局超时。 */
async function withTimeout<T>(promise: Promise<T>, label: string, timeoutMs = 12000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`等待超时：${label}`)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 等注册表结算下一条记录，返回结算相位。面板关闭后没有帧可等，确认流程的
 * 收口以记录被结算（未派发或完成）为信号；须在流程发起前调用。
 */
function operationSettled(registry: OperationRegistry): Promise<string> {
  return new Promise((resolve) => {
    const original = registry.finalizeOperation.bind(registry);
    vi.spyOn(registry, 'finalizeOperation').mockImplementation(async (operationId, phase, patch, now) => {
      await original(operationId, phase, patch, now);
      resolve(phase);
    });
  });
}

/**
 * 输出频道被带到前台的次数（showOutput 的可观察结果）。用例收尾会停用输出
 * 频道，观察它的用例须先 resetOutputState 恢复可用。
 */
function outputShowCalls(): number {
  return vscodeMock.outputChannels.reduce(
    (count, channel) => count + vi.mocked(channel.show).mock.calls.length, 0);
}

/** 面板至今收到的渲染帧数（面板关闭或会话切换后旧流程不应再推帧）。 */
function renderFrames(panel: FakePanel): number {
  return panel.posted.filter((message) => message.type === 'render').length;
}

/** 与真实命令层同语义的取消错误。 */
function cancelledOf(args: string[]): SvnError {
  return new SvnError({ message: `svn ${args[0]} 已被取消`, command: args, code: 'CANCELLED' });
}

/** 预览单修订 r3（a.txt 更新、new.txt 新增），等待段行上屏。 */
async function previewRevision3(panel: FakePanel): Promise<void> {
  await preview(panel, { source: '^/branches/dev', mode: 'revision', range: '3' }, sectionLine('r3'));
}

describe('合并面板：确认动作受理与在途', () => {
  it('确认框打开期间再次点确认：不进入第二个确认流程；取消确认后在途清除，可再次发起并执行', async () => {
    const panel = await openPanel();
    await previewRevision3(panel);
    // 确认框挂起，制造「确认已受理、用户尚未选择」的异步窗口。
    let settleConfirm: (picked: string | undefined) => void = () => {};
    vscodeMock.confirmDeferred = new Promise<string | undefined>((resolve) => {
      settleConfirm = resolve;
    });
    panel.sendIntent({ kind: 'mergeConfirm' });
    await waitFor(panel, () => vscodeMock.confirmCalls === 1, '确认框已弹出');
    // 受理后即忙碌：页脚说明在途，登记表里还没有记录。
    const pending = panel.lastRender()!.html;
    expect(pending).toContain('data-busy="1"');
    expect(pending).toContain(t.summaryConfirming);
    expect(pending).toMatch(/data-intent="mergeConfirm"[^>]*disabled/);
    expect(pending).toMatch(/data-intent="mergePreview"[^>]*disabled/);
    expect(getOperationRegistry().pendingForWcRoot(wc)).toHaveLength(0);
    // 窗口里再次点确认：被忙碌守卫拒绝，不弹第二个确认框，面板不会被标成只读。
    panel.sendIntent({ kind: 'mergeConfirm' });
    await waitFor(panel, () => panel.toasts().includes(strings.panel.toastBusyRejected), '忙碌拒绝提示');
    expect(vscodeMock.confirmCalls).toBe(1);
    expect(panel.lastRender()!.html).not.toContain(t.restrictionTitle);
    // 取消确认：在途清除，面板回到可确认，没有登记也没有改动。
    settleConfirm(undefined);
    await waitForFrame(panel, 'data-busy="0"');
    const canceled = panel.lastRender()!.html;
    expect(canceled).not.toMatch(/data-intent="mergeConfirm"[^>]*disabled/);
    expect(canceled).not.toContain(t.restrictionTitle);
    expect(getOperationRegistry().pendingForWcRoot(wc)).toHaveLength(0);
    expect(mergeInfoOf()).toBe('');
    // 同一面板可以再次发起：确认后照常执行。
    vscodeMock.confirmDeferred = undefined;
    vscodeMock.confirmResult = t.confirmButton;
    panel.sendIntent({ kind: 'mergeConfirm' });
    await waitForFrame(panel, MERGED_PREFIX);
    expect(vscodeMock.confirmCalls).toBe(2);
    expect(readFileSync(join(wc, 'a.txt'), 'utf8')).toBe('t1-dev\n');
    expect(mergeInfoOf()).toContain('/branches/dev:3');
    expect(panel.lastRender()!.html).toContain('data-busy="0"');
  }, 30000);

  it('登记后、进入复核前的窗口里再次点确认：不进入第二个流程，会话不被误标只读，合并照常完成', async () => {
    const panel = await openPanel();
    await previewRevision3(panel);
    // 登记完成但调用方尚未拿到结果的瞬间挂起：派发前现状捕获就在这个窗口里。
    const registry = getOperationRegistry();
    const originalBegin = registry.begin.bind(registry);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let registered = false;
    const beginSpy = vi.spyOn(registry, 'begin').mockImplementation(async (params) => {
      const outcome = await originalBegin(params);
      if (outcome.ok && params.kind === 'merge') {
        registered = true;
        await gate;
      }
      return outcome;
    });
    try {
      vscodeMock.confirmResult = t.confirmButton;
      panel.sendIntent({ kind: 'mergeConfirm' });
      await waitFor(panel, () => registered, '合并操作已登记');
      // 登记已建立，流程尚未进入复核：面板仍在途。
      expect(registry.pendingForWcRoot(wc)).toHaveLength(1);
      expect(panel.lastRender()!.html).toContain('data-busy="1"');
      // 窗口里再次点确认：被忙碌守卫拒绝，不弹第二个确认框，也不会把正在
      // 写入的会话误标为受限。
      panel.sendIntent({ kind: 'mergeConfirm' });
      await waitFor(panel, () => panel.toasts().includes(strings.panel.toastBusyRejected), '忙碌拒绝提示');
      expect(vscodeMock.confirmCalls).toBe(1);
      expect(beginSpy).toHaveBeenCalledTimes(1);
      expect(panel.lastRender()!.html).not.toContain(t.restrictionTitle);
      release();
      await waitForFrame(panel, MERGED_PREFIX);
      const html = panel.lastRender()!.html;
      expect(html).not.toContain(t.restrictionTitle);
      expect(html).toContain('data-busy="0"');
      expect(readFileSync(join(wc, 'a.txt'), 'utf8')).toBe('t1-dev\n');
      expect(mergeInfoOf()).toContain('/branches/dev:3');
      expect(registry.pendingForWcRoot(wc)).toHaveLength(0);
    } finally {
      release();
      beginSpy.mockRestore();
    }
  }, 30000);

  it('预览读取期间再次点预览或确认：不进入第二个流程', async () => {
    const panel = await openPanel();
    await fillForm(panel, { source: '^/branches/dev', mode: 'revision', range: '3' });
    // 来源节点读取挂起，制造预览的读取窗口。
    const base = vi.mocked(run).getMockImplementation();
    if (!base) {
      throw new Error('缺少 svn run 基线实现');
    }
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    vi.mocked(run).mockImplementation(((svnPath: string, args: string[], options?: Record<string, unknown>) => {
      if (!held && args[0] === 'merge' && args.includes('--dry-run')) {
        held = true;
        return gate.then(() => base(svnPath, args, options as never)) as never;
      }
      return base(svnPath, args, options as never) as never;
    }) as typeof run);
    try {
      panel.sendIntent({ kind: 'mergePreview' });
      await waitFor(panel, () => held, '预览命令已发出');
      expect(panel.lastRender()!.html).toContain('data-busy="1"');
      // 读取窗口里的重复预览与确认都被忙碌守卫拒绝。
      panel.sendIntent({ kind: 'mergePreview' });
      panel.sendIntent({ kind: 'mergeConfirm' });
      await waitFor(panel, () => panel.toasts().filter((toast) => toast === strings.panel.toastBusyRejected).length >= 2, '忙碌拒绝提示');
      expect(vscodeMock.confirmCalls).toBe(0);
      release();
      await waitForFrame(panel, sectionLine('r3'));
      expect(panel.lastRender()!.html).toContain('data-busy="0"');
    } finally {
      release();
    }
  }, 30000);
});

describe('合并面板：复核阶段的目标核对', () => {
  it('复核期间在身份读取阶段取消：读取收到复核的取消信号并中止，合并未派发；随后可再次确认执行', async () => {
    const panel = await openPanel();
    await previewRevision3(panel);
    // 装上替身后的第一次身份读取就是复核阶段的读取：把它挂起，并记下它拿到
    // 的运行选项。
    const actual = actualIdentityRef.current!;
    let identityCalls = 0;
    let reviewSignal: AbortSignal | undefined;
    let abortedWhenReleased = false;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(readNodeIdentity).mockImplementation((async (svnPath, target, options) => {
      identityCalls += 1;
      if (identityCalls === 1) {
        reviewSignal = options?.signal;
        await gate;
        abortedWhenReleased = reviewSignal?.aborted === true;
        // 与真实命令层同语义：信号已中止时按取消拒绝。
        if (abortedWhenReleased) {
          throw new SvnError({ message: 'svn info 已被取消', command: ['info', '--', target], code: 'CANCELLED' });
        }
      }
      return actual(svnPath, target, options);
    }) as typeof readNodeIdentity);
    try {
      const mergesBefore = mergeCalls();
      vscodeMock.confirmResult = t.confirmButton;
      panel.sendIntent({ kind: 'mergeConfirm' });
      await waitForFrame(panel, t.summaryReviewing);
      await waitFor(panel, () => identityCalls === 1, '复核的身份读取已发出');
      // 复核的身份读取带上了取消复核用的信号。
      expect(reviewSignal).toBeInstanceOf(AbortSignal);
      expect(reviewSignal?.aborted).toBe(false);
      panel.sendIntent({ kind: 'cancelMergeReview' });
      await waitFor(panel, () => reviewSignal?.aborted === true, '取消信号已中止');
      release();
      await waitForFrame(panel, t.canceledNotice);
      expect(abortedWhenReleased).toBe(true);
      // 合并没有发出：复核预览与实际合并都没有派发，记录移除，写入口恢复。
      expect(mergeCalls()).toBe(mergesBefore);
      expect(readFileSync(join(wc, 'a.txt'), 'utf8')).toBe('t1\n');
      expect(mergeInfoOf()).toBe('');
      const registry = getOperationRegistry();
      expect(registry.pendingForWcRoot(wc)).toHaveLength(0);
      expect(registry.writeRestriction(wc)).toBeUndefined();
      // 在途清除：面板不再忙碌，原预览保持可确认。
      const canceled = panel.lastRender()!.html;
      expect(canceled).toContain('data-busy="0"');
      expect(canceled).toContain(sectionLine('r3'));
      expect(canceled).not.toMatch(/data-intent="mergeConfirm"[^>]*disabled/);
      // 同一面板可以再次发起：确认后照常执行。
      vi.mocked(readNodeIdentity).mockImplementation(((...args: Parameters<typeof readNodeIdentity>) =>
        actualIdentityRef.current!(...args)) as typeof readNodeIdentity);
      panel.sendIntent({ kind: 'mergeConfirm' });
      await waitForFrame(panel, MERGED_PREFIX);
      expect(readFileSync(join(wc, 'a.txt'), 'utf8')).toBe('t1-dev\n');
      expect(mergeInfoOf()).toContain('/branches/dev:3');
    } finally {
      release();
    }
  }, 30000);

  it('复核时目标已被切到别处：不执行合并，提示目标已变化；重新预览后可再确认', async () => {
    const panel = await openPanel();
    await previewRevision3(panel);
    // 预览后从主干的早期修订建一个分支并把目标副本切过去：目标 URL 与
    // 预览时不同，但对它合并 r3 的输出结构与原预览相同，只靠重跑预览的
    // 结构比较拦不住。
    lab.svn(['copy', '-q', '-m', 'r6 base branch', `${lab.repoUrl}/trunk@1`, `${lab.repoUrl}/branches/base`]);
    lab.svn(['switch', '-q', `${lab.repoUrl}/branches/base`, '.'], wc);
    expect(readFileSync(join(wc, 'a.txt'), 'utf8')).toBe('t1\n');
    const mergesBefore = mergeCalls();
    vscodeMock.confirmResult = t.confirmButton;
    panel.sendIntent({ kind: 'mergeConfirm' });
    await waitForFrame(panel, 'data-busy="1"');
    await waitForFrame(panel, 'data-busy="0"');
    // 提示目标已变化并要求重新预览；预览针对的是原目标，已标记失效。
    const html = panel.lastRender()!.html;
    expect(html).toContain(t.targetMissingNow);
    expect(html).toContain(t.staleTitle);
    expect(html).toMatch(/data-intent="mergeConfirm"[^>]*disabled/);
    // 合并没有发出：复核预览与实际合并都没有派发，目标内容与合并记录不变。
    expect(mergeCalls()).toBe(mergesBefore);
    expect(readFileSync(join(wc, 'a.txt'), 'utf8')).toBe('t1\n');
    expect(existsSync(join(wc, 'new.txt'))).toBe(false);
    expect(mergeInfoOf()).toBe('');
    const registry = getOperationRegistry();
    expect(registry.pendingForWcRoot(wc)).toHaveLength(0);
    expect(registry.writeRestriction(wc)).toBeUndefined();
    // 照提示重新预览：失效横幅与错误清除，新预览针对切换后的目标。
    panel.sendIntent({ kind: 'mergePreview' });
    await waitForFrame(panel, 'data-busy="1"');
    await waitForFrame(panel, 'data-busy="0"');
    const repreviewed = panel.lastRender()!.html;
    expect(repreviewed).toContain(sectionLine('r3'));
    expect(repreviewed).not.toContain(t.staleTitle);
    expect(repreviewed).not.toContain(t.targetMissingNow);
    expect(repreviewed).not.toMatch(/data-intent="mergeConfirm"[^>]*disabled/);
    // 重新预览后确认：复核通过，合并照常执行。
    vscodeMock.confirmResult = t.confirmButton;
    panel.sendIntent({ kind: 'mergeConfirm' });
    await waitForFrame(panel, 'data-busy="1"');
    await waitForFrame(panel, MERGED_PREFIX);
    expect(mergeInfoOf()).toContain('/branches/dev:3');
    expect(readFileSync(join(wc, 'a.txt'), 'utf8')).toBe('t1-dev\n');
  }, 30000);

  /** 让复核那次身份读取偏离预览时的身份（装上替身后的第一次调用即复核）。 */
  function deviateReviewIdentity(overrides: Partial<NodeIdentity>): void {
    const actual = actualIdentityRef.current as typeof readNodeIdentity;
    let identityCalls = 0;
    vi.mocked(readNodeIdentity).mockImplementation((async (svnPath, target, options) => {
      identityCalls += 1;
      const identity = await actual(svnPath, target, options);
      return identityCalls === 1 ? { ...identity, ...overrides } : identity;
    }) as typeof readNodeIdentity);
  }

  /** 确认后断言：目标身份不符时不派发合并，提示目标已变化并使预览失效，记录无残留。 */
  async function assertReviewIdentityRejected(panel: FakePanel): Promise<void> {
    const mergesBefore = mergeCalls();
    vscodeMock.confirmResult = t.confirmButton;
    panel.sendIntent({ kind: 'mergeConfirm' });
    await waitForFrame(panel, 'data-busy="0"');
    const html = panel.lastRender()!.html;
    expect(html).toContain(t.targetMissingNow);
    expect(html).toContain(t.staleTitle);
    // 复核预览与真实合并都没有派发，目标内容与合并记录不变。
    expect(mergeCalls()).toBe(mergesBefore);
    expect(readFileSync(join(wc, 'a.txt'), 'utf8')).toBe('t1\n');
    expect(mergeInfoOf()).toBe('');
    const registry = getOperationRegistry();
    expect(registry.pendingForWcRoot(wc)).toHaveLength(0);
    expect(registry.writeRestriction(wc)).toBeUndefined();
  }

  it('复核时读到的目标种类与预览时不同：不执行合并，提示目标已变化', async () => {
    const panel = await openPanel();
    await previewRevision3(panel);
    // 目标 URL 不变，种类读成文件。
    deviateReviewIdentity({ kind: 'file' });
    await assertReviewIdentityRejected(panel);
  }, 30000);

  it('复核时读到的仓库 UUID 与预览时不同：不执行合并，提示目标已变化', async () => {
    const panel = await openPanel();
    await previewRevision3(panel);
    // 目标 URL 不变，仓库 UUID 读成另一个仓库。
    deviateReviewIdentity({ repositoryUuid: 'another-repository' });
    await assertReviewIdentityRejected(panel);
  }, 30000);

  it('取消信号落在身份读取完成之后：同样按未派发收口并提示已取消复核', async () => {
    const panel = await openPanel();
    await previewRevision3(panel);
    const actual = actualIdentityRef.current!;
    const { gate, release } = gateOf();
    let identityCalls = 0;
    let read = false;
    let reviewSignal: AbortSignal | undefined;
    vi.mocked(readNodeIdentity).mockImplementation((async (svnPath, target, options) => {
      identityCalls += 1;
      if (identityCalls > 1) {
        return actual(svnPath, target, options);
      }
      reviewSignal = options?.signal;
      // 真实读取已经完成，结果暂不交还：取消落在读取完成之后的窗口。
      const identity = await actual(svnPath, target, options);
      read = true;
      await gate;
      return identity;
    }) as typeof readNodeIdentity);
    try {
      const mergesBefore = mergeCalls();
      vscodeMock.confirmResult = t.confirmButton;
      panel.sendIntent({ kind: 'mergeConfirm' });
      await waitForFrame(panel, t.summaryReviewing);
      await waitFor(panel, () => read, '复核的身份读取已完成');
      panel.sendIntent({ kind: 'cancelMergeReview' });
      await waitFor(panel, () => reviewSignal?.aborted === true, '取消信号已中止');
      release();
      await waitForFrame(panel, t.canceledNotice);
      // 合并没有发出，记录移除，写入口恢复。
      expect(mergeCalls()).toBe(mergesBefore);
      expect(readFileSync(join(wc, 'a.txt'), 'utf8')).toBe('t1\n');
      expect(mergeInfoOf()).toBe('');
      const registry = getOperationRegistry();
      expect(registry.pendingForWcRoot(wc)).toHaveLength(0);
      expect(registry.writeRestriction(wc)).toBeUndefined();
      expect(panel.lastRender()!.html).toContain('data-busy="0"');
    } finally {
      release();
    }
  }, 30000);
});

describe('合并面板：确认流程的面板关闭', () => {
  it('复核成功结果在面板关闭后返回时，不派发合并写入', async () => {
    const panel = await openPanel();
    await previewRevision3(panel);
    const registry = getOperationRegistry();
    const settled = operationSettled(registry);
    const base = runBase();
    const { gate, release } = gateOf();
    let reviewed = false;
    vi.mocked(run).mockImplementation((async (svnPath, args, options) => {
      const result = await base(svnPath, args, options as never);
      if (args[0] === 'merge' && args.includes('--dry-run')) {
        reviewed = true;
        await gate;
      }
      return result;
    }) as typeof run);

    try {
      vscodeMock.confirmResult = t.confirmButton;
      panel.sendIntent({ kind: 'mergeConfirm' });
      await waitFor(panel, () => reviewed, '复核预览已结束但结果未返回');
      panel.dispose();
      release();
      expect(await withTimeout(settled, '记录结算')).toBe('failed-unconfirmed');
      expect(realMergeCalls()).toBe(0);
      expect(readFileSync(join(wc, 'a.txt'), 'utf8')).toBe('t1\n');
      expect(mergeInfoOf()).toBe('');
      expect(registry.pendingForWcRoot(wc)).toHaveLength(0);
    } finally {
      release();
    }
  }, 30000);

  it('登记期间关闭面板：记录按未派发结算，真实合并不发出', async () => {
    const panel = await openPanel();
    await previewRevision3(panel);
    // 登记完成但调用方尚未拿到结果的瞬间挂起：登记返回后的检查就在这个窗口里。
    const registry = getOperationRegistry();
    const originalBegin = registry.begin.bind(registry);
    const { gate, release } = gateOf();
    let registered = false;
    const beginSpy = vi.spyOn(registry, 'begin').mockImplementation(async (params) => {
      const outcome = await originalBegin(params);
      if (outcome.ok && params.kind === 'merge') {
        registered = true;
        await gate;
      }
      return outcome;
    });
    // 面板关闭后没有帧可等：以记录被结算为流程收口的信号。
    const settled = operationSettled(registry);
    try {
      vscodeMock.confirmResult = t.confirmButton;
      panel.sendIntent({ kind: 'mergeConfirm' });
      await waitFor(panel, () => registered, '合并操作已登记');
      expect(registry.pendingForWcRoot(wc)).toHaveLength(1);
      panel.dispose();
      release();
      const phase = await withTimeout(settled, '记录结算');
      // 真实合并没有发出；记录按未派发结算后移除，写入口恢复。
      expect(realMergeCalls()).toBe(0);
      expect(phase).toBe('failed-unconfirmed');
      expect(readFileSync(join(wc, 'a.txt'), 'utf8')).toBe('t1\n');
      expect(mergeInfoOf()).toBe('');
      expect(registry.pendingForWcRoot(wc)).toHaveLength(0);
      expect(registry.writeRestriction(wc)).toBeUndefined();
    } finally {
      release();
      beginSpy.mockRestore();
    }
  }, 30000);

  it('捕获目标现状期间关闭面板：读取被中止，记录按未派发结算，真实合并不发出', async () => {
    const panel = await openPanel();
    await previewRevision3(panel);
    // 挂起派发前现状捕获的状态读取（确认流程里第一个带 --ignore-externals 的 status）。
    const base = runBase();
    const { gate, release } = gateOf();
    let held = false;
    vi.mocked(run).mockImplementation(((svnPath: string, args: string[], options?: Record<string, unknown>) => {
      if (!held && args[0] === 'status' && args.includes('--ignore-externals')) {
        held = true;
        return gate.then(() => base(svnPath, args, options as never)) as never;
      }
      return base(svnPath, args, options as never);
    }) as typeof run);
    const settled = operationSettled(getOperationRegistry());
    try {
      vscodeMock.confirmResult = t.confirmButton;
      panel.sendIntent({ kind: 'mergeConfirm' });
      await waitFor(panel, () => held, '现状捕获已发出');
      expect(getOperationRegistry().pendingForWcRoot(wc)).toHaveLength(1);
      panel.dispose();
      release();
      const phase = await withTimeout(settled, '记录结算');
      expect(realMergeCalls()).toBe(0);
      expect(phase).toBe('failed-unconfirmed');
      expect(readFileSync(join(wc, 'a.txt'), 'utf8')).toBe('t1\n');
      expect(mergeInfoOf()).toBe('');
      const registry = getOperationRegistry();
      expect(registry.pendingForWcRoot(wc)).toHaveLength(0);
      expect(registry.writeRestriction(wc)).toBeUndefined();
    } finally {
      release();
    }
  }, 30000);

  it('捕获目标现状期间关闭面板：状态与合并记录读取带上了同一个取消信号并被中止', async () => {
    const panel = await openPanel();
    await previewRevision3(panel);
    const base = runBase();
    const { gate, release } = gateOf();
    let statusSignal: AbortSignal | undefined;
    let propgetSignal: AbortSignal | undefined;
    let held = false;
    vi.mocked(run).mockImplementation(((svnPath: string, args: string[], options?: Record<string, unknown>) => {
      const signal = options?.signal as AbortSignal | undefined;
      if (args[0] === 'status' && args.includes('--ignore-externals')) {
        statusSignal = signal;
      }
      if (!held && args[0] === 'propget') {
        // 状态读取已带着信号跑完；合并记录读取挂起到放行，放行时与真实命令层
        // 同语义按取消拒绝。
        held = true;
        propgetSignal = signal;
        return gate.then(() => Promise.reject(cancelledOf(args))) as never;
      }
      return base(svnPath, args, options as never);
    }) as typeof run);
    const settled = operationSettled(getOperationRegistry());
    try {
      vscodeMock.confirmResult = t.confirmButton;
      panel.sendIntent({ kind: 'mergeConfirm' });
      await waitFor(panel, () => held, '合并记录读取已发出');
      // 两个读取都带着复核的取消信号，面板关闭前尚未中止。
      expect(statusSignal).toBeInstanceOf(AbortSignal);
      expect(propgetSignal).toBeInstanceOf(AbortSignal);
      expect(statusSignal?.aborted).toBe(false);
      expect(propgetSignal?.aborted).toBe(false);
      panel.dispose();
      expect(statusSignal?.aborted).toBe(true);
      expect(propgetSignal?.aborted).toBe(true);
      release();
      const phase = await withTimeout(settled, '记录结算');
      expect(realMergeCalls()).toBe(0);
      expect(phase).toBe('failed-unconfirmed');
      expect(getOperationRegistry().pendingForWcRoot(wc)).toHaveLength(0);
    } finally {
      release();
    }
  }, 30000);
});

describe('合并面板：错误横幅复用中文摘要', () => {
  async function openAndFailReload(err: unknown): Promise<FakePanel> {
    const panel = await openPanel();
    vi.mocked(readNodeIdentity).mockRejectedValueOnce(err);
    panel.sendIntent({ kind: 'refresh' });
    await waitForFrame(panel, t.identityFailed.split('{message}')[0] ?? t.identityFailed);
    return panel;
  }

  it('重读身份失败的可分类 SvnError 在模板中显示摘要加原始错误两行', async () => {
    const err = new SvnError({
      message: 'svn: E155004: Working copy locked',
      stderr: 'svn: E155004: Working copy locked',
      code: 'E155004',
      command: ['svn', 'info', wc],
    });
    const summary = format(strings.error.summaries.locked, { code: 'E155004' });
    const original = format(strings.error.originalLine, { message: 'svn: E155004: Working copy locked' });
    const expected = format(t.identityFailed, { message: `${summary}\n${original}` });
    const panel = await openAndFailReload(err);
    expect(panel.lastRender()!.html).toContain(`<pre>${expected}</pre>`);
  });

  it('重读身份失败的多行 stderr：模板保留摘要与全部原始链行（不再只剩首行）', async () => {
    const stderrText = 'svn: E170013: Unable to connect to a repository\nsvn: E175013: access to /repo forbidden';
    const err = new SvnError({
      message: stderrText,
      stderr: stderrText,
      code: 'E170013',
      command: ['svn', 'info', wc],
    });
    const summary = format(strings.error.summaries.permission, { code: 'E175013' });
    const original = format(strings.error.originalLine, { message: stderrText });
    const expected = format(t.identityFailed, { message: `${summary}\n${original}` });
    const panel = await openAndFailReload(err);
    expect(panel.lastRender()!.html).toContain(`<pre>${expected}</pre>`);
    expect(panel.lastRender()!.html).toContain('svn: E175013: access to /repo forbidden');
  });

  it('重读身份失败的普通 Error 保持模板内原始 message', async () => {
    const expected = format(t.identityFailed, { message: '普通失败' });
    const panel = await openAndFailReload(new Error('普通失败'));
    const html = panel.lastRender()!.html;
    expect(html).toContain(`<pre>${expected}</pre>`);
    expect(html).not.toContain(strings.error.originalLine.replace('{message}', ''));
  });
});

describe('合并面板：重新读取与预览读取期间的面板关闭与目标切换', () => {
  /**
   * 挂起「重新读取」的身份读取（装上替身后的第一次调用即重读）：放行后返回
   * 真实身份，或按 fail 抛出读取失败。drained 等这次读取交还、调用方随后的
   * 同步收尾执行完。
   */
  function holdReload(fail: boolean): {
    release: () => void;
    /** 重读的身份读取是否已进入替身（被挂起）。 */
    held: () => boolean;
    drained: () => Promise<void>;
  } {
    const actual = actualIdentityRef.current!;
    const { gate, release } = gateOf();
    let markReturned: () => void = () => {};
    const returned = new Promise<void>((resolve) => {
      markReturned = resolve;
    });
    // 打开面板时的身份读取发生在装上替身之前，不计入。
    let calls = 0;
    vi.mocked(readNodeIdentity).mockImplementation((async (svnPath, target, options) => {
      calls += 1;
      if (calls > 1) {
        return actual(svnPath, target, options);
      }
      await gate;
      if (fail) {
        markReturned();
        throw new SvnError({
          message: "svn: E200009: Could not display info for all targets because some targets don't exist",
          command: ['info', '--', target],
          code: 'E200009',
        });
      }
      try {
        return await actual(svnPath, target, options);
      } finally {
        markReturned();
      }
    }) as typeof readNodeIdentity);
    return {
      release,
      held: () => calls >= 1,
      async drained() {
        await returned;
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
    };
  }

  /** 发起重新读取并等到身份读取已被挂起。 */
  async function startReload(
    panel: FakePanel,
    reload: { held: () => boolean },
  ): Promise<void> {
    panel.sendIntent({ kind: 'refresh' });
    await waitFor(panel, reload.held, '重读已发出');
  }

  it('重新读取期间关闭面板：读取失败后不再把输出频道抢到前台', async () => {
    const panel = await openPanel();
    resetOutputState();
    const showsBefore = outputShowCalls();
    const reload = holdReload(true);
    try {
      await startReload(panel, reload);
      panel.dispose();
      reload.release();
      await reload.drained();
      expect(outputShowCalls()).toBe(showsBefore);
    } finally {
      reload.release();
    }
  }, 30000);

  it('重新读取期间切换到另一目标：旧目标的读取失败不呈现，输出频道不被抢到前台', async () => {
    const panel = await openPanel();
    const previousSession = panel.lastSessionId();
    resetOutputState();
    const showsBefore = outputShowCalls();
    const other = checkoutUrl(`${lab.repoUrl}/trunk`, 'other-wc');
    const reload = holdReload(true);
    try {
      await startReload(panel, reload);
      void commandMergePreview(makeUri(other));
      await waitFor(panel, () => panel.lastSessionId() !== previousSession, '会话已切换到另一目标');
      const framesBefore = renderFrames(panel);
      reload.release();
      await reload.drained();
      expect(outputShowCalls()).toBe(showsBefore);
      expect(renderFrames(panel)).toBe(framesBefore);
      expect(panel.lastRender()?.html).not.toContain(t.identityFailed.replace('{message}', ''));
    } finally {
      reload.release();
    }
  }, 30000);

  it('重新读取期间切换到另一目标：旧目标的读取结果不再推帧', async () => {
    const panel = await openPanel();
    const previousSession = panel.lastSessionId();
    const other = checkoutUrl(`${lab.repoUrl}/trunk`, 'other-wc');
    const reload = holdReload(false);
    try {
      await startReload(panel, reload);
      void commandMergePreview(makeUri(other));
      await waitFor(panel, () => panel.lastSessionId() !== previousSession, '会话已切换到另一目标');
      const framesBefore = renderFrames(panel);
      reload.release();
      await reload.drained();
      expect(renderFrames(panel)).toBe(framesBefore);
    } finally {
      reload.release();
    }
  }, 30000);

  it('读取来源节点期间关闭面板：不再发起预览命令', async () => {
    const panel = await openPanel();
    await fillForm(panel, { source: '^/branches/dev', mode: 'revision', range: '3' });
    // 来源节点读取（预览流程里唯一的 info --xml）挂起到放行。
    const base = runBase();
    const { gate, release } = gateOf();
    let held: Promise<unknown> | undefined;
    vi.mocked(run).mockImplementation(((svnPath: string, args: string[], options?: Record<string, unknown>) => {
      if (held === undefined && args[0] === 'info' && args.includes('--xml')) {
        held = gate.then(() => base(svnPath, args, options as never));
        return held as never;
      }
      return base(svnPath, args, options as never);
    }) as typeof run);
    try {
      const mergesBefore = mergeCalls();
      panel.sendIntent({ kind: 'mergePreview' });
      await waitFor(panel, () => held !== undefined, '来源节点读取已发出');
      panel.dispose();
      release();
      await afterReturn(held!);
      expect(mergeCalls()).toBe(mergesBefore);
    } finally {
      release();
    }
  }, 30000);
});
