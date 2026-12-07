/**
 * 仓库浏览面板写入链路测试：vscode 替身 + 内存操作登记 + 编译锁助手 +
 * 本地 svnadmin 实验仓库（file://，不碰任何远端服务器与全局配置），从
 * 面板意图驱动控制器：从所选目录创建分支（目标父目录取一级子目录候选，
 * 也可手选 releases）后节点存在、整树刷新并选中新节点、操作记录移除、
 * 频道回显含实际 svnmucc 路径且不含提交说明；确认框取消不派发；
 * trunk 子树与一级子目录自身不出现删除入口；删除成功后回到父节点；
 * 确认后被他人创建同名节点提示目标已存在且无额外修订；权限拒绝不弹
 * 凭据补录框且记录移除；找不到 svnmucc 时提示所需工具且不影响浏览；
 * 创建与删除的待确认请求互斥；写流程从远端读取、登记起就在途，派发完成
 * 时面板已切换会话则不碰新会话；派发前失败不留操作记录；旧流程收尾不清掉
 * 新会话的在途；手选父目录切回下拉后不再生效；写成功后的整树刷新不依赖
 * 树里的根节点；服务端拒绝后确认框按失败类别撤回或保留；读取父目录候选
 * 期间不重入；表单输入按输入序号确认；浏览根之外的目标不登记树定位。
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getOperationRegistry,
  OperationRegistry,
  resetRunningOperationsForTest,
  setOperationRegistryForTest,
} from '../src/core/operations';
import { inspectPanel, resetPanelRegistry } from '../src/host/panel/host';
import { disposeOutputChannel, resetOutputState } from '../src/host/output';
import { strings } from '../src/host/i18n';
import { createSvnLab, type SvnLab } from './helpers';

/* ------------------------------ vscode 替身 ------------------------------ */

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
  panels: [] as Array<FakePanelLike>,
  information: [] as string[],
  warning: [] as string[],
  inputBoxes: 0,
  config: {} as Record<string, unknown>,
  outputChannels: [] as Array<{ title: string; lines: string[]; appendLine(l: string): void; show(): void; dispose(): void }>,
}));

/** hoisted 容器引用的面板最小形态（与下方 FakePanel 结构一致）。 */
interface FakePanelLike {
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
    createOutputChannel: (title: string) => {
      const ch = {
        title,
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
    showWarningMessage: (message: string) => {
      vscodeMock.warning.push(message);
      return Promise.resolve(undefined);
    },
    showErrorMessage: (message: string) => {
      vscodeMock.information.push(message);
      return Promise.resolve(undefined);
    },
    showOpenDialog: () => Promise.resolve(undefined),
    // 凭据补录框若被触发即计数：权限拒绝用例断言它保持为 0。
    showInputBox: () => {
      vscodeMock.inputBoxes += 1;
      return Promise.resolve(undefined);
    },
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
  env: {
    clipboard: {
      writeText: () => Promise.resolve(),
    },
  },
  ProgressLocation: { Notification: 15 },
}));

import { repoLockKey, WorkspaceLocks } from '../src/core/workspaceLock';
import {
  BROWSER_BRANCH_FIELD_CUSTOM_PARENT,
  BROWSER_BRANCH_FIELD_MESSAGE,
  BROWSER_BRANCH_FIELD_NAME,
  BROWSER_BRANCH_FIELD_PARENT,
  browseSessionSnapshot,
  openBrowsePanel,
  resetBrowsePanelController,
  setBrowsePanelContext,
} from '../src/host/panel/panels/browse';
import { format } from '../src/host/i18n';

/**
 * node:fs 只包装仓库写派发用到的两个同步调用（建临时目录、写说明文件），
 * 其余保持原样：个别用例让它们抛错，验证派发前失败的收尾。
 */
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    mkdtempSync: vi.fn((prefix: string) => actual.mkdtempSync(prefix)),
    writeFileSync: vi.fn((...args: Parameters<typeof actual.writeFileSync>) => actual.writeFileSync(...args)),
  } as unknown as typeof actual;
});

const t = strings.browsePanel;

let lab: SvnLab;
let repoUrl: string;
let repositoryUuid: string;
/** 真实仓库锁（产品同款 helper）：登记的租约可按 leaseOperationId 派发。 */
let locksDir: string;
let locks: import('../src/core/workspaceLock').WorkspaceLocks;

/** 替身工具目录（权限拒绝/缺工具用例按用例内创建）。 */
let stubDirs: string[];

beforeAll(() => {
  locksDir = join(mkdtempSync(join(tmpdir(), 'svn-anywhere-browse-write-locks-')));
  const helper = join(locksDir, 'workspace-lock');
  execFileSync(process.env.CC || 'cc', ['src/native/workspace-lock.c', '-o', helper]);
  locks = new WorkspaceLocks(join(locksDir, 'locks'), helper);
});

afterAll(() => {
  rmSync(locksDir, { recursive: true, force: true });
});

/** 打开面板并等待树 ready（根条目行出现）。 */
async function openPanel(): Promise<FakePanel> {
  await openBrowsePanel({ source: 'remote', url: repoUrl });
  return waitForPanelFrame((html) => html.includes('trunk'));
}

/** 等待任意已创建面板的渲染帧包含期望文本。 */
async function waitForPanelFrame(expectText: string | ((html: string) => boolean)): Promise<FakePanel> {
  const start = Date.now();
  for (;;) {
    const panel = vscodeMock.panels.at(-1);
    const html = panel?.lastRender()?.html ?? '';
    const hit = typeof expectText === 'function' ? expectText(html) : html.includes(expectText);
    if (panel && hit) {
      return panel;
    }
    if (Date.now() - start > 10000) {
      throw new Error(`浏览面板渲染帧未出现：${String(expectText).slice(0, 120)}\nlast=${html.slice(0, 400)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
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

/** 等待面板出现期望文本的 toast。 */
async function waitForToast(panel: FakePanel, expectText: string, timeoutMs = 10000): Promise<string> {
  const start = Date.now();
  for (;;) {
    const hit = panel.toasts().find((message) => message.includes(expectText));
    if (hit !== undefined) {
      return hit;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`等待 toast 超时：${expectText}\n已有的=${JSON.stringify(panel.toasts())}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** 面板内确认框的当前 id（没有待确认请求时为 undefined）。 */
function confirmDialogId(): string | undefined {
  return inspectPanel('browse')?.state?.confirmDialog?.id;
}

/** 轮询到条件成立（确认框的更换与撤去不体现在文案上，按状态等）。 */
async function waitUntil(predicate: () => boolean, what: string, timeoutMs = 10000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (predicate()) {
      return;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`等待超时：${what}（确认框=${confirmDialogId() ?? '无'}）`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** 树行节点的稳定 ID（node-label 按钮的 data-node-id）。 */
function nodeIdOf(panel: FakePanel, label: string): string {
  const html = panel.lastRender()?.html ?? '';
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`data-node-id="([^"]+)"[^>]*>${escaped}<`).exec(html);
  if (match === null) {
    throw new Error(`渲染帧中找不到节点 ${label}\nhtml=${html.slice(0, 600)}`);
  }
  return match[1];
}

/** 树里是否已有指定标签的节点行（确认框等处出现的同段文本不算）。 */
function hasTreeNode(panel: FakePanel, label: string): boolean {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`data-node-id="[^"]+"[^>]*>${escaped}<`).test(panel.lastRender()?.html ?? '');
}

/** 选中树节点并等待详情出现（详情标题含节点名）。 */
async function selectNode(panel: FakePanel, label: string): Promise<void> {
  const nodeId = nodeIdOf(panel, label);
  panel.sendIntent({ kind: 'selectBrowserNode', nodeId });
  await waitForFrame(panel, `class="detail-title">${label}<`);
}

/** 当前仓库 HEAD revision。 */
function headRevision(): number {
  const info = lab.svn(['info', '--xml', '--', `${repoUrl}@`]);
  const match = /<entry[^>]*revision="(\d+)"/.exec(info);
  if (match === null) {
    throw new Error(`无法解析仓库 revision：${info}`);
  }
  return Number(match[1]);
}

/** browse 输出频道的全部行（按标题定位）。 */
function browseChannelLines(): string[] {
  return vscodeMock.outputChannels
    .filter((ch) => ch.title === strings.output.titleBrowse)
    .flatMap((ch) => ch.lines);
}

/** 建一个替身工具目录；files 的键是工具名（内容为 shell 脚本正文）。 */
function makeStubBin(tools: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'svn-anywhere-stubbin-'));
  stubDirs.push(dir);
  for (const [name, body] of Object.entries(tools)) {
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
  }
  return dir;
}

/** 调用日志里「确认之后」的分隔行。 */
const ARMED_MARK = 'ARMED\n';

/**
 * 建一个记录调用的替身工具目录：svn 把每次调用的参数追加到日志后透传给真实
 * svn；svnmucc 把每次调用追加到单独的日志（svnmuccCalls）后按 svnmuccBody 的
 * 脚本行为结束。给出 failReadOf 时，arm() 之后参数含该片段的 svn 调用以连接
 * 失败结束（模拟确认后目标回读失败；arm 之前不拦截，表单提交阶段的预检
 * 照常进行）。arm 同时在调用日志里写下一行分隔，callsAfterArm 只返回其后的
 * 调用：确认前的预检本来就会读目标，不能用它判断失败后有没有回读。
 */
function makeRecordingWriteStub(opts: { svnmuccBody: string; failReadOf?: string }): {
  svnPath: string;
  calls: () => string;
  callsAfterArm: () => string;
  /** svnmucc 调用日志（每次调用一行）；没有调用过时为空数组。 */
  svnmuccCalls: () => string[];
  arm: () => void;
} {
  const dir = makeStubBin({});
  const log = join(dir, 'svn-calls.log');
  const muccLog = join(dir, 'svnmucc-calls.log');
  const flag = join(dir, 'after-confirm');
  const prelude = opts.failReadOf === undefined ? '' : [
    `if [ -f ${flag} ]; then`,
    `  case "$*" in`,
    `    *${opts.failReadOf}*) echo "svn: E170013: Unable to connect to a repository" >&2; echo "svn: E000061: Connection refused" >&2; exit 1;;`,
    '  esac',
    'fi',
  ].join('\n');
  writeFileSync(join(dir, 'svn'), `#!/bin/sh\necho "$@" >> ${log}\n${prelude}\nexec svn "$@"\n`);
  writeFileSync(join(dir, 'svnmucc'), `#!/bin/sh\necho "$@" >> ${muccLog}\n${opts.svnmuccBody}\n`);
  chmodSync(join(dir, 'svn'), 0o755);
  chmodSync(join(dir, 'svnmucc'), 0o755);
  return {
    svnPath: join(dir, 'svn'),
    calls: () => (existsSync(log) ? readFileSync(log, 'utf8') : ''),
    callsAfterArm: () => {
      const text = existsSync(log) ? readFileSync(log, 'utf8') : '';
      return text.slice(text.lastIndexOf(ARMED_MARK) + ARMED_MARK.length);
    },
    svnmuccCalls: () => (existsSync(muccLog) ? readFileSync(muccLog, 'utf8') : '').split('\n').filter((line) => line !== ''),
    arm: () => {
      appendFileSync(log, ARMED_MARK);
      writeFileSync(flag, '');
    },
  };
}

/** 仓库键上尚未结算的记录（phase 列表）；没有时为空数组。 */
function pendingPhases(): string[] {
  return getOperationRegistry().pendingForWcRoot(repoLockKey(repositoryUuid)).map((record) => record.phase);
}

/** 等到面板给出写入失败的提示（提示文案以 writeFailedMessage 的前缀开头），返回该提示。 */
async function waitWriteFailedToast(panel: FakePanel): Promise<string> {
  const prefix = t.writeFailedMessage.split('{message}')[0];
  return waitForToast(panel, prefix);
}

/** 当前确认框的说明文本（没有待确认请求时为 undefined）。 */
function confirmDialogDetail(): string | undefined {
  return inspectPanel('browse')?.state?.confirmDialog?.detail;
}

/**
 * 可挂起的替身工具目录：svn 把每次调用的参数追加到日志后透传给真实 svn；
 * holdSvn / holdSvnmucc 之后进来的对应调用先记下「已挂起」标记，等到各自的
 * 放行旗标出现才继续（子进程自己轮询旗标文件，带超时兜底，用例中途失败也
 * 不会留下后台进程）。release 同时放行两类调用。给出 svnmuccBody 时 svnmucc
 * 放行后按脚本行为结束，否则透传给真实 svnmucc。
 */
function makeHoldableStub(opts: { svnmuccBody?: string } = {}): {
  svnPath: string;
  /** svn 调用日志（每次调用一行）。 */
  calls: () => string[];
  holdSvn: () => void;
  holdSvnmucc: () => void;
  releaseSvn: () => void;
  releaseSvnmucc: () => void;
  release: () => void;
  waitSvnHeld: () => Promise<void>;
  waitSvnmuccHeld: () => Promise<void>;
} {
  const dir = makeStubBin({});
  const log = join(dir, 'svn-calls.log');
  const releaseSvn = join(dir, 'release-svn');
  const releaseSvnmucc = join(dir, 'release-svnmucc');
  const holdSvn = join(dir, 'hold-svn');
  const heldSvn = join(dir, 'held-svn');
  const holdSvnmucc = join(dir, 'hold-svnmucc');
  const heldSvnmucc = join(dir, 'held-svnmucc');
  const waitLoop = (flag: string, held: string): string => [
    `touch ${held}`,
    'i=0',
    `while [ ! -f ${flag} ] && [ $i -lt 1500 ]; do sleep 0.02; i=$((i+1)); done`,
  ].join('\n');
  writeFileSync(join(dir, 'svn'), [
    '#!/bin/sh',
    `echo "$@" >> ${log}`,
    `if [ -f ${holdSvn} ] && [ ! -f ${releaseSvn} ]; then`,
    waitLoop(releaseSvn, heldSvn),
    'fi',
    'exec svn "$@"',
    '',
  ].join('\n'));
  writeFileSync(join(dir, 'svnmucc'), [
    '#!/bin/sh',
    `if [ -f ${holdSvnmucc} ] && [ ! -f ${releaseSvnmucc} ]; then`,
    waitLoop(releaseSvnmucc, heldSvnmucc),
    'fi',
    opts.svnmuccBody ?? 'exec svnmucc "$@"',
    '',
  ].join('\n'));
  chmodSync(join(dir, 'svn'), 0o755);
  chmodSync(join(dir, 'svnmucc'), 0o755);
  return {
    svnPath: join(dir, 'svn'),
    calls: () => (existsSync(log) ? readFileSync(log, 'utf8') : '').split('\n').filter((line) => line !== ''),
    holdSvn: () => writeFileSync(holdSvn, ''),
    holdSvnmucc: () => writeFileSync(holdSvnmucc, ''),
    releaseSvn: () => writeFileSync(releaseSvn, ''),
    releaseSvnmucc: () => writeFileSync(releaseSvnmucc, ''),
    release: () => {
      writeFileSync(releaseSvn, '');
      writeFileSync(releaseSvnmucc, '');
    },
    waitSvnHeld: () => waitUntil(() => existsSync(heldSvn), 'svn 调用挂起'),
    waitSvnmuccHeld: () => waitUntil(() => existsSync(heldSvnmucc), 'svnmucc 调用挂起'),
  };
}

/** svn 调用日志里读取仓库根 HEAD（写流程定格 BASE 的 `svn info`）的次数。 */
function countRepoRootBaseReads(calls: readonly string[]): number {
  return calls.filter((line) => line.startsWith('info ') && line.endsWith(`-- ${repoUrl}@`)).length;
}

/** svn 调用日志里读取仓库根一级子目录（创建表单的父目录候选 `svn list`）的次数。 */
function countRepoRootLists(calls: readonly string[]): number {
  return calls.filter((line) => line.startsWith('list ') && line.includes(`-- ${repoUrl}@`)).length;
}

/** 点根行的刷新按钮，等根读取带回指定的浏览 revision 且根目录条目回到树里。 */
async function refreshRootTo(panel: FakePanel, revision: number): Promise<void> {
  const rootRefresh = /data-intent="refreshBrowserNode"[^>]*data-node-id="([^"]*)"/.exec(panel.lastRender()?.html ?? '');
  expect(rootRefresh).not.toBeNull();
  panel.sendIntent({ kind: 'refreshBrowserNode', nodeId: rootRefresh![1] });
  await waitUntil(
    () => browseSessionSnapshot().snapshotRevision === revision
      && browseSessionSnapshot().rootPhase === 'ready'
      && (browseSessionSnapshot().nodeCount ?? 0) > 1,
    `根刷新读到 r${revision}`,
  );
}

/** 断言面板当前处于（running=true）或不再处于（false）写入在途：busy 与运行横幅同进同退。 */
function expectWriteRunning(running: boolean): void {
  const state = inspectPanel('browse')?.state;
  expect(state?.busy === running).toBe(true);
  expect(state?.banners.some((banner) => banner.id === 'browseWriteRunning') === running).toBe(true);
}

/** 写流程收尾后的空闲态：面板不在途，留存的确认框可以确认。 */
function expectWriteIdle(): void {
  expectWriteRunning(false);
  const state = inspectPanel('browse')?.state;
  // 确认框的禁用态取自在途标志：在途复位后才出现的确认框必须可以确认。
  if (state?.confirmDialog !== undefined) {
    expect(state.confirmDialog.confirm?.disabled === false).toBe(true);
  }
}

/** 走到创建确认框：选中 trunk、打开表单（等表单字段渲染）、填名称与父目录、提交表单。 */
async function reachCreateConfirm(panel: FakePanel, name: string, parent: string): Promise<void> {
  await selectNode(panel, 'trunk');
  panel.sendIntent({ kind: 'openBrowserBranchForm', nodeId: nodeIdOf(panel, 'trunk') });
  await waitForFrame(panel, `data-field-id="${BROWSER_BRANCH_FIELD_MESSAGE}"`);
  panel.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_NAME, value: name, inputRevision: 1 });
  panel.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_PARENT, value: parent, inputRevision: 2 });
  panel.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_MESSAGE, value: '创建测试分支', inputRevision: 3 });
  panel.sendIntent({ kind: 'submitBrowserBranch' });
  await waitForFrame(panel, t.branchConfirmTitle);
}

beforeEach(() => {
  vi.clearAllMocks();
  resetRunningOperationsForTest();
  resetOutputState();
  vscodeMock.panels.length = 0;
  vscodeMock.information.length = 0;
  vscodeMock.warning.length = 0;
  vscodeMock.inputBoxes = 0;
  vscodeMock.config = {};
  vscodeMock.outputChannels.length = 0;
  stubDirs = [];
  setOperationRegistryForTest(new OperationRegistry(undefined, locks));
  lab = createSvnLab('svn-anywhere-browse-write-');
  repoUrl = lab.repoUrl;
  // 夹具：trunk（含文件）+ branches / tags / releases + 一个既有分支。
  const seed = join(lab.root, 'seed');
  mkdirSync(join(seed, 'trunk'), { recursive: true });
  writeFileSync(join(seed, 'trunk', 'hello.txt'), 'hello\n');
  lab.svn(['import', '-q', '-m', 'seed', seed, repoUrl]);
  lab.svn(['mkdir', '-q', '-m', 'layout', `${repoUrl}/branches`, `${repoUrl}/tags`, `${repoUrl}/releases`]);
  lab.svn(['cp', '-q', '-m', 'branch', `${repoUrl}/trunk`, `${repoUrl}/branches/feat`]);
  const info = lab.svn(['info', '--xml', '--', `${repoUrl}@`]);
  repositoryUuid = /<uuid>([^<]+)<\/uuid>/.exec(info)?.[1] ?? '';
  setBrowsePanelContext({
    extensionUri: { scheme: 'file', path: '/ext', fsPath: '/ext', toString: () => 'file:///ext' },
    subscriptions: [],
  } as never);
});

afterEach(() => {
  // 让建临时目录/写说明文件抛错的替身只作用于当次用例。
  vi.mocked(mkdtempSync).mockReset();
  vi.mocked(writeFileSync).mockReset();
  resetPanelRegistry();
  resetBrowsePanelController();
  disposeOutputChannel();
  setOperationRegistryForTest(undefined);
  lab.cleanup();
  for (const dir of stubDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('仓库浏览：创建分支', () => {
  it('读取创建表单失败后重试并创建成功，旧错误不会留在仓库树上', async () => {
    const flag = join(lab.root, 'fail-branch-preflight');
    const failure = 'E170001: Authentication failed during branch preflight';
    const tools = makeStubBin({
      svn: [
        `if [ -f "${flag}" ] && [ "$1" = list ]; then`,
        `  echo "svn: ${failure}" >&2`,
        '  exit 1',
        'fi',
        'exec svn "$@"',
      ].join('\n'),
      svnmucc: 'exec svnmucc "$@"',
    });
    vscodeMock.config.svnPath = join(tools, 'svn');
    const before = headRevision();
    const panel = await openPanel();
    await selectNode(panel, 'trunk');

    writeFileSync(flag, '');
    panel.sendIntent({ kind: 'openBrowserBranchForm', nodeId: nodeIdOf(panel, 'trunk') });
    await waitForFrame(panel, failure);
    expect(headRevision()).toBe(before);

    rmSync(flag);
    await reachCreateConfirm(panel, 'feat-retry', 'branches');
    panel.sendIntent({ kind: 'confirmBrowserCreate' });
    await waitForToast(panel, format(t.createdNotice, { path: '^/branches/feat-retry', revision: String(before + 1) }));
    await waitForFrame(panel, format(t.selectedSummary, { name: 'feat-retry' }));
    expect(headRevision()).toBe(before + 1);
    expect(panel.lastRender()?.html).not.toContain(failure);
  });

  it('从所选目录创建分支到一级子目录：节点存在、树刷新并选中、记录移除、回显含 svnmucc 且不含说明', async () => {
    const before = headRevision();
    const panel = await openPanel();
    await reachCreateConfirm(panel, 'feat-a', 'branches');
    // 确认框列出来源与目标。
    const confirmHtml = panel.lastRender()!.html;
    expect(confirmHtml).toContain(`${repoUrl}/trunk`);
    expect(confirmHtml).toContain(`${repoUrl}/branches/feat-a`);
    panel.sendIntent({ kind: 'confirmBrowserCreate' });
    await waitForToast(panel, format(t.createdNotice, { path: '^/branches/feat-a', revision: String(before + 1) }));
    await waitForFrame(panel, 'feat-a');
    // 仓库实况：节点存在且是复制（svn log 的 copyfrom 指向 trunk）。
    expect(headRevision()).toBe(before + 1);
    const log = lab.svn(['log', '--xml', '-v', '-r', String(before + 1), '--', `${repoUrl}@${before + 1}`]);
    expect(log).toContain('/branches/feat-a</path>');
    expect(log).toMatch(new RegExp('copyfrom-path="[^"]*trunk"'));
    // 操作记录移除、写限制解除。
    const registry = getOperationRegistry();
    expect(registry.pendingForWcRoot(repoLockKey(repositoryUuid))).toHaveLength(0);
    expect(registry.writeRestriction(repoLockKey(repositoryUuid))).toBeUndefined();
    // 树刷新后选中新节点。
    await waitForFrame(panel, format(t.selectedSummary, { name: 'feat-a' }));
    // 频道回显：包含实际使用的 svnmucc 路径，不含提交说明内容。
    const lines = browseChannelLines().join('\n');
    expect(lines).toMatch(/svnmucc --non-interactive/);
    expect(lines).not.toContain('创建测试分支');
  });

  it('手选 releases 作为目标父目录同样创建成功', async () => {
    const before = headRevision();
    const panel = await openPanel();
    await reachCreateConfirm(panel, 'v1', 'releases');
    panel.sendIntent({ kind: 'confirmBrowserCreate' });
    await waitForToast(panel, format(t.createdNotice, { path: '^/releases/v1', revision: String(before + 1) }));
    await waitForFrame(panel, 'v1');
    expect(headRevision()).toBe(before + 1);
  });

  it('确认框取消不派发：无新修订、无操作记录', async () => {
    const before = headRevision();
    const panel = await openPanel();
    await reachCreateConfirm(panel, 'feat-nope', 'branches');
    // 不点确认：直接取消草稿。
    panel.sendIntent({ kind: 'cancelBrowserWrite' });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(headRevision()).toBe(before);
    expect(getOperationRegistry().pendingForWcRoot(repoLockKey(repositoryUuid))).toHaveLength(0);
    // 草稿已清：详情不再有创建表单（详情动作按钮仍在，表单字段不在）。
    expect(panel.lastRender()!.html).not.toContain(`data-field-id="${BROWSER_BRANCH_FIELD_MESSAGE}"`);
    // 未发生 svnmucc 命令回显。
    expect(browseChannelLines().join('\n')).not.toMatch(/svnmucc --non-interactive/);
  });

  it('取消创建确认后修改名称再次发起：换出新的确认框，不被上一轮待确认请求挡住', async () => {
    const before = headRevision();
    const panel = await openPanel();
    await reachCreateConfirm(panel, 'feat-first', 'branches');
    const first = confirmDialogId();
    expect(first).toBeDefined();
    // 确认框的「取消」只是视图关闭、不发意图；改名后再次发起必须重新定格并换新 id。
    panel.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_NAME, value: 'feat-second', inputRevision: 4 });
    panel.sendIntent({ kind: 'submitBrowserBranch' });
    await waitUntil(() => confirmDialogId() !== undefined && confirmDialogId() !== first, '再次发起后换出新的确认框');
    expect(inspectPanel('browse')?.state?.confirmDialog?.detail).toContain(`${repoUrl}/branches/feat-second`);
    expect(headRevision()).toBe(before);
    panel.sendIntent({ kind: 'cancelBrowserWrite' });
    await waitUntil(() => confirmDialogId() === undefined, '取消草稿撤去确认框');
  });

  it('名称为空时停在表单并提示，不弹确认框', async () => {
    const panel = await openPanel();
    await selectNode(panel, 'trunk');
    panel.sendIntent({ kind: 'openBrowserBranchForm', nodeId: nodeIdOf(panel, 'trunk') });
    await waitForFrame(panel, `data-field-id="${BROWSER_BRANCH_FIELD_MESSAGE}"`);
    panel.sendIntent({ kind: 'submitBrowserBranch' });
    await waitForFrame(panel, t.nameRequiredMessage);
    expect(panel.lastRender()!.html).not.toContain(t.branchConfirmTitle);
  });

  it.each([' .', '. ', ' .. '])('名称 %j（空白包着点号）：停在表单并提示名称非法，不弹确认框', async (name) => {
    const stub = makeRecordingWriteStub({ svnmuccBody: 'exec svnmucc "$@"' });
    vscodeMock.config['svnPath'] = stub.svnPath;
    const before = headRevision();
    const panel = await openPanel();
    await selectNode(panel, 'trunk');
    panel.sendIntent({ kind: 'openBrowserBranchForm', nodeId: nodeIdOf(panel, 'trunk') });
    await waitForFrame(panel, `data-field-id="${BROWSER_BRANCH_FIELD_MESSAGE}"`);
    panel.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_NAME, value: name, inputRevision: 1 });
    panel.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_MESSAGE, value: '创建测试分支', inputRevision: 2 });
    panel.sendIntent({ kind: 'submitBrowserBranch' });
    await waitForFrame(panel, t.nameInvalidMessage);
    expect(panel.lastRender()!.html).not.toContain(t.branchConfirmTitle);
    // 停在表单：没有派发。
    expect(stub.svnmuccCalls()).toEqual([]);
    expect(headRevision()).toBe(before);
  });
});

describe('仓库浏览：删除入口与删除', () => {
  it('一级子目录自身与 trunk 子树不出现删除入口，二级节点出现', async () => {
    const panel = await openPanel();
    // 一级子目录自身（branches）：可创建，无删除。
    await selectNode(panel, 'branches');
    let html = panel.lastRender()!.html;
    expect(html).toContain('data-intent="openBrowserBranchForm"');
    expect(html).not.toContain('data-intent="openBrowserDelete"');
    // trunk 子树（trunk/hello.txt）：无删除入口。
    panel.sendIntent({ kind: 'toggleBrowserNode', nodeId: nodeIdOf(panel, 'trunk') });
    await waitForFrame(panel, 'hello.txt');
    await selectNode(panel, 'hello.txt');
    html = panel.lastRender()!.html;
    expect(html).not.toContain('data-intent="openBrowserBranchForm"');
    expect(html).not.toContain('data-intent="openBrowserDelete"');
    // 一级子目录 trunk 自身：无删除。
    await selectNode(panel, 'trunk');
    expect(panel.lastRender()!.html).not.toContain('data-intent="openBrowserDelete"');
    // 仓库根一级子目录的直接子节点（branches/feat）：出现删除入口。
    panel.sendIntent({ kind: 'toggleBrowserNode', nodeId: nodeIdOf(panel, 'branches') });
    await waitForFrame(panel, 'feat<');
    await selectNode(panel, 'feat');
    expect(panel.lastRender()!.html).toContain('data-intent="openBrowserDelete"');
  });

  it('删除符合条件的节点：完整 URL 确认、成功后回到父节点、记录移除', async () => {
    const before = headRevision();
    const panel = await openPanel();
    panel.sendIntent({ kind: 'toggleBrowserNode', nodeId: nodeIdOf(panel, 'branches') });
    await waitForFrame(panel, 'feat<');
    await selectNode(panel, 'feat');
    panel.sendIntent({ kind: 'openBrowserDelete', nodeId: nodeIdOf(panel, 'feat') });
    await waitForFrame(panel, t.deleteConfirmTitle);
    // 确认框显示完整 URL。
    expect(panel.lastRender()!.html).toContain(`${repoUrl}/branches/feat`);
    panel.sendIntent({ kind: 'confirmBrowserDelete' });
    await waitForToast(panel, format(t.deletedNotice, { path: '^/branches/feat', revision: String(before + 1) }));
    await waitForFrame(panel, format(t.selectedSummary, { name: 'branches' }));
    // 仓库实况：节点已删除，一个删除修订。
    expect(headRevision()).toBe(before + 1);
    const log = lab.svn(['log', '--xml', '-v', '-r', String(before + 1), '--', `${repoUrl}@${before + 1}`]);
    expect(log).toContain('action="D"');
    expect(log).toContain('/branches/feat</path>');
    const registry = getOperationRegistry();
    expect(registry.pendingForWcRoot(repoLockKey(repositoryUuid))).toHaveLength(0);
    expect(registry.writeRestriction(repoLockKey(repositoryUuid))).toBeUndefined();
  });

  it('取消删除确认后再次请求删除：换出新的确认框；取消草稿撤去遗留的删除确认', async () => {
    const before = headRevision();
    const panel = await openPanel();
    panel.sendIntent({ kind: 'toggleBrowserNode', nodeId: nodeIdOf(panel, 'branches') });
    await waitForFrame(panel, 'feat<');
    await selectNode(panel, 'feat');
    panel.sendIntent({ kind: 'openBrowserDelete', nodeId: nodeIdOf(panel, 'feat') });
    await waitForFrame(panel, t.deleteConfirmTitle);
    const first = confirmDialogId();
    expect(first).toBeDefined();
    // 用户在确认框点「取消」后宿主仍留有待确认请求：再次请求删除必须重新定格并换新 id。
    panel.sendIntent({ kind: 'openBrowserDelete', nodeId: nodeIdOf(panel, 'feat') });
    await waitUntil(() => confirmDialogId() !== undefined && confirmDialogId() !== first, '再次请求删除后换出新的确认框');
    expect(headRevision()).toBe(before);
    // 删除确认没有自己的取消意图：取消草稿要一并撤去它，否则再次请求删除一直被挡。
    panel.sendIntent({ kind: 'cancelBrowserWrite' });
    await waitUntil(() => confirmDialogId() === undefined, '取消草稿撤去删除确认框');
    panel.sendIntent({ kind: 'openBrowserDelete', nodeId: nodeIdOf(panel, 'feat') });
    await waitUntil(() => confirmDialogId() !== undefined, '撤去后可以再次请求删除');
    expect(getOperationRegistry().pendingForWcRoot(repoLockKey(repositoryUuid))).toHaveLength(0);
  });
});

describe('仓库浏览：明确拒绝的结算', () => {
  it('目标已存在被明确拒绝，且同名节点已被他人创建：跳过回读，直接按未生效结算', async () => {
    // 命中白名单的拒绝一定没有产生修订；这时目标的存在性已与派发前不同，
    // 回读只会把它误判成「已变化」。不回读，记录移除、写入限制解除。
    const stub = makeRecordingWriteStub({ svnmuccBody: `echo "svnmucc: E160020: Path '/branches/feat-dup' already exists" >&2\nexit 1` });
    vscodeMock.config['svnPath'] = stub.svnPath;
    const before = headRevision();
    const panel = await openPanel();
    await reachCreateConfirm(panel, 'feat-dup', 'branches');
    lab.svn(['cp', '-q', '-m', 'other-client', `${repoUrl}/trunk`, `${repoUrl}/branches/feat-dup`]);
    stub.arm();
    panel.sendIntent({ kind: 'confirmBrowserCreate' });
    await waitForToast(panel, t.targetExistsMessage);
    expect(stub.callsAfterArm()).not.toContain('feat-dup');
    expect(pendingPhases()).toEqual([]);
    expect(getOperationRegistry().writeRestriction(repoLockKey(repositoryUuid))).toBeUndefined();
    expect(headRevision()).toBe(before + 1);
  });

  it('权限拒绝被明确拒绝，而目标回读会失败：同样按未生效结算，不转入未知', async () => {
    const stub = makeRecordingWriteStub({
      svnmuccBody: `echo "svnmucc: E175013: Access to '/svn/test/!svn/me' forbidden" >&2\nexit 1`,
      failReadOf: 'feat-auth',
    });
    vscodeMock.config['svnPath'] = stub.svnPath;
    const before = headRevision();
    const panel = await openPanel();
    await reachCreateConfirm(panel, 'feat-auth', 'branches');
    stub.arm();
    panel.sendIntent({ kind: 'confirmBrowserCreate' });
    await waitForToast(panel, t.permissionDeniedMessage);
    expect(vscodeMock.inputBoxes).toBe(0);
    expect(stub.callsAfterArm()).not.toContain('feat-auth');
    expect(pendingPhases()).toEqual([]);
    expect(getOperationRegistry().writeRestriction(repoLockKey(repositoryUuid))).toBeUndefined();
    expect(headRevision()).toBe(before);
  });

  it('认证失败（补录取消）：命令没有提交，按未生效结算并原样呈现错误', async () => {
    const stub = makeRecordingWriteStub({
      svnmuccBody: `echo "svnmucc: E170013: Unable to connect to a repository at URL '${repoUrl}'" >&2\necho "svnmucc: E215004: No more credentials or we tried too many times. Authentication failed" >&2\nexit 1`,
    });
    vscodeMock.config['svnPath'] = stub.svnPath;
    const before = headRevision();
    const panel = await openPanel();
    await reachCreateConfirm(panel, 'feat-cancel', 'branches');
    stub.arm();
    panel.sendIntent({ kind: 'confirmBrowserCreate' });
    const toast = await waitWriteFailedToast(panel);
    expect(toast).toContain('E215004');
    expect(stub.callsAfterArm()).not.toContain('feat-cancel');
    expect(pendingPhases()).toEqual([]);
    expect(getOperationRegistry().writeRestriction(repoLockKey(repositoryUuid))).toBeUndefined();
    expect(headRevision()).toBe(before);
  });

  it('未命中白名单的错误仍要回读：目标未变化时按未生效结算', async () => {
    const stub = makeRecordingWriteStub({ svnmuccBody: `echo "svnmucc: E165001: something unexpected" >&2\nexit 1` });
    vscodeMock.config['svnPath'] = stub.svnPath;
    const before = headRevision();
    const panel = await openPanel();
    await reachCreateConfirm(panel, 'feat-other', 'branches');
    stub.arm();
    panel.sendIntent({ kind: 'confirmBrowserCreate' });
    await waitWriteFailedToast(panel);
    expect(stub.callsAfterArm()).toContain('feat-other');
    expect(pendingPhases()).toEqual([]);
    expect(getOperationRegistry().writeRestriction(repoLockKey(repositoryUuid))).toBeUndefined();
    expect(headRevision()).toBe(before);
  });

  it('网络中断仍要回读：回读确认目标未变化时按未生效结算', async () => {
    const stub = makeRecordingWriteStub({
      svnmuccBody: `echo "svnmucc: E170013: Unable to connect to a repository at URL '${repoUrl}'" >&2\necho "svnmucc: E120108: Connection interrupted" >&2\nexit 1`,
    });
    vscodeMock.config['svnPath'] = stub.svnPath;
    const before = headRevision();
    const panel = await openPanel();
    await reachCreateConfirm(panel, 'feat-net-ok', 'branches');
    stub.arm();
    panel.sendIntent({ kind: 'confirmBrowserCreate' });
    await waitWriteFailedToast(panel);
    expect(stub.callsAfterArm()).toContain('feat-net-ok');
    expect(pendingPhases()).toEqual([]);
    expect(getOperationRegistry().writeRestriction(repoLockKey(repositoryUuid))).toBeUndefined();
    expect(headRevision()).toBe(before);
  });
});

describe('仓库浏览：竞争与失败', () => {
  it('确认后被他人创建同名节点：基线过期被拒绝并提示目标在确认后被修改，无额外修订', async () => {
    const before = headRevision();
    const panel = await openPanel();
    await reachCreateConfirm(panel, 'feat-race', 'branches');
    // 确认停留期间另一客户端创建同名目录（产生一个外部修订）：派发时的
    // BASE 已过期，本地服务端按受影响路径有变化拒绝（归类为确认后被修改）。
    lab.svn(['mkdir', '-q', '-m', 'other-client', `${repoUrl}/branches/feat-race`]);
    panel.sendIntent({ kind: 'confirmBrowserCreate' });
    await waitForToast(panel, t.modifiedAfterConfirmMessage);
    // 无额外修订：只有外部创建的那一条（svnmucc 单事务失败不产生修订）。
    expect(headRevision()).toBe(before + 1);
    // 目标内容是外部客户端创建的（该修订作者与说明都是外部客户端的）。
    const log = lab.svn(['log', '--xml', '-v', '-r', String(before + 1), '--', `${repoUrl}@${before + 1}`]);
    expect(log).toContain('other-client');
  });

  it('权限拒绝：不弹凭据补录框，记录被移除，提示无权限', async () => {
    const stubDir = makeStubBin({
      svn: 'exec svn "$@"',
      svnmucc: 'echo "svnmucc: E175013: Access to \'/svn/test/!svn/me\' forbidden" >&2\nexit 1',
    });
    vscodeMock.config['svnPath'] = join(stubDir, 'svn');
    const before = headRevision();
    const panel = await openPanel();
    panel.sendIntent({ kind: 'toggleBrowserNode', nodeId: nodeIdOf(panel, 'branches') });
    await waitForFrame(panel, 'feat<');
    await selectNode(panel, 'feat');
    panel.sendIntent({ kind: 'openBrowserDelete', nodeId: nodeIdOf(panel, 'feat') });
    await waitForFrame(panel, t.deleteConfirmTitle);
    panel.sendIntent({ kind: 'confirmBrowserDelete' });
    await waitForToast(panel, t.permissionDeniedMessage);
    // 不弹凭据补录框。
    expect(vscodeMock.inputBoxes).toBe(0);
    // 仓库未变、记录移除（回读确认目标仍在，按未生效结算）。
    expect(headRevision()).toBe(before);
    expect(getOperationRegistry().pendingForWcRoot(repoLockKey(repositoryUuid))).toHaveLength(0);
    expect(getOperationRegistry().writeRestriction(repoLockKey(repositoryUuid))).toBeUndefined();
  });

  it('未命中白名单的错误且目标已被他人改变：回读发现变化，转入未知并保持写入限制', async () => {
    // 未知错误不能断定提交没生效：目标的存在性与派发前不同，按结果未知结算。
    const stub = makeRecordingWriteStub({ svnmuccBody: `echo "svnmucc: E165001: something unexpected" >&2\nexit 1` });
    vscodeMock.config['svnPath'] = stub.svnPath;
    const before = headRevision();
    const panel = await openPanel();
    await reachCreateConfirm(panel, 'feat-unknown', 'branches');
    lab.svn(['cp', '-q', '-m', 'other-client', `${repoUrl}/trunk`, `${repoUrl}/branches/feat-unknown`]);
    stub.arm();
    panel.sendIntent({ kind: 'confirmBrowserCreate' });
    const toast = await waitWriteFailedToast(panel);
    expect(toast).toContain('E165001');
    expect(stub.callsAfterArm()).toContain('feat-unknown');
    expect(pendingPhases()).toEqual(['unknown']);
    expect(getOperationRegistry().writeRestriction(repoLockKey(repositoryUuid))).toBeDefined();
    expect(headRevision()).toBe(before + 1);
  });

  it('网络中断且目标回读也失败：保守转入未知，不按未生效结算', async () => {
    // 连接中断不在明确拒绝之列；回读又失败时无法确认目标现状，只能转入未知。
    const stub = makeRecordingWriteStub({
      svnmuccBody: `echo "svnmucc: E170013: Unable to connect to a repository at URL '${repoUrl}'" >&2\necho "svnmucc: E120108: Connection interrupted" >&2\nexit 1`,
      failReadOf: 'feat-net',
    });
    vscodeMock.config['svnPath'] = stub.svnPath;
    const before = headRevision();
    const panel = await openPanel();
    await reachCreateConfirm(panel, 'feat-net', 'branches');
    stub.arm();
    panel.sendIntent({ kind: 'confirmBrowserCreate' });
    await waitWriteFailedToast(panel);
    expect(stub.callsAfterArm()).toContain('feat-net');
    expect(pendingPhases()).toEqual(['unknown']);
    expect(getOperationRegistry().writeRestriction(repoLockKey(repositoryUuid))).toBeDefined();
    expect(headRevision()).toBe(before);
  });

  it('找不到 svnmucc：提示所需工具，浏览不受影响', async () => {
    const stubDir = makeStubBin({ svn: 'exec svn "$@"' });
    vscodeMock.config['svnPath'] = join(stubDir, 'svn');
    const panel = await openPanel();
    await selectNode(panel, 'trunk');
    panel.sendIntent({ kind: 'openBrowserBranchForm', nodeId: nodeIdOf(panel, 'trunk') });
    await waitForToast(panel, t.svnmuccMissingMessage);
    // 不进入表单（详情动作按钮仍在，表单字段不在）；浏览继续可用。
    expect(panel.lastRender()!.html).not.toContain(`data-field-id="${BROWSER_BRANCH_FIELD_MESSAGE}"`);
    await selectNode(panel, 'branches');
    expect(panel.lastRender()!.html).toContain('data-intent="openBrowserBranchForm"');
  });

  it.each([
    { code: 'E160020', detail: "Path '/branches/feat-rejected' already exists", toast: t.targetExistsMessage },
    { code: 'E160028', detail: "Directory '/branches' was out of date", toast: t.modifiedAfterConfirmMessage },
    { code: 'E175014', detail: "Precondition on '/branches/feat-rejected' failed", toast: t.stateChangedMessage },
    { code: 'E160013', detail: "File not found: revision 5. '/branches/nope'", toast: 'E160013' },
  ])('服务端以 $code 拒绝创建（请求的前提已不成立）：提示对应文案并撤回确认框', async ({ code, detail, toast }) => {
    const stub = makeRecordingWriteStub({
      svnmuccBody: `echo "svnmucc: ${code}: ${detail}" >&2\nexit 1`,
    });
    vscodeMock.config['svnPath'] = stub.svnPath;
    const before = headRevision();
    const panel = await openPanel();
    await reachCreateConfirm(panel, 'feat-rejected', 'branches');
    panel.sendIntent({ kind: 'confirmBrowserCreate' });
    await waitForToast(panel, toast);
    // 再按确认只会拿同一个过期 BASE 反复失败：确认框随之撤回，之后的确认意图不再派发。
    await waitUntil(() => confirmDialogId() === undefined, '被拒绝后确认框撤回');
    expectWriteIdle();
    panel.sendIntent({ kind: 'confirmBrowserCreate' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(stub.svnmuccCalls()).toHaveLength(1);
    expect(headRevision()).toBe(before);
    expect(pendingPhases()).toEqual([]);
  });

  it('服务端以基线过期拒绝删除：提示目标在确认后被修改并撤回确认框', async () => {
    const stub = makeRecordingWriteStub({
      svnmuccBody: `echo "svnmucc: E160028: Directory '/branches/feat' was out of date" >&2\nexit 1`,
    });
    vscodeMock.config['svnPath'] = stub.svnPath;
    const before = headRevision();
    const panel = await openPanel();
    panel.sendIntent({ kind: 'toggleBrowserNode', nodeId: nodeIdOf(panel, 'branches') });
    await waitForFrame(panel, 'feat<');
    await selectNode(panel, 'feat');
    panel.sendIntent({ kind: 'openBrowserDelete', nodeId: nodeIdOf(panel, 'feat') });
    await waitForFrame(panel, t.deleteConfirmTitle);
    panel.sendIntent({ kind: 'confirmBrowserDelete' });
    await waitForToast(panel, t.modifiedAfterConfirmMessage);
    await waitUntil(() => confirmDialogId() === undefined, '被拒绝后删除确认框撤回');
    expectWriteIdle();
    expect(lab.svn(['ls', '--', `${repoUrl}/branches@`])).toContain('feat');
    expect(headRevision()).toBe(before);
    expect(pendingPhases()).toEqual([]);
  });

  it.each([
    {
      kind: '认证失败',
      stderr: [
        "svnmucc: E170013: Unable to connect to a repository at URL 'it'",
        'svnmucc: E215004: No more credentials or we tried too many times. Authentication failed',
      ],
      toast: t.writeFailedMessage.split('{message}')[0],
    },
    {
      kind: '权限拒绝',
      stderr: ["svnmucc: E175013: Access to '/svn/test/!svn/me' forbidden"],
      toast: t.permissionDeniedMessage,
    },
    {
      kind: '连接中断',
      stderr: [
        "svnmucc: E170013: Unable to connect to a repository at URL 'it'",
        'svnmucc: E120108: Connection interrupted',
      ],
      toast: t.writeFailedMessage.split('{message}')[0],
    },
  ])('$kind：确认框保留，排除后可在同一确认框重试', async ({ stderr, toast }) => {
    const stub = makeRecordingWriteStub({
      svnmuccBody: `${stderr.map((line) => `echo "${line}" >&2`).join('\n')}\nexit 1`,
    });
    vscodeMock.config['svnPath'] = stub.svnPath;
    const before = headRevision();
    const panel = await openPanel();
    await reachCreateConfirm(panel, 'feat-retry', 'branches');
    const confirmId = confirmDialogId();
    expect(confirmId).toBeDefined();
    panel.sendIntent({ kind: 'confirmBrowserCreate' });
    await waitForToast(panel, toast);
    expectWriteIdle();
    // 认证、权限与连接失败不说明请求的前提变了：确认框原样保留，再次确认会重新派发。
    expect(confirmDialogId()).toBe(confirmId);
    panel.sendIntent({ kind: 'confirmBrowserCreate' });
    // 连接类失败结算前要回读目标：等到第二次失败提示且流程收尾。
    await waitUntil(() => panel.toasts().filter((message) => message.includes(toast)).length === 2, '再次确认重新派发');
    expectWriteIdle();
    expect(headRevision()).toBe(before);
    expect(pendingPhases()).toEqual([]);
  });

  it('根刷新读到比定格的 BASE 更新的修订后再确认创建：撤回确认框并提示，不派发', async () => {
    const stub = makeRecordingWriteStub({ svnmuccBody: 'exec svnmucc "$@"' });
    vscodeMock.config['svnPath'] = stub.svnPath;
    const before = headRevision();
    const panel = await openPanel();
    await reachCreateConfirm(panel, 'feat-stale', 'branches');
    // 确认停留期间他人提交了一个与目标路径无关的修订，用户刷新根节点看到了它：
    // 树里的 HEAD 已超过定格的 BASE。
    lab.svn(['mkdir', '-q', '-m', 'other-client', `${repoUrl}/tags/other`]);
    await refreshRootTo(panel, before + 1);
    panel.sendIntent({ kind: 'confirmBrowserCreate' });
    await waitForToast(panel, t.modifiedAfterConfirmMessage);
    await waitUntil(() => confirmDialogId() === undefined, '确认框撤回');
    expectWriteIdle();
    expect(stub.svnmuccCalls()).toEqual([]);
    expect(headRevision()).toBe(before + 1);
    expect(pendingPhases()).toEqual([]);
  });

  it('根刷新读到比定格的 BASE 更新的修订后再确认删除：撤回确认框并提示，不派发', async () => {
    const stub = makeRecordingWriteStub({ svnmuccBody: 'exec svnmucc "$@"' });
    vscodeMock.config['svnPath'] = stub.svnPath;
    const before = headRevision();
    const panel = await openPanel();
    panel.sendIntent({ kind: 'toggleBrowserNode', nodeId: nodeIdOf(panel, 'branches') });
    await waitForFrame(panel, 'feat<');
    await selectNode(panel, 'feat');
    panel.sendIntent({ kind: 'openBrowserDelete', nodeId: nodeIdOf(panel, 'feat') });
    await waitForFrame(panel, t.deleteConfirmTitle);
    lab.svn(['mkdir', '-q', '-m', 'other-client', `${repoUrl}/tags/other`]);
    await refreshRootTo(panel, before + 1);
    // 根刷新清空了展开状态：重新展开 branches，待删节点回到树里，范围复核才通过
    // （确认框里的 URL 同样以 feat 结尾，要按树行判断）。
    panel.sendIntent({ kind: 'toggleBrowserNode', nodeId: nodeIdOf(panel, 'branches') });
    await waitUntil(() => hasTreeNode(panel, 'feat'), '展开后 feat 行回到树里');
    panel.sendIntent({ kind: 'confirmBrowserDelete' });
    await waitForToast(panel, t.modifiedAfterConfirmMessage);
    await waitUntil(() => confirmDialogId() === undefined, '确认框撤回');
    expectWriteIdle();
    expect(stub.svnmuccCalls()).toEqual([]);
    expect(lab.svn(['ls', '--', `${repoUrl}/branches@`])).toContain('feat');
    expect(headRevision()).toBe(before + 1);
    expect(pendingPhases()).toEqual([]);
  });
});

/** 自定义父目录输入框当前是否可编辑（禁用时控件带 disabled）。 */
function customParentInputEnabled(panel: FakePanel): boolean {
  const html = panel.lastRender()?.html ?? '';
  const match = new RegExp(`<input type="text"[^>]*data-field-id="${BROWSER_BRANCH_FIELD_CUSTOM_PARENT}"[^>]*>`).exec(html);
  return match !== null && !match[0].includes(' disabled');
}

describe('仓库浏览：写流程的互斥、在途与收尾', () => {
  it('创建请求待确认时请求删除：确认框换成删除确认，之后发起创建、再请求删除都能换出来', async () => {
    const before = headRevision();
    const panel = await openPanel();
    await reachCreateConfirm(panel, 'feat-first', 'branches');
    expect(confirmDialogId()).toMatch(/^browser-create-confirm-/);
    // 展开 branches 取得可删节点。创建请求仍留在宿主（视图侧的确认框相当于已被
    // 用户关闭）：新的删除请求必须成为当前确认框。
    panel.sendIntent({ kind: 'toggleBrowserNode', nodeId: nodeIdOf(panel, 'branches') });
    await waitForFrame(panel, 'feat<');
    panel.sendIntent({ kind: 'openBrowserDelete', nodeId: nodeIdOf(panel, 'feat') });
    await waitUntil(() => confirmDialogId()?.startsWith('browser-delete-confirm-') === true, '确认框换成删除确认');
    expect(confirmDialogDetail()).toContain(`${repoUrl}/branches/feat`);
    // 改名后再次发起创建：确认框换回创建确认。
    panel.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_NAME, value: 'feat-second', inputRevision: 4 });
    panel.sendIntent({ kind: 'submitBrowserBranch' });
    await waitUntil(() => confirmDialogId()?.startsWith('browser-create-confirm-') === true, '确认框换回创建确认');
    expect(confirmDialogDetail()).toContain(`${repoUrl}/branches/feat-second`);
    // 再请求删除：仍能换出删除确认，不卡在上一个创建确认上。
    panel.sendIntent({ kind: 'openBrowserDelete', nodeId: nodeIdOf(panel, 'feat') });
    await waitUntil(() => confirmDialogId()?.startsWith('browser-delete-confirm-') === true, '再次请求删除换出删除确认');
    expect(headRevision()).toBe(before);
  });

  it('删除请求待确认时发起创建：确认框换成创建确认，确认后不残留删除确认', async () => {
    const panel = await openPanel();
    // 先打开创建表单填好（不提交），让删除请求先进入待确认。
    await selectNode(panel, 'trunk');
    panel.sendIntent({ kind: 'openBrowserBranchForm', nodeId: nodeIdOf(panel, 'trunk') });
    await waitForFrame(panel, `data-field-id="${BROWSER_BRANCH_FIELD_MESSAGE}"`);
    panel.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_NAME, value: 'feat-after-delete', inputRevision: 1 });
    panel.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_MESSAGE, value: '创建测试分支', inputRevision: 2 });
    panel.sendIntent({ kind: 'toggleBrowserNode', nodeId: nodeIdOf(panel, 'branches') });
    await waitForFrame(panel, 'feat<');
    panel.sendIntent({ kind: 'openBrowserDelete', nodeId: nodeIdOf(panel, 'feat') });
    await waitForFrame(panel, t.deleteConfirmTitle);
    expect(confirmDialogId()).toMatch(/^browser-delete-confirm-/);
    panel.sendIntent({ kind: 'submitBrowserBranch' });
    await waitUntil(() => confirmDialogId()?.startsWith('browser-create-confirm-') === true, '确认框换成创建确认');
    expect(confirmDialogDetail()).toContain(`${repoUrl}/branches/feat-after-delete`);
    // 确认创建只派发这一次创建：成功后不残留删除确认，被请求删除的节点仍在。
    const before = headRevision();
    panel.sendIntent({ kind: 'confirmBrowserCreate' });
    await waitForToast(panel, format(t.createdNotice, { path: '^/branches/feat-after-delete', revision: String(before + 1) }));
    await waitUntil(() => confirmDialogId() === undefined, '成功后确认框撤去');
    expect(lab.svn(['ls', '--', `${repoUrl}/branches@`])).toContain('feat');
    expect(headRevision()).toBe(before + 1);
  });

  it('写入在途时关闭面板并重开到另一目标：完成后只提示结果，新会话的草稿、待确认请求与树保持不变', async () => {
    const stub = makeHoldableStub();
    vscodeMock.config['svnPath'] = stub.svnPath;
    const before = headRevision();
    const panelA = await openPanel();
    await reachCreateConfirm(panelA, 'feat-a', 'branches');
    stub.holdSvnmucc();
    try {
      panelA.sendIntent({ kind: 'confirmBrowserCreate' });
      await stub.waitSvnmuccHeld();
      expectWriteRunning(true);
      // 写入还在途：关闭面板，重开到同一仓库的另一棵子树。
      panelA.dispose();
      await waitUntil(() => inspectPanel('browse') === undefined, '面板已关闭');
      const tagsUrl = `${repoUrl}/tags`;
      await openBrowsePanel({ source: 'remote', url: tagsUrl });
      await waitUntil(
        () => browseSessionSnapshot().entryUrl === tagsUrl && browseSessionSnapshot().rootPhase === 'ready',
        '新目标加载完成',
      );
      const panelB = vscodeMock.panels.at(-1)!;
      // 新会话里建立起它自己的草稿与待确认请求。
      await selectNode(panelB, 'tags');
      panelB.sendIntent({ kind: 'openBrowserBranchForm', nodeId: nodeIdOf(panelB, 'tags') });
      await waitForFrame(panelB, `data-field-id="${BROWSER_BRANCH_FIELD_MESSAGE}"`);
      panelB.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_NAME, value: 'feat-in-b', inputRevision: 1 });
      panelB.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_PARENT, value: 'tags', inputRevision: 2 });
      panelB.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_MESSAGE, value: '新目标的分支', inputRevision: 3 });
      panelB.sendIntent({ kind: 'submitBrowserBranch' });
      await waitUntil(() => confirmDialogId()?.startsWith('browser-create-confirm-') === true, '新会话的创建确认框');
      const confirmId = confirmDialogId();
      expect(confirmDialogDetail()).toContain(`${tagsUrl}/feat-in-b`);
      const treeBefore = browseSessionSnapshot();
      stub.release();
      // 结果提示送达当前面板（旧面板已销毁）。
      await waitForToast(panelB, format(t.createdNotice, { path: '^/branches/feat-a', revision: String(before + 1) }));
      // 再推一帧看宿主的真实状态：新会话的表单、确认框与树都不被旧流程改动。
      const revisionBefore = inspectPanel('browse')!.revision;
      panelB.sendIntent({ kind: 'selectBrowserNode', nodeId: nodeIdOf(panelB, 'tags') });
      await waitUntil(() => (inspectPanel('browse')?.revision ?? 0) > revisionBefore, '新会话重新渲染');
      expect(confirmDialogId()).toBe(confirmId);
      expect(panelB.lastRender()!.html).toContain(`data-field-id="${BROWSER_BRANCH_FIELD_MESSAGE}"`);
      expect(browseSessionSnapshot()).toEqual(treeBefore);
      expectWriteIdle();
    } finally {
      stub.release();
    }
    expect(headRevision()).toBe(before + 1);
    expect(pendingPhases()).toEqual([]);
  });

  it('旧流程收尾不清掉新会话置上的在途：面板关闭重开后，新会话自己的写流程照常保持在途直到结束', async () => {
    const stub = makeHoldableStub();
    vscodeMock.config['svnPath'] = stub.svnPath;
    const before = headRevision();
    const panelA = await openPanel();
    await reachCreateConfirm(panelA, 'feat-old', 'branches');
    stub.holdSvnmucc();
    try {
      panelA.sendIntent({ kind: 'confirmBrowserCreate' });
      await stub.waitSvnmuccHeld();
      panelA.dispose();
      await waitUntil(() => inspectPanel('browse') === undefined, '面板已关闭');
      const tagsUrl = `${repoUrl}/tags`;
      await openBrowsePanel({ source: 'remote', url: tagsUrl });
      await waitUntil(
        () => browseSessionSnapshot().entryUrl === tagsUrl && browseSessionSnapshot().rootPhase === 'ready',
        '新目标加载完成',
      );
      const panelB = vscodeMock.panels.at(-1)!;
      // 新会话自己发起一个写流程（提交表单），把它的远端读取挂起。
      await selectNode(panelB, 'tags');
      panelB.sendIntent({ kind: 'openBrowserBranchForm', nodeId: nodeIdOf(panelB, 'tags') });
      await waitForFrame(panelB, `data-field-id="${BROWSER_BRANCH_FIELD_MESSAGE}"`);
      panelB.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_NAME, value: 'feat-new', inputRevision: 1 });
      panelB.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_PARENT, value: 'tags', inputRevision: 2 });
      panelB.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_MESSAGE, value: '新会话的分支', inputRevision: 3 });
      stub.holdSvn();
      panelB.sendIntent({ kind: 'submitBrowserBranch' });
      await stub.waitSvnHeld();
      expectWriteRunning(true);
      // 旧会话的写入完成：它的收尾不得清掉新会话的在途。
      stub.releaseSvnmucc();
      await waitForToast(panelB, format(t.createdNotice, { path: '^/branches/feat-old', revision: String(before + 1) }));
      const revisionBefore = inspectPanel('browse')!.revision;
      panelB.sendIntent({ kind: 'selectBrowserNode', nodeId: nodeIdOf(panelB, 'tags') });
      await waitUntil(() => (inspectPanel('browse')?.revision ?? 0) > revisionBefore, '新会话重新渲染');
      expectWriteRunning(true);
      // 新会话的流程放行后照常走到确认框。
      stub.releaseSvn();
      await waitForFrame(panelB, t.branchConfirmTitle);
      expect(confirmDialogDetail()).toContain(`${tagsUrl}/feat-new`);
      expectWriteIdle();
    } finally {
      stub.release();
    }
    expect(pendingPhases()).toEqual([]);
  });

  it('写入在途时刷新根节点（读请求票据更换）：完成后草稿与确认框照常清掉，面板恢复可操作，新节点出现在树里', async () => {
    const stub = makeHoldableStub();
    vscodeMock.config['svnPath'] = stub.svnPath;
    const before = headRevision();
    const panel = await openPanel();
    await reachCreateConfirm(panel, 'feat-refresh', 'branches');
    stub.holdSvnmucc();
    try {
      panel.sendIntent({ kind: 'confirmBrowserCreate' });
      await stub.waitSvnmuccHeld();
      expectWriteRunning(true);
      // 写入还在途时刷新根节点：根刷新在忙碌行放行，会更换读请求票据。
      const rootRefresh = /data-intent="refreshBrowserNode"[^>]*data-node-id="([^"]*)"/.exec(panel.lastRender()?.html ?? '');
      expect(rootRefresh).not.toBeNull();
      const readsBefore = countRepoRootBaseReads(stub.calls());
      panel.sendIntent({ kind: 'refreshBrowserNode', nodeId: rootRefresh![1] });
      await waitUntil(() => countRepoRootBaseReads(stub.calls()) > readsBefore, '根节点重新读取');
      await waitUntil(() => browseSessionSnapshot().rootPhase === 'ready', '根刷新完成');
      expectWriteRunning(true);
      stub.release();
      await waitForToast(panel, format(t.createdNotice, { path: '^/branches/feat-refresh', revision: String(before + 1) }));
      // 面板与模型没有更换：收尾照常清理本次写流程的草稿与确认框。
      await waitUntil(() => confirmDialogId() === undefined, '成功后确认框撤去');
      expect(panel.lastRender()?.html ?? '').not.toContain(`data-field-id="${BROWSER_BRANCH_FIELD_MESSAGE}"`);
      expectWriteIdle();
      // 树按当前会话刷新并定位到新建的节点。
      await waitForFrame(panel, 'feat-refresh');
    } finally {
      stub.release();
    }
    expect(headRevision()).toBe(before + 1);
    expect(pendingPhases()).toEqual([]);
  });

  it('派发前建临时目录失败：在途复位、提示失败，操作登记不留记录', async () => {
    const panel = await openPanel();
    await reachCreateConfirm(panel, 'feat-tmp', 'branches');
    vi.mocked(mkdtempSync).mockImplementationOnce(() => {
      throw new Error('EACCES: permission denied, mkdtemp \'/tmp/svn-anywhere-repowrite-xxxxxx\'');
    });
    panel.sendIntent({ kind: 'confirmBrowserCreate' });
    const toast = await waitWriteFailedToast(panel);
    expect(toast).toContain('EACCES');
    expectWriteIdle();
    await vi.waitFor(() => expect(pendingPhases()).toEqual([]));
    expect(getOperationRegistry().writeRestriction(repoLockKey(repositoryUuid))).toBeUndefined();
    // 命令根本没有发出。
    expect(browseChannelLines().join('\n')).not.toMatch(/svnmucc --non-interactive/);
  });

  it('派发前写说明文件失败：在途复位、提示失败，操作登记不留记录，同仓库可以重新发起', async () => {
    const before = headRevision();
    const panel = await openPanel();
    await reachCreateConfirm(panel, 'feat-msg', 'branches');
    vi.mocked(writeFileSync).mockImplementationOnce(() => {
      throw new Error('EACCES: permission denied, open \'/tmp/svn-anywhere-repowrite-xxxxxx/message.txt\'');
    });
    panel.sendIntent({ kind: 'confirmBrowserCreate' });
    const toast = await waitWriteFailedToast(panel);
    expect(toast).toContain('EACCES');
    expectWriteIdle();
    await vi.waitFor(() => expect(pendingPhases()).toEqual([]));
    expect(getOperationRegistry().writeRestriction(repoLockKey(repositoryUuid))).toBeUndefined();
    expect(browseChannelLines().join('\n')).not.toMatch(/svnmucc --non-interactive/);
    // 确认框仍在且可确认：同仓库的写入口没有被上一条记录占住。
    panel.sendIntent({ kind: 'confirmBrowserCreate' });
    await waitForToast(panel, format(t.createdNotice, { path: '^/branches/feat-msg', revision: String(before + 1) }));
    expect(headRevision()).toBe(before + 1);
    expect(pendingPhases()).toEqual([]);
  });

  it('提交表单的远端读取挂起期间再次提交、再请求删除：不进入第二个流程', async () => {
    const before = headRevision();
    const stub = makeHoldableStub();
    vscodeMock.config['svnPath'] = stub.svnPath;
    const panel = await openPanel();
    await selectNode(panel, 'trunk');
    panel.sendIntent({ kind: 'openBrowserBranchForm', nodeId: nodeIdOf(panel, 'trunk') });
    await waitForFrame(panel, `data-field-id="${BROWSER_BRANCH_FIELD_MESSAGE}"`);
    panel.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_NAME, value: 'feat-hold', inputRevision: 1 });
    panel.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_MESSAGE, value: '创建测试分支', inputRevision: 2 });
    panel.sendIntent({ kind: 'toggleBrowserNode', nodeId: nodeIdOf(panel, 'branches') });
    await waitForFrame(panel, 'feat<');
    const featId = nodeIdOf(panel, 'feat');
    // 打开面板时根节点的 info 也是一次仓库根 HEAD 读取，只比较挂起之后的增量。
    const readsBefore = countRepoRootBaseReads(stub.calls());
    stub.holdSvn();
    try {
      panel.sendIntent({ kind: 'submitBrowserBranch' });
      await stub.waitSvnHeld();
      const reads = countRepoRootBaseReads(stub.calls()) - readsBefore;
      expect(reads).toBe(1);
      panel.sendIntent({ kind: 'submitBrowserBranch' });
      panel.sendIntent({ kind: 'openBrowserDelete', nodeId: featId });
      await new Promise((resolve) => setTimeout(resolve, 300));
      // 第二次提交与删除请求都没有进入流程（没有再读 BASE）；远端读取期间面板在途。
      expect(countRepoRootBaseReads(stub.calls()) - readsBefore).toBe(reads);
      expectWriteRunning(true);
      expect(inspectPanel('browse')?.state?.confirmDialog).toBeUndefined();
    } finally {
      stub.release();
    }
    // 放行后只有这一次创建请求走到确认框，确认按钮可用。
    await waitForFrame(panel, t.branchConfirmTitle);
    expect(confirmDialogDetail()).toContain(`${repoUrl}/branches/feat-hold`);
    expectWriteIdle();
    panel.sendIntent({ kind: 'confirmBrowserCreate' });
    await waitForToast(panel, format(t.createdNotice, { path: '^/branches/feat-hold', revision: String(before + 1) }));
    expect(headRevision()).toBe(before + 1);
  });

  it('确认创建后从登记操作起面板就在途，直到流程结束', async () => {
    const before = headRevision();
    const panel = await openPanel();
    await reachCreateConfirm(panel, 'feat-reg', 'branches');
    // 把登记入口挡在完成之前，观察「登记中」这段窗口。
    const registry = getOperationRegistry();
    const begin = registry.begin.bind(registry);
    let unblock = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const beginSpy = vi.spyOn(registry, 'begin').mockImplementation(async (params) => {
      await gate;
      return begin(params);
    });
    panel.sendIntent({ kind: 'confirmBrowserCreate' });
    try {
      await waitUntil(() => beginSpy.mock.calls.length > 0, '登记入口被调用');
      expectWriteRunning(true);
    } finally {
      unblock();
    }
    await waitForToast(panel, format(t.createdNotice, { path: '^/branches/feat-reg', revision: String(before + 1) }));
    expectWriteIdle();
    expect(pendingPhases()).toEqual([]);
  });

  it('手动输入过父目录后切回下拉再提交：用的是下拉选中的父目录', async () => {
    const before = headRevision();
    const panel = await openPanel();
    await selectNode(panel, 'trunk');
    panel.sendIntent({ kind: 'openBrowserBranchForm', nodeId: nodeIdOf(panel, 'trunk') });
    await waitForFrame(panel, `data-field-id="${BROWSER_BRANCH_FIELD_MESSAGE}"`);
    // 切到「手动输入」并输入一个自定义父目录，再切回下拉的 tags。
    panel.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_PARENT, value: '__custom__', inputRevision: 1 });
    panel.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_CUSTOM_PARENT, value: 'releases/manual-dir', inputRevision: 2 });
    panel.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_PARENT, value: 'tags', inputRevision: 3 });
    // 切回下拉后自定义输入框已禁用：残留的手选值用户看不到。
    await waitUntil(() => !customParentInputEnabled(panel), '自定义父目录输入框禁用');
    panel.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_NAME, value: 'feat-e', inputRevision: 4 });
    panel.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_MESSAGE, value: '创建测试分支', inputRevision: 5 });
    panel.sendIntent({ kind: 'submitBrowserBranch' });
    await waitForFrame(panel, t.branchConfirmTitle);
    expect(confirmDialogDetail()).toContain(`${t.branchConfirmParent}：^/tags`);
    expect(confirmDialogDetail()).toContain(`${repoUrl}/tags/feat-e`);
    expect(confirmDialogDetail()).not.toContain('manual-dir');
    panel.sendIntent({ kind: 'confirmBrowserCreate' });
    await waitForToast(panel, format(t.createdNotice, { path: '^/tags/feat-e', revision: String(before + 1) }));
    expect(headRevision()).toBe(before + 1);
  });

  it('写入在途时发起的根读取尚未返回：写成功后取消它并重新读取 HEAD，新节点出现在树里', async () => {
    const stub = makeHoldableStub();
    vscodeMock.config['svnPath'] = stub.svnPath;
    const before = headRevision();
    const panel = await openPanel();
    await reachCreateConfirm(panel, 'feat-refresh', 'branches');
    stub.holdSvnmucc();
    try {
      panel.sendIntent({ kind: 'confirmBrowserCreate' });
      await stub.waitSvnmuccHeld();
      expectWriteRunning(true);
      // 写入还在途时刷新根节点，并让这次根读取一直不返回：树已清空、根读取在途。
      stub.holdSvn();
      const rootRefresh = /data-intent="refreshBrowserNode"[^>]*data-node-id="([^"]*)"/.exec(panel.lastRender()?.html ?? '');
      expect(rootRefresh).not.toBeNull();
      panel.sendIntent({ kind: 'refreshBrowserNode', nodeId: rootRefresh![1] });
      await stub.waitSvnHeld();
      expect(browseSessionSnapshot().nodeCount).toBe(0);
      const readsBefore = countRepoRootBaseReads(stub.calls());
      stub.releaseSvnmucc();
      await waitForToast(panel, format(t.createdNotice, { path: '^/branches/feat-refresh', revision: String(before + 1) }));
      // 写成功后的整树刷新不依赖树里还有根节点：在途的根读取被取消，重新读一次 HEAD。
      await waitUntil(() => countRepoRootBaseReads(stub.calls()) > readsBefore, '写成功后根节点被重新读取');
      await waitUntil(() => confirmDialogId() === undefined, '成功后确认框撤去');
      expectWriteIdle();
      stub.releaseSvn();
      await waitForFrame(panel, 'feat-refresh');
      await waitForFrame(panel, format(t.selectedSummary, { name: 'feat-refresh' }));
    } finally {
      stub.release();
    }
    expect(headRevision()).toBe(before + 1);
    expect(pendingPhases()).toEqual([]);
  });

  it('被明确拒绝的流程收尾时只提示结果，不撤回重开后新会话自己的待确认请求', async () => {
    const stub = makeHoldableStub({
      svnmuccBody: `echo "svnmucc: E160028: Directory '/branches' was out of date" >&2\nexit 1`,
    });
    vscodeMock.config['svnPath'] = stub.svnPath;
    const panelA = await openPanel();
    await reachCreateConfirm(panelA, 'feat-rejected', 'branches');
    stub.holdSvnmucc();
    try {
      panelA.sendIntent({ kind: 'confirmBrowserCreate' });
      await stub.waitSvnmuccHeld();
      expectWriteRunning(true);
      panelA.dispose();
      await waitUntil(() => inspectPanel('browse') === undefined, '面板已关闭');
      const tagsUrl = `${repoUrl}/tags`;
      await openBrowsePanel({ source: 'remote', url: tagsUrl });
      await waitUntil(
        () => browseSessionSnapshot().entryUrl === tagsUrl && browseSessionSnapshot().rootPhase === 'ready',
        '新目标加载完成',
      );
      const panelB = vscodeMock.panels.at(-1)!;
      // 新会话里建立起它自己的草稿与待确认请求。
      await selectNode(panelB, 'tags');
      panelB.sendIntent({ kind: 'openBrowserBranchForm', nodeId: nodeIdOf(panelB, 'tags') });
      await waitForFrame(panelB, `data-field-id="${BROWSER_BRANCH_FIELD_MESSAGE}"`);
      panelB.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_NAME, value: 'feat-in-b', inputRevision: 1 });
      panelB.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_PARENT, value: 'tags', inputRevision: 2 });
      panelB.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_MESSAGE, value: '新目标的分支', inputRevision: 3 });
      panelB.sendIntent({ kind: 'submitBrowserBranch' });
      await waitUntil(() => confirmDialogId()?.startsWith('browser-create-confirm-') === true, '新会话的创建确认框');
      const confirmId = confirmDialogId();
      stub.release();
      // 旧流程以基线过期被拒：它的收尾只提示，不动新会话的待确认请求。
      await waitForToast(panelB, t.modifiedAfterConfirmMessage);
      // 再推一帧看宿主的真实状态。
      const revisionBefore = inspectPanel('browse')!.revision;
      panelB.sendIntent({ kind: 'selectBrowserNode', nodeId: nodeIdOf(panelB, 'tags') });
      await waitUntil(() => (inspectPanel('browse')?.revision ?? 0) > revisionBefore, '新会话重新渲染');
      expect(confirmDialogId()).toBe(confirmId);
      expectWriteIdle();
    } finally {
      stub.release();
    }
    expect(pendingPhases()).toEqual([]);
  });

  it('读取父目录候选挂起期间再点「创建」或请求删除：只读取一次，不进入第二个流程', async () => {
    const stub = makeHoldableStub();
    vscodeMock.config['svnPath'] = stub.svnPath;
    const panel = await openPanel();
    panel.sendIntent({ kind: 'toggleBrowserNode', nodeId: nodeIdOf(panel, 'branches') });
    await waitForFrame(panel, 'feat<');
    const featId = nodeIdOf(panel, 'feat');
    await selectNode(panel, 'trunk');
    const listsBefore = countRepoRootLists(stub.calls());
    const basesBefore = countRepoRootBaseReads(stub.calls());
    stub.holdSvn();
    try {
      panel.sendIntent({ kind: 'openBrowserBranchForm', nodeId: nodeIdOf(panel, 'trunk') });
      await stub.waitSvnHeld();
      // 连点另一个目录的「创建」、请求删除都不得进入第二个流程。
      panel.sendIntent({ kind: 'openBrowserBranchForm', nodeId: nodeIdOf(panel, 'branches') });
      panel.sendIntent({ kind: 'openBrowserDelete', nodeId: featId });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(countRepoRootLists(stub.calls()) - listsBefore).toBe(1);
      expect(countRepoRootBaseReads(stub.calls())).toBe(basesBefore);
      expectWriteRunning(true);
    } finally {
      stub.release();
    }
    // 放行后只有先点的那份表单：来源仍是 trunk。
    await waitForFrame(panel, `data-field-id="${BROWSER_BRANCH_FIELD_MESSAGE}"`);
    expectWriteIdle();
    expect((panel.lastRender()!.html.match(/data-field-id="browse-branch-name"/g) ?? []).length).toBe(1);
    panel.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_NAME, value: 'feat-once', inputRevision: 1 });
    panel.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_MESSAGE, value: '创建测试分支', inputRevision: 2 });
    panel.sendIntent({ kind: 'submitBrowserBranch' });
    await waitForFrame(panel, t.branchConfirmTitle);
    expect(confirmDialogDetail()).toContain(`${t.branchConfirmSourceUrl}：${repoUrl}/trunk`);
  });

  it('表单输入同步后推帧的 formRevision 跟上输入序号；取消草稿再重开时递增', async () => {
    const panel = await openPanel();
    await selectNode(panel, 'trunk');
    panel.sendIntent({ kind: 'openBrowserBranchForm', nodeId: nodeIdOf(panel, 'trunk') });
    await waitForFrame(panel, `data-field-id="${BROWSER_BRANCH_FIELD_MESSAGE}"`);
    panel.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_NAME, value: 'feat-rev', inputRevision: 7 });
    panel.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_MESSAGE, value: '创建测试分支', inputRevision: 8 });
    // 视图只丢弃 formRevision 不小于其输入序号的本地输入。
    await waitUntil(() => panel.lastRender()!.formRevision >= 8, '推帧的 formRevision 跟上输入序号');
    // 取消草稿：表单随帧撤去，重开时是空表单，序号递增才会盖过视图本地的旧输入。
    panel.sendIntent({ kind: 'cancelBrowserWrite' });
    await waitUntil(() => panel.lastRender()!.formRevision > 8, '取消草稿后 formRevision 递增');
    const afterCancel = panel.lastRender()!.formRevision;
    panel.sendIntent({ kind: 'openBrowserBranchForm', nodeId: nodeIdOf(panel, 'trunk') });
    await waitForFrame(panel, `data-field-id="${BROWSER_BRANCH_FIELD_MESSAGE}"`);
    expect(panel.lastRender()!.formRevision).toBeGreaterThan(afterCancel);
  });

  it('切离「自定义」父目录后推帧的 formRevision 跟上这次切换：视图不再回填旧的手选路径', async () => {
    const panel = await openPanel();
    await selectNode(panel, 'trunk');
    panel.sendIntent({ kind: 'openBrowserBranchForm', nodeId: nodeIdOf(panel, 'trunk') });
    await waitForFrame(panel, `data-field-id="${BROWSER_BRANCH_FIELD_MESSAGE}"`);
    panel.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_PARENT, value: '__custom__', inputRevision: 1 });
    panel.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_CUSTOM_PARENT, value: 'releases/manual-dir', inputRevision: 2 });
    panel.sendIntent({ kind: 'syncInput', fieldId: BROWSER_BRANCH_FIELD_PARENT, value: 'tags', inputRevision: 3 });
    // 宿主清空手选值的那一帧要确认到这次切换（输入序号 3），视图才丢弃
    // 旧的手选路径（输入序号 2），不再把它回填回来。
    await waitUntil(() => panel.lastRender()!.formRevision >= 3, '切离自定义后的帧跟上输入序号');
  });

  it('浏览根是仓库子目录、目标创建在子树之外：不登记树定位，成功提示仍用仓库相对路径', async () => {
    // trunk 下也有 branches/draft：与目标的仓库相对路径同名，但不是这次创建的节点。
    lab.svn(['mkdir', '-q', '-m', 'nested', `${repoUrl}/trunk/branches`, `${repoUrl}/trunk/branches/draft`]);
    const before = headRevision();
    await openBrowsePanel({ source: 'remote', url: `${repoUrl}/trunk` });
    const panel = await waitForPanelFrame((html) => html.includes('hello.txt'));
    await reachCreateConfirm(panel, 'draft', 'branches');
    panel.sendIntent({ kind: 'confirmBrowserCreate' });
    await waitForToast(panel, format(t.createdNotice, { path: '^/branches/draft', revision: String(before + 1) }));
    // 整树刷新读到新 HEAD、根目录读完之后，不选中 trunk 下同相对路径的无关节点。
    await waitForFrame(panel, format(t.snapshotBadge, { revision: String(before + 1) }));
    await waitForFrame(panel, 'hello.txt');
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(browseSessionSnapshot().selectedKey).not.toBe(`${repoUrl}/trunk/branches/draft`);
    expect(panel.lastRender()?.html ?? '').not.toContain(format(t.selectedSummary, { name: 'draft' }));
    expect(headRevision()).toBe(before + 1);
  });
});
