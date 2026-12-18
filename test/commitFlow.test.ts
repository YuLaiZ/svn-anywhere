/**
 * 提交闭环（F22–F30）的宿主侧链路测试：mock vscode（含 createWebviewPanel
 * 替身与 globalState）与 core svn 模块，从 P1 面板意图驱动完整提交流程：
 * 默认勾选（unversioned 默认不选）、说明输入与空说明开关、missing 的
 * svn delete --force、提交内添加（先 add 再 commit）、提交参数（临时文件
 * + UTF-8）、结果反馈与提交后刷新、行内差异。
 */
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { runStatus } from '../src/core/status';
import { runUpdate } from '../src/core/update';
import { runRemoteStatus } from '../src/core/remoteStatus';
import { runOrThrow } from '../src/core/svnCli';
import { SvnError } from '../src/core/errors';
import { resetPanelRegistry } from '../src/host/panel/host';
import { disposeOutputChannel, getOutputChannel, resetOutputState } from '../src/host/output';
import {
  OperationRegistry,
  getOperationRegistry,
  resetRunningOperationsForTest,
  setOperationRegistryForTest,
  type OperationKind,
  type OperationRecord,
} from '../src/core/operations';
import { format, strings } from '../src/host/i18n';

vi.mock('../src/core/status', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/status')>();
  return { ...actual, runStatus: vi.fn() };
});
vi.mock('../src/core/update', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/update')>();
  return { ...actual, runUpdate: vi.fn() };
});
vi.mock('../src/core/remoteStatus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/remoteStatus')>();
  return { ...actual, runRemoteStatus: vi.fn() };
});
// run 保留真实实现作为 vi.fn 默认行为：面板的 svn propget（读取未版本控制
// 目录的 svn:ignore）经 svnCli 输出收口解码，测试需要真实子进程与收口链路；
// runOrThrow 替身为 vi.fn 由各用例按命令分发模拟。
vi.mock('../src/core/svnCli', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/svnCli')>();
  return {
    ...actual,
    run: vi.fn(actual.run),
    runOrThrow: vi.fn(),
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
  sendIntent(intent: Record<string, unknown>, requestId: string, sessionIdOverride?: string): void;
  lastSessionId(): string;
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
    sendIntent(intent, requestId, sessionIdOverride) {
      seq += 1;
      return panel.send({
        type: 'intent',
        protocolVersion: 1,
        sessionId: sessionIdOverride ?? sessionId,
        requestId: requestId || `req-${seq}`,
        intent,
      }) as void;
    },
    lastSessionId() {
      return sessionId;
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

const fsPromisesProbe = vi.hoisted(() => ({ failLstatPath: undefined as string | undefined }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: (async (path: import('node:fs').PathLike) => {
      const value = String(path);
      if (fsPromisesProbe.failLstatPath !== undefined && value === fsPromisesProbe.failLstatPath) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, lstat '${value}'`), { code: 'ENOENT' });
      }
      return actual.lstat(path);
    }) as typeof actual.lstat,
  };
});

const vscodeMock = vi.hoisted(() => ({
  panels: [] as FakePanel[],
  information: [] as string[],
  warning: [] as string[],
  errorMessages: [] as string[],
  /** 单按钮模态（确认）返回值；undefined 表示取消。 */
  confirmResult: undefined as string | undefined,
  /** 可控确认实现：设置后单按钮确认模态走它（测试可在确认框处挂起）。 */
  confirmImpl: undefined as ((message: string) => Promise<string | undefined>) | undefined,
  /** 三按钮模态（提交前检查）返回值。 */
  commitChoice: undefined as string | undefined,
  /** QuickPick 选择（label）。 */
  quickPickChoice: undefined as string | undefined,
  /** InputBox 输入（前缀管理）。 */
  inputResult: undefined as string | undefined,
  config: {} as Record<string, unknown>,
  executedCommands: [] as unknown[][],
  globalState: new Map<string, unknown>(),
  outputChannels: [] as Array<{ lines: string[]; shows: boolean[]; appendLine(l: string): void; show(preserveFocus: boolean): void; dispose(): void }>,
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
        shows: [] as boolean[],
        appendLine(line: string) { ch.lines.push(line); },
        show(preserveFocus: boolean) { ch.shows.push(preserveFocus); },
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
      if (vscodeMock.confirmImpl && items.length < 3) {
        return vscodeMock.confirmImpl(message);
      }
      return Promise.resolve(items.length >= 3 ? vscodeMock.commitChoice : vscodeMock.confirmResult);
    },
    showErrorMessage: (message: string) => {
      vscodeMock.errorMessages.push(message);
      return Promise.resolve(undefined);
    },
    showOpenDialog: () => Promise.resolve(undefined),
    showInputBox: () => Promise.resolve(vscodeMock.inputResult),
    showQuickPick: async (items: Array<{ label: string }>) => {
      const picked = items.find((item) => item.label === vscodeMock.quickPickChoice);
      return Promise.resolve(picked ?? undefined);
    },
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
    executeCommand: async (command: string, ...args: unknown[]) => {
      vscodeMock.executedCommands.push([command, ...args]);
      return undefined;
    },
  },
  ProgressLocation: { Notification: 15 },
}));

import { commandCommit } from '../src/host/commands/commit';
import { setCommitPanelContext } from '../src/host/panel/panels/commit';

const makeUri = (fsPath: string): vscode.Uri => ({ fsPath, scheme: 'file' }) as unknown as vscode.Uri;

const channelLines = (): string[] => {
  // P1 提交面板链路输出按操作域路由到「提交」频道。
  const channel = getOutputChannel('commit');
  if (!channel) {
    throw new Error('输出频道不存在');
  }
  return (channel as unknown as { lines: string[] }).lines;
};

vi.mocked(runRemoteStatus).mockResolvedValue({ against: 1, entries: [] });
vi.mocked(runUpdate).mockResolvedValue({
  stdout: '', stderr: '', exitCode: 0, items: [], conflicts: [],
});
vi.mocked(runOrThrow).mockResolvedValue({
  stdout: 'Sending        a.txt\nCommitted revision 5.\n', stderr: '', exitCode: 0,
});

let wcRoot = '';

function lastPanel(): FakePanel {
  const panel = vscodeMock.panels.at(-1);
  if (!panel) {
    throw new Error('面板未创建');
  }
  return panel;
}

/** 打开面板并等待数据帧（含条目路径）就绪。 */
async function openPanelAndWait(uriPath: string, expectPath: string): Promise<FakePanel> {
  await commandCommit(makeUri(uriPath));
  const panel = lastPanel();
  await vi.waitFor(() => {
    const dataRender = [...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes(expectPath));
    expect(dataRender).toBeDefined();
  });
  return panel;
}

function commitCalls() {
  return vi.mocked(runOrThrow).mock.calls.filter(([, args]) => args[0] === 'commit');
}

beforeEach(() => {
  disposeOutputChannel();
  resetOutputState();
  resetPanelRegistry();
  setOperationRegistryForTest(undefined);
  // 运行登记是模块级单例：清掉失败路径用例的残留键，防污染后续断言。
  resetRunningOperationsForTest();
  vscodeMock.panels.length = 0;
  vscodeMock.information.length = 0;
  vscodeMock.warning.length = 0;
  vscodeMock.errorMessages.length = 0;
  vscodeMock.confirmResult = undefined;
  vscodeMock.confirmImpl = undefined;
  vscodeMock.commitChoice = undefined;
  vscodeMock.quickPickChoice = undefined;
  vscodeMock.inputResult = undefined;
  vscodeMock.config = {};
  fsPromisesProbe.failLstatPath = undefined;
  vscodeMock.executedCommands.length = 0;
  vscodeMock.globalState.clear();
  vscodeMock.outputChannels.length = 0;
  vi.mocked(runOrThrow).mockClear();
  vi.mocked(runStatus).mockReset();
  vi.mocked(runRemoteStatus).mockClear();
  setCommitPanelContext({
    extensionUri: { scheme: 'file', path: '/ext', fsPath: '/ext', toString: () => 'file:///ext' } as never,
    subscriptions: [],
    globalState: {
      get: <T>(key: string, defaultValue?: T) => (vscodeMock.globalState.has(key) ? vscodeMock.globalState.get(key) as T : defaultValue as T),
      update: async (key: string, value: unknown) => {
        if (value === undefined) {
          vscodeMock.globalState.delete(key);
        } else {
          vscodeMock.globalState.set(key, value);
        }
      },
    } as never,
  });
  wcRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svn-anywhere-commitflow-')));
  mkdirSync(join(wcRoot, '.svn'), { recursive: true });
  writeFileSync(join(wcRoot, '.svn', 'wc.db'), 'fake');
  writeFileSync(join(wcRoot, 'a.txt'), 'x');
  vi.mocked(runStatus).mockResolvedValue({
    targetPath: '.',
    entries: [{ path: 'a.txt', wcStatus: 'modified', props: 'none', changelist: null }],
    externals: [],
  });
});

afterEach(() => {
  rmSync(wcRoot, { recursive: true, force: true });
  resetPanelRegistry();
});

describe('P1 提交面板 提交闭环', () => {
  it('原生关闭暂存说明与勾选，同目标重开恢复后一次性消费', async () => {
    writeFileSync(join(wcRoot, 'b.txt'), 'unversioned');
    vi.mocked(runStatus).mockResolvedValue({
      targetPath: '.',
      entries: [
        { path: 'a.txt', wcStatus: 'modified', props: 'none', changelist: null },
        { path: 'b.txt', wcStatus: 'unversioned', props: 'none', changelist: null },
      ],
      externals: [],
    });
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    panel.sendIntent({ kind: 'toggleRow', rowId: 'b.txt', selected: true }, 'toggle-b');
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '关闭恢复草稿', inputRevision: 1 }, 'draft-1');
    await vi.waitFor(() => expect([...vscodeMock.globalState.keys()]).toHaveLength(0));

    panel.dispose();
    await vi.waitFor(() => {
      const stashKey = [...vscodeMock.globalState.keys()].find((key) => key.startsWith('commitPanel.stash|'));
      expect(stashKey).toBeDefined();
      expect(vscodeMock.globalState.get(stashKey!)).toMatchObject({
        message: '关闭恢复草稿',
        selectedPaths: expect.arrayContaining(['a.txt', 'b.txt']),
      });
    });

    const reopened = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    const render = [...reopened.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('a.txt'));
    expect(String(render?.html)).toContain('关闭恢复草稿');
    expect(String(render?.html)).toMatch(/data-row-id="b\.txt"[^>]*checked/);
    expect(String(render?.html)).toContain(strings.panel.noticeDraftRestored);
    expect([...vscodeMock.globalState.keys()].some((key) => key.startsWith('commitPanel.stash|'))).toBe(false);
  });

  it('面板内确认放弃草稿后原生销毁不暂存恢复', async () => {
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '明确放弃草稿', inputRevision: 1 }, 'draft-discard');
    vscodeMock.confirmResult = strings.commit.continueButton;
    panel.sendIntent({ kind: 'closePanel' }, 'close-discard');
    await vi.waitFor(() => expect(panel.disposed).toBe(true));
    expect([...vscodeMock.globalState.keys()].some((key) => key.startsWith('commitPanel.stash|'))).toBe(false);

    const reopened = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    const render = [...reopened.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('a.txt'));
    expect(String(render?.html)).not.toContain('明确放弃草稿');
  });

  it('普通提交：默认勾选本地项，参数含临时文件与 UTF-8，反馈新 revision，提交后刷新状态', async () => {
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    const render = [...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('a.txt'));
    // 默认勾选本地可提交项。
    expect(String(render?.html)).toMatch(/data-row-id="a\.txt"[^>]*checked/);

    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '提交说明', inputRevision: 1 }, 'input-1');
    panel.sendIntent({ kind: 'submit' }, 'submit-1');
    await vi.waitFor(() => expect(commitCalls().length).toBeGreaterThan(0));

    const args = commitCalls()[0]?.[1] ?? [];
    expect(args.slice(0, 6)).toEqual(['commit', '--non-interactive', '--file', expect.stringMatching(/message\.txt$/), '--encoding', 'UTF-8']);
    expect(args).toContain('a.txt');

    // 提交成功提示 + 提交后刷新（F30）。
    await vi.waitFor(() => expect(vscodeMock.information.some((m) => m.includes('提交成功'))).toBe(true));
    expect(vi.mocked(runStatus).mock.calls.length).toBeGreaterThanOrEqual(2);
    const output = channelLines().join('\n');
    expect(output).toContain('Committed revision 5.');
    expect(output).toContain('提交后状态：');
    // 成功卡片与 revision 回显。
    const successRender = [...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('success-card'));
    expect(successRender).toBeDefined();
    expect(String(successRender?.html)).toContain('r5');
  });

  it('syncInput 立即重绘：说明字数随输入更新且 formRevision 对齐（缺陷 A 同源）', async () => {
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    const before = panel.posted.filter((m) => m.type === 'render').length;
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '说明五字内容', inputRevision: 1 }, 'in-c1');
    await vi.waitFor(() => {
      const frames = panel.posted.filter((m) => m.type === 'render');
      expect(frames.length).toBe(before + 1);
      expect(String(frames.at(-1)?.html)).toContain('说明 6 字');
      expect(frames.at(-1)).toMatchObject({ formRevision: 1 });
    });
  });

  it('ready 重建握手归零 formRevision 并递增 viewEpoch 重推（旧大序号不吞新视图输入确认）', async () => {
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '旧视图累计输入', inputRevision: 9 }, 'in-old-9');
    await vi.waitFor(() => {
      expect(panel.posted.filter((m) => m.type === 'render').at(-1)).toMatchObject({ formRevision: 9 });
    });
    // webview 重建握手：视图输入序号从零重启，宿主确认序号同步归零，
    // 重推保留当前会话状态（说明文本不因重建丢失）。
    await panel.send({ type: 'ready', protocolVersion: 1 });
    await vi.waitFor(() => {
      const last = panel.posted.filter((m) => m.type === 'render').at(-1);
      expect(last).toMatchObject({ formRevision: 0, viewEpoch: 1 });
      expect(String(last?.html)).toContain('旧视图累计输入');
    });
    // 新视图第一条输入按新序号对齐确认（max(0,1)=1，旧值 9 不再参与）。
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '验收', inputRevision: 1 }, 'in-new-1');
    await vi.waitFor(() => {
      const last = panel.posted.filter((m) => m.type === 'render').at(-1);
      expect(last).toMatchObject({ formRevision: 1 });
      expect(String(last?.html)).toContain('说明 2 字');
    });
  });

  it('嵌套目录的 status 路径相对副本根，missing 与提交不重复拼接目标', async () => {
    mkdirSync(join(wcRoot, 'src'), { recursive: true });
    vi.mocked(runStatus).mockResolvedValue({
      targetPath: 'src',
      entries: [
        { path: 'src/item.txt', wcStatus: 'modified', props: 'none', changelist: null },
        { path: 'src/drop.txt', wcStatus: 'missing', props: 'none', changelist: null },
      ],
      externals: [],
    });
    const panel = await openPanelAndWait(join(wcRoot, 'src'), 'src/item.txt');
    vscodeMock.confirmResult = strings.commit.continueButton;
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '提交', inputRevision: 1 }, 'in-1');
    panel.sendIntent({ kind: 'submit' }, 'sub-1');
    await vi.waitFor(() => expect(commitCalls().length).toBeGreaterThan(0));
    expect(vi.mocked(runOrThrow).mock.calls.find(([, args]) => args[0] === 'delete')?.[1]).toEqual(['delete', '--force', '--', 'src/drop.txt']);
    expect((commitCalls()[0]?.[1] ?? []).slice(6)).toEqual(expect.arrayContaining(['src/item.txt', 'src/drop.txt']));
  });

  it('unversioned 默认不勾选；勾选后页脚提示待添加，提交先 add 再 commit', async () => {
    vi.mocked(runStatus).mockResolvedValue({
      targetPath: '.',
      entries: [
        { path: 'a.txt', wcStatus: 'modified', props: 'none', changelist: null },
        { path: 'new.txt', wcStatus: 'unversioned', props: 'none', changelist: null },
      ],
      externals: [],
    });
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'new.txt');
    const html = String([...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('new.txt'))?.html);
    // 未版本控制默认不选，行可勾选（不带 disabled）。
    expect(html).toMatch(/data-row-id="new\.txt"(?![^>]*checked)[^>]*>/);

    // 勾选未版本控制项 → 待添加徽标。
    panel.sendIntent({ kind: 'toggleRow', rowId: 'new.txt', selected: true }, 't-1');
    await vi.waitFor(() => {
      const withBadge = [...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('待添加'));
      expect(String(withBadge?.html)).toMatch(/<span class="summary"[^>]*>[^<]*待添加 1 项[^<]*<\/span>/);
    });

    // 常规勾选直接提交，先 add（--depth empty，不隐式递归）再 commit。
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '加新文件', inputRevision: 1 }, 'in-1');
    panel.sendIntent({ kind: 'submit' }, 'sub-1');
    await vi.waitFor(() => expect(commitCalls().length).toBeGreaterThan(0));
    expect(vscodeMock.warning).toEqual([]);
    expect(vi.mocked(runOrThrow).mock.calls.find(([, args]) => args[0] === 'add')?.[1]).toEqual(['add', '--depth', 'empty', '--', 'new.txt']);
    expect((commitCalls()[0]?.[1] ?? []).slice(6)).toEqual(expect.arrayContaining(['new.txt']));
  });

  it.each([true, false])('添加失败不继续提交，按 showOutputOnError=%s 显示日志', async (enabled) => {
    vscodeMock.config.showOutputOnError = enabled;
    vi.mocked(runStatus).mockResolvedValue({
      targetPath: '.',
      entries: [
        { path: 'a.txt', wcStatus: 'modified', props: 'none', changelist: null },
        { path: 'bad.txt', wcStatus: 'unversioned', props: 'none', changelist: null },
      ],
      externals: [],
    });
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'bad.txt');
    panel.sendIntent({ kind: 'toggleRow', rowId: 'bad.txt', selected: true }, 't-1');
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '尝试添加', inputRevision: 1 }, 'in-1');
    vi.mocked(runOrThrow).mockImplementation(async (_svn, args) => {
      if (args[0] === 'add') {
        throw new SvnError({ message: 'svn: E200009: 不能添加', command: args, code: 'E200009' });
      }
      return { stdout: 'Committed revision 5.\n', stderr: '', exitCode: 0 };
    });
    panel.sendIntent({ kind: 'submit' }, 'sub-1');
    await vi.waitFor(() => {
      const failed = [...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('添加失败'));
      expect(failed).toBeDefined();
    });
    expect(commitCalls()).toHaveLength(0);
    const channel = getOutputChannel('commit') as unknown as { shows: boolean[] };
    expect(channel.shows).toEqual(enabled ? [true] : []);
    expect(vscodeMock.outputChannels.flatMap((output) => output.shows)).toEqual(enabled ? [true] : []);
  });

  it('多行说明：syncInput 同步后换行原样进入 --file 临时文件（F91）', async () => {
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    let messageFile = '';
    vi.mocked(runOrThrow).mockImplementation(async (_svn, args) => {
      if (args[0] === 'commit') {
        const idx = args.indexOf('--file');
        messageFile = readFileSync(args[idx + 1] as string, 'utf8');
      }
      return { stdout: 'Committed revision 7.\n', stderr: '', exitCode: 0 };
    });
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '第一行\n第二行', inputRevision: 1 }, 'in-1');
    panel.sendIntent({ kind: 'submit' }, 'sub-1');
    await vi.waitFor(() => expect(commitCalls().length).toBeGreaterThan(0));
    expect(messageFile).toBe('第一行\n第二行');
  });

  it('空说明直接提交，成功保留面板焦点；非空说明写入历史', async () => {
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    expect(panel.posted.filter((frame) => frame.type === 'render').at(-1)?.html)
      .toContain('允许留空；未填写说明将直接提交');
    panel.sendIntent({ kind: 'submit' }, 'sub-1');
    await vi.waitFor(() => expect(vscodeMock.information.some((msg) => msg.includes('提交成功'))).toBe(true));
    expect(commitCalls()).toHaveLength(1);
    expect(vscodeMock.warning).toEqual([]);
    expect(vscodeMock.outputChannels.flatMap((channel) => channel.shows)).toEqual([]);

    // 成功提交非空说明 → 历史写入 globalState（按工作副本隔离）。
    // 已提交项从选择移除（mock status 仍返回 modified），重新勾选后再次提交。
    panel.sendIntent({ kind: 'toggleRow', rowId: 'a.txt', selected: true }, 't-re');
    const commitsBeforeSecond = commitCalls().length;
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '留下历史', inputRevision: 2 }, 'in-2');
    panel.sendIntent({ kind: 'submit' }, 'sub-2');
    await vi.waitFor(() => {
      expect(commitCalls().length).toBeGreaterThan(commitsBeforeSecond);
      const history = vscodeMock.globalState.get('svnAnywhere.commitHistory') as Record<string, string[]> | undefined;
      expect(history?.[wcRoot]?.[0]).toBe('留下历史');
    });
  });

  it('空说明且开关关闭：提交按钮禁用并提示', async () => {
    vscodeMock.config = { allowEmptyCommitMessage: false };
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    const html = String([...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('a.txt'))?.html);
    expect(html).toMatch(/data-intent="submit"[^>]*disabled/);
    panel.sendIntent({ kind: 'submit' }, 'sub-1');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(commitCalls().length).toBe(0);
  });

  it('missing 处理取消：不登记删除不提交', async () => {
    vi.mocked(runStatus).mockResolvedValue({
      targetPath: '.',
      entries: [{ path: 'gone.txt', wcStatus: 'missing', props: 'none', changelist: null }],
      externals: [],
    });
    const panel = await openPanelAndWait(wcRoot, 'gone.txt');
    vscodeMock.confirmResult = undefined;
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '删除', inputRevision: 1 }, 'in-1');
    panel.sendIntent({ kind: 'submit' }, 'sub-1');
    await vi.waitFor(() => expect(vscodeMock.warning.length).toBeGreaterThan(0));
    expect(vi.mocked(runOrThrow).mock.calls.some(([, args]) => args[0] === 'delete')).toBe(false);
    expect(commitCalls().length).toBe(0);
  });

  it('203 项跨批提交时父目录先提交，成功横幅累计三批', async () => {
    const entries = [...Array.from({ length: 200 }, (_, i) => 'a/b/file' + i), 'a/b', 'a', 'anchor'].map((path) => ({
      path, wcStatus: 'added' as const, props: 'none' as const, changelist: null,
    }));
    vi.mocked(runStatus).mockResolvedValue({ targetPath: '.', entries, externals: [] });
    const panel = await openPanelAndWait(wcRoot, 'a/b/file0');
    panel.sendIntent({ kind: 'submit' }, 'sub-batch');
    await vi.waitFor(() => expect(panel.posted.some((m) => String(m.html).includes('已提交 203 项'))).toBe(true));
    const batches = commitCalls().map(([, args]) => args.slice(args.indexOf('--') + 1));
    expect(batches.map((batch) => batch.length)).toEqual([100, 100, 3]);
    expect(batches[0].slice(0, 3)).toEqual(['a', 'anchor', 'a/b']);
  });

  it('203 个隐藏路径不会撑长确认框，完整清单可查', async () => {
    const entries = Array.from({ length: 203 }, (_, i) => ({
      path: 'file' + i + '.log', wcStatus: 'modified' as const, props: 'none' as const, changelist: null,
    }));
    vi.mocked(runStatus).mockResolvedValue({ targetPath: '.', entries, externals: [] });
    const panel = await openPanelAndWait(wcRoot, 'file0.log');
    panel.sendIntent({ kind: 'setFilter', filterId: 'ext', value: 'value:txt' }, 'filter-txt');
    await vi.waitFor(() => expect(String(panel.posted.filter((m) => m.type === 'render').at(-1)?.html)).not.toContain('data-row-id="file0.log"'));
    vscodeMock.confirmResult = '查看清单并返回';
    panel.sendIntent({ kind: 'submit' }, 'sub-large');
    await vi.waitFor(() => expect(vscodeMock.warning).toHaveLength(1));
    expect(vscodeMock.warning[0]).toContain('包含 203 项');
    expect(vscodeMock.warning[0].length).toBeLessThan(300);
    expect(channelLines().join('\n')).toContain('file202.log');
    expect(commitCalls()).toHaveLength(0);
  });

  it.each(['hidden', 'missing', 'both'] as const)('提交范围风险 %s 合并为单次确认', async (risk) => {
    const hasMissing = risk !== 'hidden';
    const hasHidden = risk !== 'missing';
    const selectedFile = { path: 'a.txt', wcStatus: 'modified' as const, props: 'none' as const, changelist: null };
    const selectedLog = { ...selectedFile, path: 'b.log' };
    vi.mocked(runStatus).mockResolvedValue({
      targetPath: '.', entries: [selectedFile, selectedLog], externals: [],
    });
    const panel = await openPanelAndWait(wcRoot, 'b.log');
    if (hasHidden) {
      panel.sendIntent({ kind: 'setFilter', filterId: 'ext', value: 'value:txt' }, 'filter-txt');
      await vi.waitFor(() => {
        const last = panel.posted.filter((m) => m.type === 'render').at(-1);
        expect(String(last?.html)).not.toContain('data-row-id="b.log"');
      });
    }
    if (hasMissing) {
      // 提交前重读才发现文件缺失，确认须覆盖即将登记的删除。
      vi.mocked(runStatus).mockResolvedValue({
        targetPath: '.',
        entries: [selectedFile, { ...selectedLog, wcStatus: 'missing' }],
        externals: [],
      });
    }
    vscodeMock.confirmResult = strings.commit.continueButton;
    panel.sendIntent({ kind: 'submit' }, 'sub-risk');
    await vi.waitFor(() => expect(commitCalls()).toHaveLength(1));

    expect(vscodeMock.warning).toHaveLength(1);
    const confirmation = vscodeMock.warning[0] ?? '';
    expect(confirmation.includes(strings.panel.reviewMissingNote)).toBe(hasMissing);
    expect(confirmation.includes('包含 1 项筛选后不可见的已选项')).toBe(hasHidden);
    expect(vi.mocked(runOrThrow).mock.calls.some(([, args]) => args[0] === 'delete')).toBe(hasMissing);
  });

  it.each([false, true])('取消包含隐藏已选项的确认（有缺失项=%s）后不执行写操作', async (hasMissing) => {
    const visible = { path: 'a.txt', wcStatus: 'modified' as const, props: 'none' as const, changelist: null };
    const hidden = { ...visible, path: 'b.log' };
    const pendingAdd = { ...visible, path: 'new.txt', wcStatus: 'unversioned' as const };
    vi.mocked(runStatus).mockResolvedValue({
      targetPath: '.', entries: [visible, hidden, pendingAdd], externals: [],
    });
    const panel = await openPanelAndWait(wcRoot, 'b.log');
    panel.sendIntent({ kind: 'toggleRow', rowId: 'new.txt', selected: true }, 'select-new');
    panel.sendIntent({ kind: 'setFilter', filterId: 'ext', value: 'value:txt' }, 'filter-txt');
    await vi.waitFor(() => {
      const html = String(panel.posted.filter((frame) => frame.type === 'render').at(-1)?.html);
      expect(html).not.toContain('data-row-id="b.log"');
      expect(html).toContain('待添加 1 项');
    });
    if (hasMissing) {
      vi.mocked(runStatus).mockResolvedValue({
        targetPath: '.', entries: [visible, { ...hidden, wcStatus: 'missing' }, pendingAdd], externals: [],
      });
    }

    let framesAtConfirmation = 0;
    vscodeMock.confirmImpl = async () => {
      framesAtConfirmation = panel.posted.length;
      return undefined;
    };
    panel.sendIntent({ kind: 'submit' }, 'cancel-submit');
    await vi.waitFor(() => {
      expect(vscodeMock.warning).toHaveLength(1);
      const afterCancel = panel.posted.slice(framesAtConfirmation).filter((frame) => frame.type === 'render').at(-1);
      expect(afterCancel?.html).toContain('data-busy="0"');
    });

    const confirmation = vscodeMock.warning[0] ?? '';
    expect(confirmation).toContain('包含 1 项筛选后不可见的已选项');
    expect(confirmation.includes(strings.panel.reviewMissingNote)).toBe(hasMissing);
    const writes = vi.mocked(runOrThrow).mock.calls.filter(([, args]) =>
      ['delete', 'add', 'commit'].includes(args[0] ?? ''));
    expect(writes).toEqual([]);
  });

  it('纯属性变更：面板展示属性修改徽标并作为提交目标', async () => {
    vi.mocked(runStatus).mockResolvedValue({
      targetPath: '.',
      entries: [{ path: '.', wcStatus: 'normal', props: 'modified', changelist: null }],
      externals: [],
    });
    const panel = await openPanelAndWait(wcRoot, '工作副本根');
    const html = String([...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('工作副本根'))?.html);
    expect(html).toContain(strings.commit.propModified);
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '属性', inputRevision: 1 }, 'in-1');
    panel.sendIntent({ kind: 'submit' }, 'sub-1');
    await vi.waitFor(() => expect(commitCalls().length).toBeGreaterThan(0));
    expect((commitCalls()[0]?.[1] ?? []).slice(6)).toContain('.');
    expect(vscodeMock.warning).toEqual([]);
  });

  it.each([true, false])('提交失败：显示错误横幅，按 showOutputOnError=%s 显示日志', async (enabled) => {
    vscodeMock.config.showOutputOnError = enabled;
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    vi.mocked(runOrThrow).mockRejectedValueOnce(
      new SvnError({ message: 'svn: E170001: 认证失败', command: ['commit'], code: 'E170001' }),
    );
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '会失败', inputRevision: 1 }, 'in-1');
    panel.sendIntent({ kind: 'submit' }, 'sub-1');
    await vi.waitFor(() => {
      const failed = [...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('提交失败'));
      expect(failed).toBeDefined();
    });
    expect(vscodeMock.errorMessages.some((m) => m.includes('E170001'))).toBe(true);
    const channel = getOutputChannel('commit') as unknown as { shows: boolean[] };
    expect(channel.shows).toEqual(enabled ? [true] : []);
    expect(vscodeMock.outputChannels.flatMap((output) => output.shows)).toEqual(enabled ? [true] : []);
  });

  it('行内差异：openDiff 意图走 BASE 读取并打开 vscode.diff', async () => {
    vi.mocked(runOrThrow).mockImplementation(async (_svn, args) => {
      if (args[0] === 'cat') {
        return { stdout: 'base content\n', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    panel.sendIntent({ kind: 'openDiff', itemId: 'a.txt' }, 'diff-1');
    await vi.waitFor(() => {
      expect(vscodeMock.executedCommands.some(([command]) => command === 'vscode.diff')).toBe(true);
    });
  });

  it.each([true, false])('面板目录删除按工作副本清单核对，XML 完整=%s', async (complete) => {
    mkdirSync(join(wcRoot, 'tree'));
    vi.mocked(runStatus).mockResolvedValue({
      targetPath: '.', externals: [],
      entries: [{ path: 'tree', wcStatus: 'normal', props: 'modified', changelist: null }],
    });
    const panel = await openPanelAndWait(wcRoot, 'data-row-id="tree"');
    const files = Array.from({ length: 200 }, (_, i) => 'tree/file' + i);
    const xml = '<info><entry kind="dir" path="tree" revision="1"/>' +
      files.map((path, i) => `<entry kind="file" path="${path}" revision="${i < 97 ? 1 : 2}"/>`).join('');
    vi.mocked(runOrThrow).mockResolvedValueOnce({ stdout: xml + (complete ? '</info>' : ''), stderr: '', exitCode: 0 });
    vscodeMock.quickPickChoice = strings.panel.actDelete;
    vscodeMock.confirmResult = '查看清单并返回';
    panel.sendIntent({ kind: 'rowMore', itemId: 'tree' }, 'delete-tree');
    if (complete) {
      await vi.waitFor(() => expect(vscodeMock.warning[0]).toContain('200 个文件'));
      expect(channelLines().join('\n').split('\n').filter((line) => line.startsWith('· ')))
        .toEqual(files.map((path) => '· ' + path));
    } else {
      await vi.waitFor(() => expect(panel.posted.some((m) => String(m.html).includes('已停止删除'))).toBe(true));
      expect(vscodeMock.warning).toHaveLength(0);
    }
    expect(vi.mocked(runOrThrow).mock.calls.map(([, args]) => args)).toEqual([['info', '--xml', '-R', '--', 'tree']]);
  });

  it('行内还原：rowMore → 还原 → 范围确认后 svn revert 并刷新', async () => {
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    vscodeMock.quickPickChoice = strings.panel.actRevert;
    vscodeMock.confirmResult = strings.commit.continueButton;
    panel.sendIntent({ kind: 'rowMore', itemId: 'a.txt' }, 'more-1');
    await vi.waitFor(() => {
      expect(vi.mocked(runOrThrow).mock.calls.some(([, args]) => args[0] === 'revert')).toBe(true);
    });
    const revertCall = vi.mocked(runOrThrow).mock.calls.find(([, args]) => args[0] === 'revert');
    expect(revertCall?.[1]).toEqual(['revert', '--', 'a.txt']);
  });

  it('行内操作中途切换目标：迟到重读被守卫放弃，不写入新会话（目标隔离）', async () => {
    // 行内操作进行中面板不置 busy、可被切换目标：操作开始时捕获会话与
    // 目标，完成后核对；已切换则放弃重读，避免旧目标数据覆盖新目标。
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    let releaseRevert!: (value: { stdout: string; stderr: string; exitCode: number }) => void;
    vi.mocked(runOrThrow).mockImplementationOnce(
      () => new Promise((resolve) => { releaseRevert = resolve; }),
    );
    vscodeMock.quickPickChoice = strings.panel.actRevert;
    vscodeMock.confirmResult = strings.commit.continueButton;
    panel.sendIntent({ kind: 'rowMore', itemId: 'a.txt' }, 'more-race');
    await vi.waitFor(() => {
      expect(vi.mocked(runOrThrow).mock.calls.some(([, args]) => args[0] === 'revert')).toBe(true);
    });

    // 操作挂起期间切换到新目标（同副本不同子目录）。
    mkdirSync(join(wcRoot, 'sub-dir'));
    vi.mocked(runStatus).mockImplementation(async (_svn, target) =>
      String(target).includes('sub-dir')
        ? { targetPath: 'sub-dir', entries: [{ path: 'sub.txt', wcStatus: 'modified', props: 'none', changelist: null }], externals: [] }
        : { targetPath: '.', entries: [{ path: 'a.txt', wcStatus: 'modified', props: 'none', changelist: null }], externals: [] },
    );
    await commandCommit(makeUri(join(wcRoot, 'sub-dir')));
    await vi.waitFor(() => {
      const subRender = [...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('sub.txt'));
      expect(subRender).toBeDefined();
    });
    const postedAfterSwitch = panel.posted.length;
    const statusCallsAfterSwitch = vi.mocked(runStatus).mock.calls.length;

    // 释放挂起的 revert：会话已切换，迟到重读必须被放弃。
    releaseRevert({ stdout: '', stderr: '', exitCode: 0 });
    await new Promise((resolve) => setTimeout(resolve, 120));

    expect(vi.mocked(runStatus).mock.calls.length).toBe(statusCallsAfterSwitch);
    const lateRenders = panel.posted.slice(postedAfterSwitch).filter((m) => m.type === 'render');
    expect(lateRenders.some((m) => String(m.html ?? '').includes('data-row-id="a.txt"'))).toBe(false);
  });

  it('关闭面板：草稿有变化时先确认，取消不关闭', async () => {
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '草稿', inputRevision: 1 }, 'in-1');
    vscodeMock.confirmResult = undefined;
    panel.sendIntent({ kind: 'closePanel' }, 'close-1');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(panel.disposed).toBe(false);
    vscodeMock.confirmResult = strings.commit.continueButton;
    panel.sendIntent({ kind: 'closePanel' }, 'close-2');
    await vi.waitFor(() => expect(panel.disposed).toBe(true));
  });

  it('命令入口切换目标：说明草稿先确认，取消保留草稿，确认后以空说明加载新目标', async () => {
    // 真机缺陷复现（验收 5）：batch-a 输入说明后从资源管理器对另一目标
    // 执行提交，直接切换导致草稿静默丢失；修复后须先弹「放弃并切换」。
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '切换前草稿', inputRevision: 1 }, 'in-sw');
    await vi.waitFor(() => {
      expect(String(panel.posted.filter((m) => m.type === 'render').at(-1)?.html)).toContain('说明 5 字');
    });
    const sessionIdBefore = panel.lastSessionId();

    mkdirSync(join(wcRoot, 'sub-dir'));
    vi.mocked(runStatus).mockImplementation(async (_svn, target) =>
      String(target).includes('sub-dir')
        ? { targetPath: 'sub-dir', entries: [{ path: 'sub.txt', wcStatus: 'modified', props: 'none', changelist: null }], externals: [] }
        : { targetPath: '.', entries: [{ path: 'a.txt', wcStatus: 'modified', props: 'none', changelist: null }], externals: [] },
    );

    // 取消切换：会话不动，草稿仍在（无新目标渲染）。
    vscodeMock.confirmResult = undefined;
    await commandCommit(makeUri(join(wcRoot, 'sub-dir')));
    expect(vscodeMock.warning).toContain(strings.panel.switchDiscardTitle);
    expect(panel.lastSessionId()).toBe(sessionIdBefore);
    expect(String(panel.posted.filter((m) => m.type === 'render').at(-1)?.html)).toContain('切换前草稿');
    expect(String(panel.posted.filter((m) => m.type === 'render').at(-1)?.html)).not.toContain('sub.txt');

    // 确认切换：新会话渲染新目标，说明清零。
    vscodeMock.confirmResult = strings.panel.switchDiscardButton;
    await commandCommit(makeUri(join(wcRoot, 'sub-dir')));
    let subSessionId = '';
    await vi.waitFor(() => {
      const subRender = [...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('sub.txt'));
      expect(subRender).toBeDefined();
      expect(subRender?.sessionId).not.toBe(sessionIdBefore);
      expect(String(subRender?.html)).toContain('说明 0 字');
      subSessionId = String(subRender?.sessionId);
    });

    // 切回原目标按新会话加载（草稿已按用户确认放弃，不再恢复）。
    const postedBeforeBack = panel.posted.length;
    await commandCommit(makeUri(join(wcRoot, 'a.txt')));
    await vi.waitFor(() => {
      const backRender = [...panel.posted.slice(postedBeforeBack)].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('data-row-id="a.txt"'));
      expect(backRender).toBeDefined();
      expect(backRender?.sessionId).not.toBe(subSessionId);
      expect(String(backRender?.html)).toContain('说明 0 字');
      expect(String(backRender?.html)).not.toContain('切换前草稿');
    });
  });

  it('命令入口切换目标：无草稿变化不弹确认直接切换', async () => {
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    const sessionIdBefore = panel.lastSessionId();
    mkdirSync(join(wcRoot, 'sub-dir'));
    vi.mocked(runStatus).mockImplementation(async (_svn, target) =>
      String(target).includes('sub-dir')
        ? { targetPath: 'sub-dir', entries: [{ path: 'sub.txt', wcStatus: 'modified', props: 'none', changelist: null }], externals: [] }
        : { targetPath: '.', entries: [{ path: 'a.txt', wcStatus: 'modified', props: 'none', changelist: null }], externals: [] },
    );
    await commandCommit(makeUri(join(wcRoot, 'sub-dir')));
    await vi.waitFor(() => {
      const subRender = [...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('sub.txt'));
      expect(subRender?.sessionId).not.toBe(sessionIdBefore);
    });
    expect(vscodeMock.warning).not.toContain(strings.panel.switchDiscardTitle);
  });

  it('切换确认等待期间目标被另一命令切换：本次请求放弃，不覆盖新会话', async () => {
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '竞争草稿', inputRevision: 1 }, 'in-race');
    await vi.waitFor(() => {
      expect(String(panel.posted.filter((m) => m.type === 'render').at(-1)?.html)).toContain('竞争草稿');
    });

    mkdirSync(join(wcRoot, 'sub-dir'));
    mkdirSync(join(wcRoot, 'other-dir'));
    vi.mocked(runStatus).mockImplementation(async (_svn, target) => {
      if (String(target).includes('sub-dir')) {
        return { targetPath: 'sub-dir', entries: [{ path: 'sub.txt', wcStatus: 'modified', props: 'none', changelist: null }], externals: [] };
      }
      if (String(target).includes('other-dir')) {
        return { targetPath: 'other-dir', entries: [{ path: 'other.txt', wcStatus: 'modified', props: 'none', changelist: null }], externals: [] };
      }
      return { targetPath: '.', entries: [{ path: 'a.txt', wcStatus: 'modified', props: 'none', changelist: null }], externals: [] };
    });

    // 两个切换请求先后挂起在各自的草稿确认框上。
    const confirmResolvers: Array<(value: string | undefined) => void> = [];
    vscodeMock.confirmImpl = () => new Promise((resolve) => { confirmResolvers.push(resolve); });
    const first = commandCommit(makeUri(join(wcRoot, 'sub-dir')));
    await vi.waitFor(() => expect(confirmResolvers.length).toBe(1));
    const second = commandCommit(makeUri(join(wcRoot, 'other-dir')));
    await vi.waitFor(() => expect(confirmResolvers.length).toBe(2));

    // 第二个请求先确认：面板切换到 other-dir。
    confirmResolvers[1](strings.panel.switchDiscardButton);
    await second;
    await vi.waitFor(() => {
      expect([...panel.posted].reverse().some((m) => m.type === 'render' && String(m.html ?? '').includes('other.txt'))).toBe(true);
    });
    const sessionIdAfterSecond = panel.lastSessionId();

    // 第一个请求后确认：会话已被后来者切换，本次请求放弃。
    confirmResolvers[0](strings.panel.switchDiscardButton);
    await first;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(panel.lastSessionId()).toBe(sessionIdAfterSecond);
    expect([...panel.posted].some((m) => m.type === 'render' && String(m.html ?? '').includes('sub.txt'))).toBe(false);
  });
});

describe('P1 提交面板 结果未知与核实', () => {
  it('进程级失败进入 unknown：写意图冻结，核实后解锁', async () => {
    vi.mocked(runStatus).mockResolvedValue({
      targetPath: '.',
      entries: [{ path: 'a.txt', wcStatus: 'modified', props: 'none', changelist: null }],
      externals: [],
    });
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    // 提交超时（进程级失败，无法证明服务端未接受）。
    vi.mocked(runOrThrow).mockImplementation(async (_svn, args) => {
      if (args[0] === 'commit') {
        throw new SvnError({ message: 'svn commit 超时', command: args, code: 'TIMEOUT' });
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '会超时', inputRevision: 1 }, 'in-u1');
    panel.sendIntent({ kind: 'submit' }, 'sub-u1');
    await vi.waitFor(() => {
      const unknownRender = [...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('提交结果未知'));
      expect(unknownRender).toBeDefined();
    });
    // unknown 期间全部写控件禁用（含目录聚合/折叠与提交）。
    const locked = String([...panel.posted].reverse().find((m) => m.type === 'render')?.html);
    expect(locked).toMatch(/data-intent="submit"[^>]*disabled/);
    // 写意图（勾选/筛选）被拒：reducer/host 双防线。
    panel.sendIntent({ kind: 'toggleRow', rowId: 'a.txt', selected: false }, 't-u1');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const afterToggle = String([...panel.posted].reverse().find((m) => m.type === 'render')?.html);
    expect(afterToggle).toMatch(/data-row-id="a\.txt"[^>]*checked/);

    // 核实：本地仍有修改 + 远端 HEAD 未前进 → 判定未提交，解锁允许重试。
    // 走视图真实按钮路径（横幅按钮统一发送 bannerAction），而非直接发内部
    // resolveUnknown：写锁豁免须按 actionId 放行，否则按钮只会被宿主拒绝。
    const rejectedBefore = panel.posted.filter(
      (m) => m.type === 'toast' && String(m.message ?? '').includes('已忽略重复请求'),
    ).length;
    panel.sendIntent({ kind: 'bannerAction', bannerId: 'unknown', actionId: 'resolveUnknown' }, 'verify-u1');
    await vi.waitFor(() => {
      const toast = [...panel.posted].reverse().find((m) => m.type === 'toast' && String(m.message ?? '').includes('已核实未提交'));
      expect(toast).toBeDefined();
    });
    const rejectedAfter = panel.posted.filter(
      (m) => m.type === 'toast' && String(m.message ?? '').includes('已忽略重复请求'),
    ).length;
    expect(rejectedAfter).toBe(rejectedBefore);
    // 解锁后提交按钮恢复可用（仍有选择）。
    const resumed = String([...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('a.txt'))?.html);
    expect(resumed).not.toMatch(/data-intent="submit"[^>]*disabled/);
  });

  it('核实本地已干净 → 确认已提交并展示成功卡片，不重复提交', async () => {
    vi.mocked(runStatus).mockResolvedValue({
      targetPath: '.',
      entries: [{ path: 'a.txt', wcStatus: 'modified', props: 'none', changelist: null }],
      externals: [],
    });
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    vi.mocked(runOrThrow).mockImplementation(async (_svn, args) => {
      if (args[0] === 'commit') {
        throw new SvnError({ message: 'svn commit 超时', command: args, code: 'TIMEOUT' });
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '超时后核实', inputRevision: 1 }, 'in-u2');
    panel.sendIntent({ kind: 'submit' }, 'sub-u2');
    await vi.waitFor(() => {
      expect([...panel.posted].reverse().some((m) => m.type === 'render' && String(m.html ?? '').includes('提交结果未知'))).toBe(true);
    });
    // 核实时本地已干净（提交实际成功）。
    vi.mocked(runStatus).mockResolvedValue({ targetPath: '.', entries: [] , externals: [] });
    panel.sendIntent({ kind: 'resolveUnknown' }, 'verify-u2');
    await vi.waitFor(() => {
      const toast = [...panel.posted].reverse().find((m) => m.type === 'toast' && String(m.message ?? '').includes('已核实提交成功'));
      expect(toast).toBeDefined();
    });
    const commitCallsForUnknown = vi.mocked(runOrThrow).mock.calls.filter(([, args]) => args[0] === 'commit');
    expect(commitCallsForUnknown.length).toBe(1);
  });
});

describe('P1 提交面板 部分成功与刷新失败', () => {
  it('拆批部分成功：记录每批 revision，重试不被自身记录阻塞', async () => {
    // 120 项拆两批：第一批成功、第二批失败 → 部分成功，操作登记释放。
    const entries = Array.from({ length: 120 }, (_, i) => ({
      path: `f${String(i).padStart(3, '0')}.txt`,
      wcStatus: 'modified',
      props: 'none',
      changelist: null,
    }));
    vi.mocked(runStatus).mockResolvedValue({ targetPath: '.', entries, externals: [] });
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'f119.txt');
    let commitCount = 0;
    vi.mocked(runOrThrow).mockImplementation(async (_svn, args) => {
      if (args[0] === 'commit') {
        commitCount += 1;
        if (commitCount === 1) {
          return { stdout: 'Committed revision 11.', stderr: '', exitCode: 0 };
        }
        throw new SvnError({ message: 'svn: E160028: pre-commit hook failed', command: args, code: 'E160028' });
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '拆批', inputRevision: 1 }, 'in-p1');
    panel.sendIntent({ kind: 'submit' }, 'sub-p1');
    await vi.waitFor(() => {
      const partialRender = [...panel.posted].reverse().find(
        (m) => m.type === 'render' && String(m.html ?? '').includes('部分成功'),
      );
      expect(partialRender).toBeDefined();
    });
    // 部分成功横幅含第一批 revision。
    const partialHtml = String([...panel.posted].reverse().find((m) => m.type === 'render')?.html);
    expect(partialHtml).toContain('r11');

    // 重试不被自身操作记录阻塞：修复失败注入后再次提交成功（第二批走通）。
    vi.mocked(runOrThrow).mockImplementation(async (_svn, args) => {
      if (args[0] === 'commit') {
        return { stdout: 'Committed revision 12.', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    const commitsBeforeRetry = commitCalls().length;
    panel.sendIntent({ kind: 'submit' }, 'sub-p2');
    await vi.waitFor(() => {
      expect(commitCalls().length).toBeGreaterThan(commitsBeforeRetry);
    });
    await vi.waitFor(() => {
      const ok = [...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('success-card'));
      expect(ok).toBeDefined();
    });
  });

  it('提交成功后刷新失败：进入 stale，明确已提交并要求重读，不盲目重提', async () => {
    vi.mocked(runStatus).mockResolvedValue({
      targetPath: '.',
      entries: [{ path: 'a.txt', wcStatus: 'modified', props: 'none', changelist: null }],
      externals: [],
    });
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    let statusCalls = 0;
    vi.mocked(runStatus).mockImplementation(async () => {
      statusCalls += 1;
      // 提交前重读（第 1 次）成功；提交后刷新（第 2 次）失败 → stale。
      if (statusCalls <= 1) {
        return { targetPath: '.', entries: [{ path: 'a.txt', wcStatus: 'modified', props: 'none', changelist: null }] , externals: [] };
      }
      throw new SvnError({ message: 'svn: E155004: 工作副本已锁定', command: ['status'], code: 'E155004' });
    });
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '会 stale', inputRevision: 1 }, 'in-s1');
    panel.sendIntent({ kind: 'submit' }, 'sub-s1');
    await vi.waitFor(() => {
      const staleRender = [...panel.posted].reverse().find(
        (m) => m.type === 'render' && String(m.html ?? '').includes('提交成功，刷新失败'),
      );
      expect(staleRender).toBeDefined();
    });
    // stale 期间提交按钮禁用（重读后才能再次提交）。
    const staleHtml = String([...panel.posted].reverse().find((m) => m.type === 'render')?.html);
    expect(staleHtml.match(/data-intent="submit"[^>]*>/)?.[0] ?? 'missing').toMatch(/disabled/);
    expect(vscodeMock.information.some((m) => m.includes('提交成功'))).toBe(true);
  });

  it('第二批结果未知：第一批 revision 已记录，进入 unknown 冻结写意图', async () => {
    const entries = Array.from({ length: 120 }, (_, i) => ({
      path: `f${String(i).padStart(3, '0')}.txt`,
      wcStatus: 'modified',
      props: 'none',
      changelist: null,
    }));
    vi.mocked(runStatus).mockResolvedValue({ targetPath: '.', entries, externals: [] });
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'f119.txt');
    let commitCount = 0;
    vi.mocked(runOrThrow).mockImplementation(async (_svn, args) => {
      if (args[0] === 'commit') {
        commitCount += 1;
        if (commitCount === 1) {
          return { stdout: 'Committed revision 21.', stderr: '', exitCode: 0 };
        }
        throw new SvnError({ message: 'svn commit 超时', command: args, code: 'TIMEOUT' });
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '第二批超时', inputRevision: 1 }, 'in-u3');
    panel.sendIntent({ kind: 'submit' }, 'sub-u3');
    await vi.waitFor(() => {
      const unknownRender = [...panel.posted].reverse().find(
        (m) => m.type === 'render' && String(m.html ?? '').includes('提交结果未知'),
      );
      expect(unknownRender).toBeDefined();
    });
    // 第一批已成功的 revision 在结果中可见（partial + unknown 并存）。
    const unknownHtml = String([...panel.posted].reverse().find((m) => m.type === 'render')?.html);
    expect(unknownHtml).toContain('r21');
    expect(unknownHtml).toMatch(/data-intent="submit"[^>]*disabled/);
  });
});

describe('P1 提交面板 enrichMetas 磁盘枚举口径', () => {
  it('子项 lstat 失败保留 file 兜底且不阻塞面板', async () => {
    const childPath = join(wcRoot, 'udir', 'stale-dir');
    mkdirSync(childPath, { recursive: true });
    fsPromisesProbe.failLstatPath = childPath;
    try {
      vi.mocked(runStatus).mockResolvedValue({
        targetPath: '.',
        entries: [
          { path: 'a.txt', wcStatus: 'modified', props: 'none', changelist: null },
          { path: 'udir', wcStatus: 'unversioned', props: 'none', changelist: null },
        ],
        externals: [],
      });
      const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'udir/stale-dir');
      const html = String([...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('udir/stale-dir'))?.html);
      expect(html.match(/<div class="row" data-row-id="udir\/stale-dir"/g)).toHaveLength(1);
      // 只截取子项行：目录子项会有“待添加目录”，lstat 失败退回 file 则没有该徽标。
      const rowStart = html.indexOf('<div class="row" data-row-id="udir/stale-dir"');
      const rowEnd = html.indexOf('<div class="row"', rowStart + 1);
      const childRow = html.slice(rowStart, rowEnd === -1 ? undefined : rowEnd);
      expect(childRow).not.toContain(strings.panel.badgeDirToAdd);
    } finally {
      fsPromisesProbe.failLstatPath = undefined;
    }
  });

  it('status 已含未版本控制目录子项时不重复收录', async () => {
    mkdirSync(join(wcRoot, 'udir'), { recursive: true });
    writeFileSync(join(wcRoot, 'udir', 'child.txt'), 'x');
    vi.mocked(runStatus).mockResolvedValue({
      targetPath: '.',
      entries: [
        { path: 'a.txt', wcStatus: 'modified', props: 'none', changelist: null },
        { path: 'udir', wcStatus: 'unversioned', props: 'none', changelist: null },
        { path: 'udir/child.txt', wcStatus: 'unversioned', props: 'none', changelist: null },
      ],
      externals: [],
    });
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'udir/child.txt');
    const html = String([...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('udir/child.txt'))?.html);
    expect(html.match(/<div class="row" data-row-id="udir\/child\.txt"/g)).toHaveLength(1);
  });
});

describe('P1 提交面板 枚举上限与结果保留', () => {
  it('未版本控制子项枚举超过防御上限：出现截断提示横幅，超限子项不进面板', async () => {
    mkdirSync(join(wcRoot, 'bigdir'), { recursive: true });
    for (let i = 0; i < 501; i += 1) {
      writeFileSync(join(wcRoot, 'bigdir', `f${String(i).padStart(3, '0')}.txt`), 'x');
    }
    vi.mocked(runStatus).mockResolvedValue({
      targetPath: '.',
      entries: [
        { path: 'a.txt', wcStatus: 'modified', props: 'none', changelist: null },
        { path: 'bigdir', wcStatus: 'unversioned', props: 'none', changelist: null },
      ],
      externals: [],
    });
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    // M7 3C-1 单组切片：默认只渲染前 200 条叶子，截断横幅照常。
    const latest = (): string => String([...panel.posted].reverse().find((m) => m.type === 'render')?.html ?? '');
    expect(latest()).toContain('未版本控制子项枚举已达上限 500');
    expect(latest()).not.toContain('f500.txt');
    // 展开整组后前 500 个子项可见（f000–f499），第 501 个仍被枚举上限截断。
    panel.sendIntent({ kind: 'showAllGroup', groupId: 'unversioned' }, 'all-big');
    await vi.waitFor(() => expect(latest()).toContain('f499.txt'));
    expect(latest()).toContain('f000.txt');
    expect(latest()).not.toContain('f500.txt');
  });

  it('提交成功卡片显示后同目标 reveal 重读：成功卡片保留', async () => {
    vi.mocked(runOrThrow).mockResolvedValue({ stdout: 'Committed revision 5.\n', stderr: '', exitCode: 0 });
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '保留卡片', inputRevision: 1 }, 'in-keep');
    panel.sendIntent({ kind: 'submit' }, 'sub-keep');
    await vi.waitFor(() => {
      const ok = [...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('success-card'));
      expect(ok).toBeDefined();
    });
    // 同目标再次执行「提交」命令：reveal 并重读状态，成功卡片不得丢失。
    await commandCommit(makeUri(join(wcRoot, 'a.txt')));
    await vi.waitFor(() => {
      const latest = String([...panel.posted].reverse().find((m) => m.type === 'render')?.html);
      expect(latest).toContain('success-card');
      expect(latest).toContain('r5');
    });
  });

  it('部分成功+结果未知后核实已提交：成功卡片只列操作记录中已确认的批次路径', async () => {
    const entries = Array.from({ length: 120 }, (_, i) => ({
      path: `f${String(i).padStart(3, '0')}.txt`,
      wcStatus: 'modified',
      props: 'none',
      changelist: null,
    }));
    vi.mocked(runStatus).mockResolvedValue({ targetPath: '.', entries, externals: [] });
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'f119.txt');
    let commitCount = 0;
    vi.mocked(runOrThrow).mockImplementation(async (_svn, args) => {
      if (args[0] === 'commit') {
        commitCount += 1;
        if (commitCount === 1) {
          return { stdout: 'Committed revision 31.', stderr: '', exitCode: 0 };
        }
        throw new SvnError({ message: 'svn commit 超时', command: args, code: 'TIMEOUT' });
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '部分成功后核实', inputRevision: 1 }, 'in-pu');
    panel.sendIntent({ kind: 'submit' }, 'sub-pu');
    await vi.waitFor(() => {
      const unknownRender = [...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('提交结果未知'));
      expect(unknownRender).toBeDefined();
    });
    // 核实时本地显式路径全部干净（第二批可能实际未提交而被人工还原）。
    vi.mocked(runStatus).mockResolvedValue({ targetPath: '.', entries: [], externals: [] });
    panel.sendIntent({ kind: 'resolveUnknown' }, 'verify-pu');
    await vi.waitFor(() => {
      const toast = [...panel.posted].reverse().find((m) => m.type === 'toast' && String(m.message ?? '').includes('已核实提交成功'));
      expect(toast).toBeDefined();
    });
    const verifiedHtml = String([...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('success-card'))?.html);
    // 已提交集合 = 记录中逐批确认的第一批 100 项（f000–f099），不含第二批。
    expect(verifiedHtml).toContain('已提交 100 项');
    expect(verifiedHtml).toContain('r31');
    expect(verifiedHtml).not.toContain('已提交 120 项');
    expect(verifiedHtml).not.toContain('f119.txt');
  });
});

describe('P1 提交面板 行内操作与会话销毁', () => {
  it('行内还原确认框挂起期间面板被 dispose：不抛异常，已确认的还原仍执行', async () => {
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    let releaseConfirm!: (value: string | undefined) => void;
    vscodeMock.confirmImpl = () => new Promise((resolve) => { releaseConfirm = resolve; });
    vscodeMock.quickPickChoice = strings.panel.actRevert;
    panel.sendIntent({ kind: 'rowMore', itemId: 'a.txt' }, 'more-dispose');
    // 等确认框挂起（还原确认已弹出，流程停在 await 上）。
    await vi.waitFor(() => expect(vscodeMock.warning.length).toBeGreaterThan(0));
    panel.dispose();
    releaseConfirm(strings.commit.continueButton);
    // 会话已销毁也不得在登记处抛 TypeError：已确认的还原照常执行并结束登记。
    await vi.waitFor(() => {
      expect(vi.mocked(runOrThrow).mock.calls.some(([, args]) => args[0] === 'revert')).toBe(true);
    });
  });
});

describe('P1 提交面板 收口解码', () => {
  it('propget 解码全失败：svnCli 收口在提交频道出现「编码回退失败」标注（无面板旁路解码）', async () => {
    const lab = mkdtempSync(join(tmpdir(), 'svn-anywhere-decode-'));
    try {
      // 假 svn：propget 输出无法被 UTF-8/gbk/gb2312/big5 严格解码的字节序列。
      // 面板读 svn:ignore 走 svnCli 收口（run），解码与宽松兜底标注都发生在
      // 收口处，面板文件不做任何旁路解码。
      const fakeSvn = join(lab, 'svn-fake.sh');
      writeFileSync(fakeSvn, [
        '#!/bin/sh',
        "printf '\\303(\\303(\\n'",
        '',
      ].join('\n'), { mode: 0o755 });
      vscodeMock.config = { svnPath: fakeSvn };
      mkdirSync(join(wcRoot, 'udir'), { recursive: true });
      vi.mocked(runStatus).mockResolvedValue({
        targetPath: '.',
        entries: [
          { path: 'a.txt', wcStatus: 'modified', props: 'none', changelist: null },
          { path: 'udir', wcStatus: 'unversioned', props: 'none', changelist: null },
        ],
        externals: [],
      });
      await openPanelAndWait(join(wcRoot, 'a.txt'), 'udir');
      const lines = channelLines().join('\n');
      expect(lines).toContain('编码回退失败');
      expect(lines).toContain('已按 UTF-8 宽松解码');
    } finally {
      rmSync(lab, { recursive: true, force: true });
    }
  });
});

describe('P1 提交面板 enrichMetas 异步化竞态守卫', () => {
  /** 假 svn：propget 时累加计数文件并挂起 0.8 秒（其余命令立即成功）。 */
  function writeSlowPropgetSvn(lab: string): string {
    const fakeSvn = join(lab, 'svn-fake.sh');
    const counter = join(lab, 'propget-count');
    writeFileSync(fakeSvn, [
      '#!/bin/sh',
      'if [ "$1" = "propget" ]; then',
      `  n=$(cat "${counter}" 2>/dev/null || echo 0)`,
      '  n=$((n+1))',
      `  echo "$n" > "${counter}"`,
      '  sleep 0.8',
      'fi',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 });
    return fakeSvn;
  }

  function propgetCount(lab: string): number {
    const counter = join(lab, 'propget-count');
    try {
      return Number.parseInt(readFileSync(counter, 'utf8').trim() || '0', 10) || 0;
    } catch {
      return 0;
    }
  }

  /** 第二个工作副本（独立根，切换目标/重开面板时落到不同会话）。 */
  function makeSecondWc(): string {
    const wcRoot2 = realpathSync(mkdtempSync(join(tmpdir(), 'svn-anywhere-commitflow-')));
    mkdirSync(join(wcRoot2, '.svn'), { recursive: true });
    writeFileSync(join(wcRoot2, '.svn', 'wc.db'), 'fake');
    writeFileSync(join(wcRoot2, 'b.txt'), 'x');
    return wcRoot2;
  }

  const unversionedEntries = [
    { path: 'a.txt', wcStatus: 'modified', props: 'none', changelist: null },
    { path: 'udir', wcStatus: 'unversioned', props: 'none', changelist: null },
  ];

  it('loadSession 的 enrichMetas 挂起期间销毁面板并重开新目标：旧加载恢复后不污染新会话', async () => {
    const lab = mkdtempSync(join(tmpdir(), 'svn-anywhere-race-'));
    const wcRoot2 = makeSecondWc();
    try {
      vscodeMock.config = { svnPath: writeSlowPropgetSvn(lab) };
      mkdirSync(join(wcRoot, 'udir'), { recursive: true });
      vi.mocked(runStatus)
        .mockResolvedValueOnce({ targetPath: '.', entries: unversionedEntries, externals: [] })
        .mockResolvedValue({
          targetPath: '.',
          entries: [{ path: 'b.txt', wcStatus: 'modified', props: 'none', changelist: null }],
          externals: [],
        });
      // 打开面板 A（不等待完成）：loadSession 在 udir 的 propget 上挂起。
      void commandCommit(makeUri(join(wcRoot, 'a.txt')));
      await vi.waitFor(() => {
        expect(vscodeMock.panels.length).toBeGreaterThan(0);
      });
      const panelA = lastPanel();
      // 等第一次 propget 已发出（挂起中）再销毁面板，避免 dispose 早于挂起点。
      await vi.waitFor(() => {
        expect(propgetCount(lab)).toBeGreaterThanOrEqual(1);
      });
      panelA.dispose();
      // 重开新目标：新会话 B 建立（wcRoot2/b.txt 就绪）。
      await commandCommit(makeUri(join(wcRoot2, 'b.txt')));
      const panelB = lastPanel();
      expect(panelB).not.toBe(panelA);
      await vi.waitFor(() => {
        const ready = [...panelB.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('b.txt'));
        expect(ready).toBeDefined();
      });
      // 等 A 的 propget（0.8 秒）结束恢复：旧目标的迟到数据不得写进新会话或向新面板推帧。
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const staleRender = [...panelB.posted].find((m) => m.type === 'render' && String(m.html ?? '').includes('a.txt'));
      expect(staleRender).toBeUndefined();
      const latest = String([...panelB.posted].reverse().find((m) => m.type === 'render')?.html);
      expect(latest).toContain('b.txt');
    } finally {
      rmSync(wcRoot2, { recursive: true, force: true });
      rmSync(lab, { recursive: true, force: true });
    }
  });

  it('提交前重读的 enrichMetas 挂起期间销毁面板并重开：旧提交流程恢复后不写新会话、不发起提交', async () => {
    const lab = mkdtempSync(join(tmpdir(), 'svn-anywhere-race-'));
    const wcRoot2 = makeSecondWc();
    try {
      vscodeMock.config = { svnPath: writeSlowPropgetSvn(lab), remoteCheckBeforeCommit: false };
      mkdirSync(join(wcRoot, 'udir'), { recursive: true });
      vi.mocked(runStatus)
        .mockResolvedValueOnce({ targetPath: '.', entries: unversionedEntries, externals: [] })
        .mockResolvedValueOnce({ targetPath: '.', entries: unversionedEntries, externals: [] })
        .mockResolvedValue({
          targetPath: '.',
          entries: [{ path: 'b.txt', wcStatus: 'modified', props: 'none', changelist: null }],
          externals: [],
        });
      // 打开面板 A 并等就绪（第一次 propget 挂起计入计数）。
      const panelA = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
      panelA.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '竞态守卫', inputRevision: 1 }, 'in-race');
      panelA.sendIntent({ kind: 'submit' }, 'sub-race');
      // 等提交前重读后的第二次 propget 已发出（performCommit 挂起中）。
      await vi.waitFor(() => {
        expect(propgetCount(lab)).toBeGreaterThanOrEqual(2);
      });
      panelA.dispose();
      // 销毁后重开新目标：新会话 B 建立（wcRoot2/b.txt 就绪）。
      await commandCommit(makeUri(join(wcRoot2, 'b.txt')));
      const panelB = lastPanel();
      expect(panelB).not.toBe(panelA);
      await vi.waitFor(() => {
        const ready = [...panelB.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('b.txt'));
        expect(ready).toBeDefined();
      });
      // 等挂起的 propget（0.8 秒）结束恢复：旧会话的提交流程不得写新会话、
      // 不得向新面板推旧目标帧、也不得继续发起 svn commit。
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const staleRender = [...panelB.posted].find((m) => m.type === 'render' && String(m.html ?? '').includes('a.txt'));
      expect(staleRender).toBeUndefined();
      const latest = String([...panelB.posted].reverse().find((m) => m.type === 'render')?.html);
      expect(latest).toContain('b.txt');
      expect(commitCalls().length).toBe(0);
    } finally {
      rmSync(wcRoot2, { recursive: true, force: true });
      rmSync(lab, { recursive: true, force: true });
    }
  });
});

describe('P1 提交面板 操作登记序列化', () => {
  it('多目标会话的操作登记 targetRelPath 用 JSON 数组（路径含逗号无歧义）', async () => {
    writeFileSync(join(wcRoot, 'b.txt'), 'x');
    writeFileSync(join(wcRoot, 'c,d.txt'), 'x');
    vi.mocked(runStatus).mockResolvedValue({
      targetPath: '.',
      entries: [
        { path: 'b.txt', wcStatus: 'modified', props: 'none', changelist: null },
        { path: 'c,d.txt', wcStatus: 'modified', props: 'none', changelist: null },
      ],
      externals: [],
    });
    const saved: OperationRecord[] = [];
    const registry = new OperationRegistry({
      load: () => [],
      save: (record) => { saved.push(record); },
      remove: () => undefined,
    });
    setOperationRegistryForTest(registry);
    await commandCommit(
      makeUri(join(wcRoot, 'b.txt')),
      [makeUri(join(wcRoot, 'b.txt')), makeUri(join(wcRoot, 'c,d.txt'))],
    );
    const panel = lastPanel();
    await vi.waitFor(() => {
      const dataRender = [...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('c,d.txt'));
      expect(dataRender).toBeDefined();
    });
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '登记序列化', inputRevision: 1 }, 'in-json');
    panel.sendIntent({ kind: 'submit' }, 'sub-json');
    await vi.waitFor(() => expect(commitCalls().length).toBeGreaterThan(0));
    // 提交登记：多目标整体为 JSON 数组字符串，含逗号路径不产生拼接歧义。
    expect(saved[0]?.targetRelPath).toBe(JSON.stringify(['b.txt', 'c,d.txt']));
    expect(saved[0]?.targetRelPath).not.toBe('b.txt,c,d.txt');
  });
});

describe('P1 提交面板 原生关闭收口（任务流程与面板生命周期解耦）', () => {
  /** 挂起中的提交进程句柄：resolve=服务端回包，reject=进程级失败/服务端拒绝。 */
  interface HeldCommit {
    resolve(value: { stdout: string; stderr: string; exitCode: number }): void;
    reject(err: unknown): void;
  }

  function holdCommit(): HeldCommit {
    const held = {} as HeldCommit;
    vi.mocked(runOrThrow).mockImplementationOnce(
      () => new Promise((resolve, reject) => {
        held.resolve = resolve;
        held.reject = reject;
      }),
    );
    return held;
  }

  /** 命令结束后记录不得残留在在途相位（prepared/committing——悬挂即永久 busy）。 */
  function assertNoInflightResidue(): void {
    const pending = getOperationRegistry().pendingForWcRoot(wcRoot);
    expect(pending.some((record) => record.phase === 'prepared' || record.phase === 'committing')).toBe(false);
  }

  it('结局①成功：commit 在途时原生关闭面板，命令结束后登记释放、同副本 begin 不被拒', async () => {
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    const held = holdCommit();
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '关闭中提交', inputRevision: 1 }, 'in-d1');
    panel.sendIntent({ kind: 'submit' }, 'sub-d1');
    await vi.waitFor(() => expect(commitCalls().length).toBeGreaterThan(0));
    // 提交占用窗口内原生关闭（onPanelDispose 置空模块级句柄），流程不得中断。
    panel.dispose();
    held.resolve({ stdout: 'Committed revision 5.\n', stderr: '', exitCode: 0 });

    const registry = getOperationRegistry();
    await vi.waitFor(() => expect(registry.hasRunning(wcRoot)).toBe(false));
    assertNoInflightResidue();
    const again = await registry.begin({ wcRoot, targetRelPath: '.', nodeKind: 'dir', kind: 'commit' });
    expect(again.ok).toBe(true);
    if (again.ok) {
      await registry.finish(again.operationId);
    }
  });

  it('结局②服务端拒绝：commit 在途时原生关闭面板，failed-unconfirmed 后随即 finish、begin 不被拒', async () => {
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    const held = holdCommit();
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '会被拒绝', inputRevision: 1 }, 'in-d2');
    panel.sendIntent({ kind: 'submit' }, 'sub-d2');
    await vi.waitFor(() => expect(commitCalls().length).toBeGreaterThan(0));
    panel.dispose();
    held.reject(new SvnError({ message: 'svn: E160028: out of date', command: ['commit'], code: 'E160028' }));

    const registry = getOperationRegistry();
    await vi.waitFor(() => expect(registry.hasRunning(wcRoot)).toBe(false));
    assertNoInflightResidue();
    expect(registry.writeRestriction(wcRoot)).toBeUndefined();
    const again = await registry.begin({ wcRoot, targetRelPath: '.', nodeKind: 'dir', kind: 'commit' });
    expect(again.ok).toBe(true);
    if (again.ok) {
      await registry.finish(again.operationId);
    }
  });

  it('结局③超时：commit 在途时原生关闭面板，记录转 unknown（hasRunning=false/writeLocked），核实「未提交」后恢复', async () => {
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    const held = holdCommit();
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '会超时', inputRevision: 1 }, 'in-d3');
    panel.sendIntent({ kind: 'submit' }, 'sub-d3');
    await vi.waitFor(() => expect(commitCalls().length).toBeGreaterThan(0));
    panel.dispose();
    held.reject(new SvnError({ message: 'svn commit 超时', command: ['commit'], code: 'TIMEOUT' }));

    const registry = getOperationRegistry();
    // 结果未知：运行登记清除、写限制保留（P4 busy=false/writeLocked=true 属预期）。
    await vi.waitFor(() => expect(registry.hasRunning(wcRoot)).toBe(false));
    assertNoInflightResidue();
    expect(registry.writeRestriction(wcRoot)?.phase).toBe('unknown');
    // 同副本 begin 被 unknown 冻结拦截（不是永久 busy——有核实出口）。
    const frozen = await registry.begin({ wcRoot, targetRelPath: '.', nodeKind: 'dir', kind: 'commit' });
    expect(frozen.ok).toBe(false);

    // 重开面板进入 unknown 会话，核实「未提交」（本地仍脏 + 远端无变化）后解锁。
    const reopened = await openPanelAndWait(join(wcRoot, 'a.txt'), '提交结果未知');
    reopened.sendIntent({ kind: 'resolveUnknown' }, 'verify-d3');
    await vi.waitFor(() => {
      const toast = [...reopened.posted].reverse().find((m) => m.type === 'toast' && String(m.message ?? '').includes('已核实未提交'));
      expect(toast).toBeDefined();
    });
    const after = await registry.begin({ wcRoot, targetRelPath: '.', nodeKind: 'dir', kind: 'commit' });
    expect(after.ok).toBe(true);
    if (after.ok) {
      await registry.finish(after.operationId);
    }
  });
});

describe('P1 提交面板 foreign 记录按 kind 分流', () => {
  /** 预置一条限制写的外部记录（kind 分流的数据源）。 */
  async function seedForeignRecord(kind: OperationKind, phase?: 'unknown'): Promise<void> {
    const registry = getOperationRegistry();
    const begun = await registry.begin({
      wcRoot,
      targetRelPath: '.',
      nodeKind: 'dir',
      kind,
      ...(kind === 'ignore'
        ? {
          property: {
            name: 'svn:ignore',
            originalExists: false,
            originalValue: [],
            pendingExists: true,
            pendingValue: ['*.log'],
          },
        }
        : {}),
    });
    expect(begun.ok).toBe(true);
    if (begun.ok && phase) {
      await registry.markPhase(begun.operationId, phase);
    }
  }

  const cases: Array<{ kind: OperationKind; phase?: 'unknown'; expectText: string; label: string }> = [
    { kind: 'vacuum', phase: 'unknown', expectText: '磁盘治理面板重新检测', label: 'vacuum' },
    { kind: 'checkout', expectText: '回到检出面板核验', label: 'checkout' },
    { kind: 'ignore', phase: 'unknown', expectText: '到忽略面板核实', label: 'ignore' },
  ];

  for (const { kind, phase, expectText, label } of cases) {
    it(`kind=${label} 的受限记录打开 P1：只提示（info 横幅 + refresh、无 ×）、不进 unknown、不 finish`, async () => {
      await seedForeignRecord(kind, phase);
      const phaseBefore = phase ?? 'prepared';
      const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
      const html = String([...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('a.txt'))?.html);
      // 只提示：notice 横幅承载分流指引，含 refresh 动作（foreign 的 ready 态
      // 无既有刷新入口）、不渲染关闭 ×（dismissable:false）。
      expect(html).toContain(expectText);
      expect(html).toContain('class="banner info"');
      expect(html).toContain('data-banner-id="notice" data-action-id="refresh"');
      expect(html).not.toContain('data-intent="dismissBanner" data-banner-id="notice"');
      // 不进 unknown 会话：无「提交结果未知」横幅、无核实动作。
      expect(html).not.toContain('提交结果未知');
      expect(html).not.toContain('resolveUnknown');
      // 写控件禁用（locked 与 writeLocked 同批扩）。
      expect(html).toMatch(/data-intent="submit"[^>]*disabled/);
      // 不 finish/markPhase：记录相位与存在性不变。
      const record = getOperationRegistry().pendingForWcRoot(wcRoot).find((item) => item.kind === kind);
      expect(record?.phase).toBe(phaseBefore);
      panel.dispose();
      await getOperationRegistry().finish(record?.operationId);
    });
  }

  it('kind=commit 的受限记录照旧进 unknown 会话并提供核实（对照）', async () => {
    await seedForeignRecord('commit', 'unknown');
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), '提交结果未知');
    const html = String([...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('提交结果未知'))?.html);
    expect(html).toContain('resolveUnknown');
    expect(html).not.toContain('class="banner info"');
    panel.dispose();
    const record = getOperationRegistry().pendingForWcRoot(wcRoot).find((item) => item.kind === 'commit');
    await getOperationRegistry().finish(record?.operationId);
  });

  it('foreign 期间 status 读取失败：error 横幅照常、notice 指引不丢失（并存）', async () => {
    await seedForeignRecord('vacuum', 'unknown');
    vi.mocked(runStatus).mockRejectedValueOnce(new SvnError({ message: 'svn: E155004: locked', command: ['status'], code: 'E155004' }));
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), '磁盘治理面板重新检测');
    const html = String([...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('磁盘治理面板重新检测'))?.html);
    expect(html).toContain('class="banner error"');
    expect(html).toContain('磁盘治理面板重新检测');
    panel.dispose();
    const record = getOperationRegistry().pendingForWcRoot(wcRoot).find((item) => item.kind === 'vacuum');
    await getOperationRegistry().finish(record?.operationId);
  });
});

describe('P1 分组折叠/切片接线与中文错误摘要（M7 3C-2）', () => {
  const latestHtml = (panel: FakePanel): string =>
    String([...panel.posted].reverse().find((m) => m.type === 'render')?.html ?? '');
  // 每行输出 div（role=listitem）与 checkbox 两个 data-row-id：按行容器计数。
  const leafCount = (html: string): number => (html.match(/class="row" data-row-id="/g) ?? []).length;
  const flushAsync = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  it('toggleGroupFold 折叠/展开分组；非法 groupId 不改变状态', async () => {
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    panel.sendIntent({ kind: 'toggleGroupFold', groupId: 'local' }, 'fold-1');
    await vi.waitFor(() => {
      expect(latestHtml(panel)).toContain('class="group-toggle" data-intent="toggleGroupFold" data-group-id="local" data-focus="group-fold-local" aria-expanded="false"');
    });
    // 折叠组内行省略（本会话仅 local 组）。
    expect(leafCount(latestHtml(panel))).toBe(0);

    panel.sendIntent({ kind: 'toggleGroupFold', groupId: 'local' }, 'fold-2');
    await vi.waitFor(() => {
      const html = latestHtml(panel);
      expect(html).toContain('aria-expanded="true"');
      expect(leafCount(html)).toBe(1);
    });

    const framesBefore = panel.posted.length;
    panel.sendIntent({ kind: 'toggleGroupFold', groupId: 'evil' }, 'fold-3');
    await flushAsync();
    expect(panel.posted.length).toBe(framesBefore);
  });

  it('单组切片：默认 200 行；showMoreGroup/showAllGroup 分批与全量；toggleGroup 勾选整组不受切片影响', async () => {
    const entries = Array.from({ length: 450 }, (_, i) => ({
      path: `f${String(i).padStart(3, '0')}.txt`,
      wcStatus: 'modified',
      props: 'none',
      changelist: null,
    }));
    vi.mocked(runStatus).mockResolvedValue({ targetPath: '.', entries, externals: [] });
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'f000.txt');
    const initial = latestHtml(panel);
    expect(leafCount(initial)).toBe(200);
    expect(initial).toContain(format(strings.panel.groupShowMore, { next: '200', remaining: '250' }));
    expect(initial).toContain(format(strings.panel.groupShowAll, { total: '450' }));

    // 整组勾选作用于全部真实条目（450），与渲染切片 200 无关。
    panel.sendIntent({ kind: 'toggleGroup', groupId: 'local', selected: true }, 'tg-1');
    await vi.waitFor(() => expect(latestHtml(panel)).toContain('将提交 450 项'));
    expect(latestHtml(panel)).not.toContain('，含隐藏');
    expect(leafCount(latestHtml(panel))).toBe(200);

    panel.sendIntent({ kind: 'showMoreGroup', groupId: 'local' }, 'more-1');
    await vi.waitFor(() => expect(leafCount(latestHtml(panel))).toBe(400));
    expect(latestHtml(panel)).toContain(format(strings.panel.groupShowMore, { next: '50', remaining: '50' }));

    panel.sendIntent({ kind: 'showAllGroup', groupId: 'local' }, 'all-1');
    await vi.waitFor(() => expect(leafCount(latestHtml(panel))).toBe(450));
    expect(latestHtml(panel)).not.toContain('class="group-more"');
  });

  it('深层目录 + 切片：默认 200 行、showAllGroup 全部可见；目录复选框覆盖完整目录（含未渲染项）', async () => {
    const entries = [
      ...Array.from({ length: 200 }, (_, i) => ({
        path: `a/b/c/f${String(i).padStart(3, '0')}.ts`,
        wcStatus: 'modified',
        props: 'none',
        changelist: null,
      })),
      { path: 'a/z.txt', wcStatus: 'modified', props: 'none', changelist: null },
    ];
    vi.mocked(runStatus).mockResolvedValue({ targetPath: '.', entries, externals: [] });
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'f000.ts');
    expect(leafCount(latestHtml(panel))).toBe(200);
    expect(latestHtml(panel)).toContain('剩余 1 项');
    // 默认全选 201：顶层目录 a 的真实计数 201/201 → checked。
    expect(latestHtml(panel)).toContain('201 / 201');
    // 取消未渲染的 a/z.txt（切片外，直接发意图）：目录变半选 200/201。
    panel.sendIntent({ kind: 'toggleRow', rowId: 'a/z.txt', selected: false }, 'unselect-z');
    await vi.waitFor(() => expect(latestHtml(panel)).toContain('200 / 201'));
    expect(latestHtml(panel)).toMatch(/data-node-id="local\|a"[^>]*data-indeterminate="1"/);
    // 点击目录复选框全选：操作覆盖完整目录（含未渲染的 z.txt），与展示一致。
    panel.sendIntent({ kind: 'toggleTree', nodeId: 'local|a', selected: true }, 'select-dir');
    await vi.waitFor(() => expect(latestHtml(panel)).toContain('将提交 201 项'));
    expect(latestHtml(panel)).toContain('201 / 201');
    panel.sendIntent({ kind: 'showAllGroup', groupId: 'local' }, 'all-deep');
    await vi.waitFor(() => expect(leafCount(latestHtml(panel))).toBe(201));
  });

  it('目录勾选只作用于本分组：勾选 local 的 src 不选中 unversioned 的 src/private.txt，提交不含 add', async () => {
    vi.mocked(runStatus).mockResolvedValue({
      targetPath: '.',
      entries: [
        { path: 'src/lib/deep/main.ts', wcStatus: 'modified', props: 'none', changelist: null },
        { path: 'src/private.txt', wcStatus: 'unversioned', props: 'none', changelist: null },
      ],
      externals: [],
    });
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'main.ts');
    panel.sendIntent({ kind: 'toggleGroupFold', groupId: 'unversioned' }, 'fold-uv');
    panel.sendIntent({ kind: 'clearSelection' }, 'clear-all');
    panel.sendIntent({ kind: 'toggleTree', nodeId: 'local|src', selected: true }, 'select-local-src');
    await vi.waitFor(() => {
      const html = latestHtml(panel);
      expect(html).toContain('将提交 1 项');
      // unversioned 组头（折叠仍渲染）计数保持未选。
      expect(html).toContain('1 项 · 已选 0');
    });
    expect(latestHtml(panel)).toMatch(/data-node-id="local\|src"[^>]*checked/);

    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '只提交本地修改', inputRevision: 1 }, 'in-r5a');
    panel.sendIntent({ kind: 'submit' }, 'sub-r5a');
    await vi.waitFor(() => expect(commitCalls().length).toBeGreaterThan(0));
    const allCalls = vi.mocked(runOrThrow).mock.calls.map(([, args]) => args);
    expect(allCalls.some((args) => args[0] === 'add')).toBe(false);
    const commitArgs = commitCalls()[0]?.[1] ?? [];
    expect(commitArgs).toContain('src/lib/deep/main.ts');
    expect(commitArgs).not.toContain('src/private.txt');
  });

  it('目录勾选分组隔离（反向）：unversioned 的 src 只选 private.txt，local 的勾选/取消不波及它', async () => {
    vi.mocked(runStatus).mockResolvedValue({
      targetPath: '.',
      entries: [
        { path: 'src/lib/deep/main.ts', wcStatus: 'modified', props: 'none', changelist: null },
        { path: 'src/private.txt', wcStatus: 'unversioned', props: 'none', changelist: null },
      ],
      externals: [],
    });
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'main.ts');
    panel.sendIntent({ kind: 'clearSelection' }, 'clear-all');
    panel.sendIntent({ kind: 'toggleTree', nodeId: 'unversioned|src', selected: true }, 'select-uv-src');
    await vi.waitFor(() => {
      const html = latestHtml(panel);
      expect(html).toContain('将提交 1 项');
      expect(html).toContain('待添加 1 项');
    });
    expect(latestHtml(panel)).not.toMatch(/data-node-id="local\|src"[^>]*checked/);

    // 再勾选 local 的 src：main.ts 加入，private.txt 保持选中（不重复、不丢失）。
    panel.sendIntent({ kind: 'toggleTree', nodeId: 'local|src', selected: true }, 'select-local-src2');
    await vi.waitFor(() => expect(latestHtml(panel)).toContain('将提交 2 项'));
    expect(latestHtml(panel)).toMatch(/data-row-id="src\/private\.txt"[^>]*checked/);

    // 取消 local 的 src：只取消 main.ts，unversioned 组已选项不受影响。
    panel.sendIntent({ kind: 'toggleTree', nodeId: 'local|src', selected: false }, 'unselect-local-src');
    await vi.waitFor(() => {
      const html = latestHtml(panel);
      expect(html).toContain('将提交 1 项');
      expect(html).toContain('待添加 1 项');
    });
    expect(latestHtml(panel)).toMatch(/data-row-id="src\/private\.txt"[^>]*checked/);
  });

  it('目录勾选非法分组前缀（evil|src）不改变选择', async () => {
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    panel.sendIntent({ kind: 'clearSelection' }, 'clear-all');
    await vi.waitFor(() => expect(latestHtml(panel)).toContain('将提交 0 项'));
    const framesBefore = panel.posted.length;
    panel.sendIntent({ kind: 'toggleTree', nodeId: 'evil|src', selected: true }, 'evil-tree');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(panel.posted.length).toBe(framesBefore);
    expect(latestHtml(panel)).toContain('将提交 0 项');
  });

  it('视图态生命周期：同目标 refresh 保留折叠；切换新目标后重置', async () => {
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    panel.sendIntent({ kind: 'toggleGroupFold', groupId: 'local' }, 'lf-1');
    await vi.waitFor(() => expect(latestHtml(panel)).toContain('aria-expanded="false"'));

    // 同目标重读（keepDraft）：折叠保留；等重读完成（第二次 status 调用）后再切换。
    panel.sendIntent({ kind: 'refresh' }, 'refresh-1');
    // 重读完成后回到 ready（busy=0），折叠视图态在 keepDraft 下保留。
    await vi.waitFor(() => {
      expect(vi.mocked(runStatus).mock.calls.length).toBeGreaterThanOrEqual(2);
      const html = latestHtml(panel);
      expect(html).toContain('data-busy="0"');
      expect(html).toContain('aria-expanded="false"');
    });

    // 切换新目标（initial:true 会话）：折叠与上限重置，组恢复展开。
    const wcRoot2 = realpathSync(mkdtempSync(join(tmpdir(), 'svn-anywhere-commitflow-2-')));
    try {
      mkdirSync(join(wcRoot2, '.svn'), { recursive: true });
      writeFileSync(join(wcRoot2, '.svn', 'wc.db'), 'fake');
      writeFileSync(join(wcRoot2, 'b.txt'), 'x');
      await commandCommit(makeUri(join(wcRoot2, 'b.txt')));
      await vi.waitFor(() => {
        const html = latestHtml(panel);
        expect(html).toContain('b.txt');
        expect(html).not.toContain('aria-expanded="false"');
        expect(html).toMatch(/data-intent="toggleGroupFold" data-group-id="local" data-focus="group-fold-local" aria-expanded="true"/);
      });
    } finally {
      rmSync(wcRoot2, { recursive: true, force: true });
    }
  });

  it('status 读取失败（E155004）：横幅首行为中文摘要、detail 含「原始错误」行', async () => {
    vi.mocked(runStatus).mockRejectedValueOnce(
      new SvnError({
        message: 'svn: E155004: Working copy locked',
        stderr: 'svn: E155004: Working copy locked',
        command: ['status'],
        code: 'E155004',
      }),
    );
    await commandCommit(makeUri(join(wcRoot, 'a.txt')));
    const panel = lastPanel();
    const summary = strings.error.summaries.locked.replace('{code}', 'E155004');
    await vi.waitFor(() => {
      const html = [...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('class="banner error"'));
      expect(html).toBeDefined();
    });
    const html = [...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('class="banner error"'));
    const bannerHtml = String(html?.html ?? '');
    expect(bannerHtml).toContain(`读取状态失败：${summary}`);
    expect(bannerHtml).toContain('原始错误：svn: E155004: Working copy locked');
  });

  it('提交失败（E155004）：Toast 首行为中文摘要，横幅为「摘要 + 原始错误」两行', async () => {
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    vi.mocked(runOrThrow).mockRejectedValueOnce(
      new SvnError({
        message: 'svn: E155004: Working copy locked',
        stderr: 'svn: E155004: Working copy locked',
        command: ['commit'],
        code: 'E155004',
      }),
    );
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '会锁定失败', inputRevision: 1 }, 'in-l1');
    panel.sendIntent({ kind: 'submit' }, 'sub-l1');
    const summary = strings.error.summaries.locked.replace('{code}', 'E155004');
    await vi.waitFor(() => {
      const failed = [...panel.posted].reverse().find(
        (m) => m.type === 'render' && String(m.html ?? '').includes('原始错误：svn: E155004'),
      );
      expect(failed).toBeDefined();
    });
    expect(vscodeMock.errorMessages.at(-1)).toBe(summary);
    const bannerHtml = [...panel.posted].reverse().find(
      (m) => m.type === 'render' && String(m.html ?? '').includes('原始错误：svn: E155004'),
    );
    expect(String(bannerHtml?.html ?? '')).toContain(`${summary}\n原始错误：svn: E155004: Working copy locked`);
  });

  it('提交失败的多行 stderr：横幅 detail 保留摘要与全部原始链行，Toast 首行为中文摘要', async () => {
    const panel = await openPanelAndWait(join(wcRoot, 'a.txt'), 'a.txt');
    const stderrText = 'svn: E170013: Unable to connect to a repository\nsvn: E175013: access to /repo forbidden';
    vi.mocked(runOrThrow).mockRejectedValueOnce(
      new SvnError({ message: stderrText, stderr: stderrText, command: ['commit'], code: 'E170013' }),
    );
    panel.sendIntent({ kind: 'syncInput', fieldId: 'message', value: '会权限失败', inputRevision: 1 }, 'in-p1');
    panel.sendIntent({ kind: 'submit' }, 'sub-p1');
    const summary = strings.error.summaries.permission.replace('{code}', 'E175013');
    await vi.waitFor(() => {
      const failed = [...panel.posted].reverse().find(
        (m) => m.type === 'render' && String(m.html ?? '').includes('原始错误：svn: E170013'),
      );
      expect(failed).toBeDefined();
    });
    expect(vscodeMock.errorMessages.at(-1)).toBe(summary);
    const bannerHtml = [...panel.posted].reverse().find(
      (m) => m.type === 'render' && String(m.html ?? '').includes('原始错误：svn: E170013'),
    );
    const html = String(bannerHtml?.html ?? '');
    // detail 为「摘要 + 完整 message」：E175013 链行保留可见（面板命令不写 stderr）。
    expect(html).toContain(`${summary}\n原始错误：${stderrText}`);
    expect(html).toContain('svn: E175013: access to /repo forbidden');
  });

  it('普通 Error（未分类）：横幅与 Toast 维持原文，不出现中文摘要模板', async () => {
    vi.mocked(runStatus).mockRejectedValueOnce(new Error('普通失败'));
    await commandCommit(makeUri(join(wcRoot, 'a.txt')));
    const panel = lastPanel();
    await vi.waitFor(() => {
      const html = [...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('class="banner error"'));
      expect(html).toBeDefined();
    });
    const bannerHtml = [...panel.posted].reverse().find((m) => m.type === 'render' && String(m.html ?? '').includes('class="banner error"'));
    const html = String(bannerHtml?.html ?? '');
    expect(html).toContain('读取状态失败：普通失败');
    expect(html).not.toContain('原始错误：');
    expect(html).not.toContain('（E');
  });
});
