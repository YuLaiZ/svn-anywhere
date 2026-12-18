/**
 * 面板宿主测试（mock vscode）：HTML 骨架（CSP/nonce/asWebviewUri）、
 * 消息校验与会话代次、请求去重、忙碌拒绝、复用 reveal、dispose 清理。
 *
 * M4 增补：读请求代次（beginReadRequest/isReadRequestCurrent 的会话
 * 归属与过期规则）、写锁时切换目标拒绝（blockSwitchWhenWriteLocked，
 * M1-M3 既有行为不变）、P5/P6/P7 门禁经宿主守卫与 DOM 注入生效。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface FakePanel {
  viewType: string;
  title: string;
  html: string;
  posted: unknown[];
  revealed: number;
  disposed: boolean;
  reveal(): void;
  dispose(): void;
  receive(raw: unknown): Promise<void> | void;
  fireDispose(): void;
  onDidReceiveMessageHandler?: (raw: unknown) => unknown;
}

const panelsCreated: FakePanel[] = [];

function makeFakePanel(viewType: string, title: string): FakePanel {
  let disposeHandler: (() => void) | undefined;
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
      if (panel.disposed) {
        return;
      }
      panel.disposed = true;
      disposeHandler?.();
    },
    receive(raw) {
      return panel.onDidReceiveMessageHandler?.(raw) as void | Promise<void>;
    },
    fireDispose() {
      panel.dispose();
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
      panel.posted.push(message);
      return Promise.resolve(true);
    },
    asWebviewUri: (uri: { toString(): string }) => ({ toString: () => `vscode-webview://test${uri.toString()}` }),
    cspSource: 'vscode-webview-test:',
    onDidReceiveMessage(handler: (raw: unknown) => unknown) {
      panel.onDidReceiveMessageHandler = handler;
      return { dispose: () => { panel.onDidReceiveMessageHandler = undefined; } };
    },
  };
  (panel as unknown as { onDidDispose: unknown }).onDidDispose = (handler: () => void) => {
    disposeHandler = handler;
    return { dispose: () => { disposeHandler = undefined; } };
  };
  return panel;
}

const vscodeMock = vi.hoisted(() => ({
  ViewColumn: { Active: 1 },
}));

vi.mock('vscode', () => ({
  ViewColumn: vscodeMock.ViewColumn,
  Uri: {
    file: (path: string) => ({ scheme: 'file', path, toString: () => `file://${path}`, fsPath: path }),
    joinPath: (base: { toString(): string }, ...parts: string[]) => ({
      scheme: 'file',
      path: [base.toString().replace('file://', ''), ...parts].join('/'),
      toString: () => `file://${[base.toString().replace('file://', ''), ...parts].join('/')}`,
      fsPath: [base.toString().replace('file://', ''), ...parts].join('/'),
    }),
  },
  window: {
    createWebviewPanel: (viewType: string, title: string) => {
      const panel = makeFakePanel(viewType, title);
      panelsCreated.push(panel);
      return panel;
    },
    createOutputChannel: () => ({
      appendLine: () => {},
      show: () => {},
      dispose: () => {},
    }),
  },
  workspace: {
    onDidCloseTextDocument: () => ({ dispose: () => {} }),
  },
}));

import { createPanel, injectViewMessage, inspectPanel, panelHtmlTemplate, panelIds, resetPanelRegistry } from '../src/host/panel/host';
import { createP3Gates, createP4Gates, createP5Gates, createP6Gates, createP7Gates } from '../src/host/panel/gates';
import type { LazyTreeSpec, ListSpec, PanelState, TableSpec } from '../src/host/panel/state';

const context = {
  extensionUri: { toString: () => 'file:///ext' } as never,
  subscriptions: [] as Array<{ dispose(): void }>,
};

function state(patch: Partial<PanelState> = {}): PanelState {
  return {
    sessionId: 's1',
    title: '面板',
    targetLabel: 'wc',
    revision: 0,
    formRevision: 0,
    busy: false,
    banners: [],
    ...patch,
  };
}

const renderMessage = (posted: unknown[]) =>
  posted.filter((m) => (m as { type?: string }).type === 'render').at(-1);
const toastMessages = (posted: unknown[]) =>
  posted.filter((m) => (m as { type?: string }).type === 'toast') as Array<{ message: string }>;

beforeEach(() => {
  resetPanelRegistry();
  panelsCreated.length = 0;
  context.subscriptions = [];
});

describe('面板创建与 HTML 骨架', () => {
  it('createPanel 注入 CSP + nonce + asWebviewUri 骨架', () => {
    const handle = createPanel('t1', { title: 'T' }, { onIntent: () => {} }, context);
    const panel = panelsCreated[0];
    expect(panel).toBeDefined();
    expect(panel.html).toContain("default-src 'none'");
    expect(panel.html).toContain('img-src vscode-webview-test: data:');
    expect(panel.html).toContain("style-src vscode-webview-test: 'unsafe-inline'");
    expect(panel.html).toMatch(/script-src 'nonce-[0-9a-f]{24,}'/);
    expect(panel.html).toContain('src="vscode-webview://testfile:///ext/media/panel.js"');
    expect(panel.html).toContain('href="vscode-webview://testfile:///ext/media/panel.css"');
    expect(handle.sessionId).not.toBe('');
    handle.dispose();
  });

  it('两次 nonce 不同（每次创建随机）', () => {
    const h1 = createPanel('t1', { title: 'T' }, { onIntent: () => {} }, context);
    h1.dispose();
    const h2 = createPanel('t1', { title: 'T' }, { onIntent: () => {} }, context);
    const nonceOf = (html: string) => html.match(/nonce-([0-9a-f]+)/)?.[1];
    expect(nonceOf(panelsCreated[0].html)).not.toBe(nonceOf(panelsCreated[1].html));
    h2.dispose();
  });
});

describe('消息链路', () => {
  it('ready 后推送当前状态 render（幂等，隐藏重建同链路）', async () => {
    const intents: unknown[] = [];
    const handle = createPanel('t1', { title: 'T' }, { onIntent: (intent) => { intents.push(intent); } }, context);
    handle.update(state({ sessionId: handle.sessionId }));
    const panel = panelsCreated[0];
    panel.posted.length = 0;
    await panel.receive({ type: 'ready', protocolVersion: 1 });
    const first = renderMessage(panel.posted) as { revision: number; html: string };
    expect(first.html).toContain('class="panel"');
    await panel.receive({ type: 'ready', protocolVersion: 1 });
    const second = renderMessage(panel.posted) as { revision: number };
    expect(second.revision).toBe(first.revision + 1);
    handle.dispose();
  });

  it('update 携带旧会话 ID 时丢弃（迟到结果不写入新目标）', () => {
    const handle = createPanel('t1', { title: 'T' }, { onIntent: () => {} }, context);
    handle.update(state({ sessionId: handle.sessionId }), 'wrong-session');
    expect(renderMessage(panelsCreated[0].posted)).toBeUndefined();
    handle.dispose();
  });

  it('update 的状态快照属于其他会话时丢弃（切换窗口内旧快照不上屏）', () => {
    const handle = createPanel('t1', { title: 'T' }, { onIntent: () => {} }, context);
    handle.update(state());
    expect(renderMessage(panelsCreated[0].posted)).toBeUndefined();
    handle.dispose();
  });

  it('switchSession 后 ready 不重推上一个目标的旧快照', async () => {
    const handle = createPanel('t1', { title: 'T' }, { onIntent: () => {} }, context);
    handle.update(state({ sessionId: handle.sessionId, targetLabel: '旧目标' }));
    const panel = panelsCreated[0];
    const nextSessionId = handle.switchSession();
    expect(nextSessionId).toBeTypeOf('string');
    panel.posted.length = 0;
    await panel.receive({ type: 'ready', protocolVersion: 1 });
    expect(renderMessage(panel.posted)).toBeUndefined();
    // 新会话的帧照常上屏。
    handle.update(state({ sessionId: nextSessionId!, targetLabel: '新目标' }));
    expect(String((renderMessage(panel.posted) as { html?: string }).html)).toContain('新目标');
    handle.dispose();
  });

  it('dispose 后不再发送任何消息', () => {
    const handle = createPanel('t1', { title: 'T' }, { onIntent: () => {} }, context);
    handle.update(state({ sessionId: handle.sessionId }));
    handle.dispose();
    panelsCreated[0].posted.length = 0;
    handle.update(state({ sessionId: handle.sessionId }));
    expect(panelsCreated[0].posted).toHaveLength(0);
  });

  it('appendTreeNodes 只追加片段：revision 与 render 共用单调序列、会话一致', async () => {
    const handle = createPanel('t1', { title: 'T' }, { onIntent: () => {} }, context);
    handle.update(state({ sessionId: handle.sessionId }));
    const panel = panelsCreated[0];
    const render = renderMessage(panel.posted) as { revision: number; sessionId: string };
    expect(panel.posted).toHaveLength(1);
    const snapshot = state({ sessionId: handle.sessionId, targetLabel: '追加快照' });
    handle.appendTreeNodes(
      'browse:b1',
      '<div class="tree-node" role="treeitem">f41</div>',
      snapshot,
    );
    expect(panel.posted).toHaveLength(2);
    const append = panel.posted[1] as {
      type: string;
      protocolVersion: number;
      sessionId: string;
      revision: number;
      target: string;
      html: string;
    };
    expect(append.type).toBe('append');
    expect(append.protocolVersion).toBe(1);
    expect(append.sessionId).toBe(handle.sessionId);
    expect(append.revision).toBe(render.revision + 1);
    expect(append.target).toBe('browse:b1');
    expect(append.html).toContain('f41');
    // 快照只更新校验/重推依据、不追加发送整帧：ready 重推使用该快照。
    expect(panel.posted).toHaveLength(2);
    await panel.receive({ type: 'ready', protocolVersion: 1 });
    const reissued = renderMessage(panel.posted) as { revision: number; html: string };
    expect(reissued.html).toContain('追加快照');
    // 后续整帧 render 的 revision 继续递增（视图按 revision 丢弃旧帧）。
    handle.update(state({ sessionId: handle.sessionId }));
    expect((renderMessage(panel.posted) as { revision: number }).revision).toBe(reissued.revision + 1);
    handle.dispose();
  });

  it('旧会话快照的 append 丢弃：不发送也不覆盖当前校验快照', async () => {
    const handle = createPanel('t1', { title: 'T' }, { onIntent: () => {} }, context);
    handle.update(state({ sessionId: handle.sessionId, targetLabel: '当前目标' }));
    const panel = panelsCreated[0];
    panel.posted.length = 0;
    handle.appendTreeNodes(
      'browse:b1',
      '<div class="tree-node" role="treeitem">old</div>',
      state({ sessionId: 'stale-session', targetLabel: '旧会话' }),
    );
    expect(panel.posted.filter((m) => (m as { type?: string }).type === 'append')).toHaveLength(0);
    await panel.receive({ type: 'ready', protocolVersion: 1 });
    expect((renderMessage(panel.posted) as { html: string }).html).toContain('当前目标');
    handle.dispose();
  });

  it('尚无整段渲染、目标或片段为空、dispose 后 append 均静默丢弃', () => {
    const handle = createPanel('t1', { title: 'T' }, { onIntent: () => {} }, context);
    const panel = panelsCreated[0];
    const snapshot = state({ sessionId: handle.sessionId });
    // 未 update：树容器不存在，append 丢弃。
    handle.appendTreeNodes('browse:b1', '<div></div>', snapshot);
    expect(panel.posted.filter((m) => (m as { type?: string }).type === 'append')).toHaveLength(0);
    handle.update(state({ sessionId: handle.sessionId }));
    handle.appendTreeNodes('', '<div></div>', snapshot);
    handle.appendTreeNodes('browse:b1', '', snapshot);
    expect(panel.posted.filter((m) => (m as { type?: string }).type === 'append')).toHaveLength(0);
    handle.dispose();
    handle.appendTreeNodes('browse:b1', '<div></div>', snapshot);
    expect(panel.posted.filter((m) => (m as { type?: string }).type === 'append')).toHaveLength(0);
  });

  it('协议版本不兼容的 ready 弹错误 toast（不静默）', async () => {
    const handle = createPanel('t1', { title: 'T' }, { onIntent: () => {} }, context);
    const panel = panelsCreated[0];
    await panel.receive({ type: 'ready', protocolVersion: 99 });
    const toasts = toastMessages(panel.posted);
    expect(toasts).toHaveLength(1);
    expect(toasts[0].message).toContain('协议版本不兼容');
    handle.dispose();
  });
});

describe('意图校验', () => {
  async function setup() {
    const intents: unknown[] = [];
    const handle = createPanel('t1', { title: 'T' }, { onIntent: (intent) => { intents.push(intent); } }, context);
    handle.update(state({
      sessionId: handle.sessionId,
      list: {
        id: 'l',
        columns: [],
        rows: [{ id: 'a.ts', cells: { path: 'a.ts', status: 'modified' } }],
        selection: { total: 0, visible: 0, hidden: 0 },
        empty: { title: 'e' },
      },
    }));
    const panel = panelsCreated[0];
    panel.posted.length = 0;
    return { handle, panel, intents };
  }

  it('合法意图转发控制器', async () => {
    const { handle, panel, intents } = await setup();
    await panel.receive({
      type: 'intent', protocolVersion: 1, sessionId: handle.sessionId, requestId: 'r1',
      intent: { kind: 'openDiff', itemId: 'a.ts' },
    });
    expect(intents).toEqual([{ kind: 'openDiff', itemId: 'a.ts' }]);
    handle.dispose();
  });

  it('旧会话意图被忽略', async () => {
    const { handle, panel, intents } = await setup();
    await panel.receive({
      type: 'intent', protocolVersion: 1, sessionId: 'stale', requestId: 'r1',
      intent: { kind: 'refresh' },
    });
    expect(intents).toHaveLength(0);
    handle.dispose();
  });

  it('重复 requestId 只处理一次', async () => {
    const { handle, panel, intents } = await setup();
    const message = {
      type: 'intent', protocolVersion: 1, sessionId: handle.sessionId, requestId: 'r1',
      intent: { kind: 'refresh' },
    };
    await panel.receive(message);
    await panel.receive(message);
    expect(intents).toHaveLength(1);
    handle.dispose();
  });

  it('ready 重握手清空请求去重集合（视图重建后 req-1 重启不被吞）', async () => {
    const { handle, panel, intents } = await setup();
    await panel.receive({
      type: 'intent', protocolVersion: 1, sessionId: handle.sessionId, requestId: 'req-1',
      intent: { kind: 'refresh' },
    });
    expect(intents).toHaveLength(1);
    // 隐藏销毁后重显：视图脚本重新加载并再次握手，请求序号空间随视图重启。
    await panel.receive({ type: 'ready', protocolVersion: 1 });
    await panel.receive({
      type: 'intent', protocolVersion: 1, sessionId: handle.sessionId, requestId: 'req-1',
      intent: { kind: 'refresh' },
    });
    expect(intents).toHaveLength(2);
    // 重握手同时重推当前状态。
    const renders = panel.posted.filter((m) => (m as { type?: string }).type === 'render');
    expect(renders.length).toBeGreaterThan(0);
    handle.dispose();
  });

  it('ready 重握手递增 viewEpoch、回调 onViewReady，重推与后续帧携带新代次', async () => {
    const onViewReady = vi.fn();
    const handle = createPanel(
      't-epoch',
      { title: 'T' },
      { onIntent: () => {}, onViewReady },
      context,
    );
    handle.update(state({ sessionId: handle.sessionId, formRevision: 12 }));
    const panel = panelsCreated[0];
    const epoch = () => (renderMessage(panel.posted) as { viewEpoch?: number }).viewEpoch;
    expect(epoch()).toBe(0);
    panel.posted.length = 0;
    await panel.receive({ type: 'ready', protocolVersion: 1 });
    expect(onViewReady).toHaveBeenCalledTimes(1);
    // 控制器先于宿主重推收到回调（此时归零 formRevision 重推才有效）。
    const readyFrame = renderMessage(panel.posted) as { viewEpoch: number };
    expect(readyFrame.viewEpoch).toBe(1);
    panel.posted.length = 0;
    handle.update(state({ sessionId: handle.sessionId, formRevision: 0 }));
    // 同一视图代次内后续帧沿用新 epoch。
    expect((renderMessage(panel.posted) as { viewEpoch: number }).viewEpoch).toBe(1);
    panel.posted.length = 0;
    await panel.receive({ type: 'ready', protocolVersion: 1 });
    expect((renderMessage(panel.posted) as { viewEpoch: number }).viewEpoch).toBe(2);
    handle.dispose();
  });

  it('条目不存在的条目意图被忽略（能力校验）', async () => {
    const { handle, panel, intents } = await setup();
    await panel.receive({
      type: 'intent', protocolVersion: 1, sessionId: handle.sessionId, requestId: 'r1',
      intent: { kind: 'openDiff', itemId: 'not-exist' },
    });
    expect(intents).toHaveLength(0);
    handle.dispose();
  });

  it('忙碌期间写意图被拒绝并 toast；syncInput 不受限', async () => {
    const { handle, panel, intents } = await setup();
    handle.update(state({
      sessionId: handle.sessionId,
      busy: true,
      list: {
        id: 'l',
        columns: [],
        rows: [{ id: 'a.ts', cells: { path: 'a.ts', status: 'modified' } }],
        selection: { total: 0, visible: 0, hidden: 0 },
        empty: { title: 'e' },
      },
    }));
    panel.posted.length = 0;
    await panel.receive({
      type: 'intent', protocolVersion: 1, sessionId: handle.sessionId, requestId: 'r1',
      intent: { kind: 'refresh' },
    });
    expect(intents).toHaveLength(0);
    expect(toastMessages(panel.posted)[0]?.message).toContain('忽略重复请求');
    await panel.receive({
      type: 'intent', protocolVersion: 1, sessionId: handle.sessionId, requestId: 'r2',
      intent: { kind: 'syncInput', fieldId: 'message', value: 'x', inputRevision: 1 },
    });
    expect(intents).toEqual([{ kind: 'syncInput', fieldId: 'message', value: 'x', inputRevision: 1 }]);
    handle.dispose();
  });

  it('写锁定期间横幅的核实/重读动作按 actionId 放行，其他横幅动作仍拒绝', async () => {
    const { handle, panel, intents } = await setup();
    handle.update(state({
      sessionId: handle.sessionId,
      writeLocked: true,
      banners: [
        { id: 'unknown', level: 'warn', title: '提交结果未知', actions: [{ id: 'resolveUnknown', label: '核实提交结果' }] },
        { id: 'other', level: 'warn', title: '其他横幅', actions: [{ id: 'writeSomething', label: '写入' }] },
      ],
    }));
    panel.posted.length = 0;
    // 重启恢复后视图点击横幅按钮，发出的是 bannerAction 而非内部 resolveUnknown：
    // 写锁豁免必须按 actionId 判定，否则真实按钮会被当作写意图拒绝。
    await panel.receive({
      type: 'intent', protocolVersion: 1, sessionId: handle.sessionId, requestId: 'r-verify',
      intent: { kind: 'bannerAction', bannerId: 'unknown', actionId: 'resolveUnknown' },
    });
    expect(intents).toEqual([{ kind: 'bannerAction', bannerId: 'unknown', actionId: 'resolveUnknown' }]);
    expect(toastMessages(panel.posted)).toHaveLength(0);
    // 非豁免的横幅动作仍被写锁拒绝，不进入控制器。
    await panel.receive({
      type: 'intent', protocolVersion: 1, sessionId: handle.sessionId, requestId: 'r-write',
      intent: { kind: 'bannerAction', bannerId: 'other', actionId: 'writeSomething' },
    });
    expect(intents).toHaveLength(1);
    expect(toastMessages(panel.posted)[0]?.message).toContain('忽略重复请求');
    // 放行不等于无校验：横幅上不存在的动作仍被能力校验拦截。
    await panel.receive({
      type: 'intent', protocolVersion: 1, sessionId: handle.sessionId, requestId: 'r-forged',
      intent: { kind: 'bannerAction', bannerId: 'unknown', actionId: 'refresh' },
    });
    expect(intents).toHaveLength(1);
    handle.dispose();
  });

  it('未知动作返回拒绝原因 toast', async () => {
    const { handle, panel } = await setup();
    await panel.receive({
      type: 'intent', protocolVersion: 1, sessionId: handle.sessionId, requestId: 'r1',
      intent: { kind: 'exec', command: 'rm -rf /' },
    });
    expect(toastMessages(panel.posted)[0]?.message).toContain('未知意图动作');
    handle.dispose();
  });
});

describe('占用态放行按面板查表（基线集合改造前后不变）', () => {
  interface Harness {
    handle: ReturnType<typeof createPanel>;
    panel: FakePanel;
    intents: unknown[];
    receive(intent: Record<string, unknown>): Promise<void>;
    patch(patch: Partial<PanelState>): void;
  }

  function makePanel(options?: Parameters<typeof createPanel>[1]): Harness {
    const intents: unknown[] = [];
    const handle = createPanel(
      't1',
      options ?? { title: 'T' },
      { onIntent: (intent) => { intents.push(intent); } },
      context,
    );
    const panel = panelsCreated[0];
    const harness: Harness = {
      handle,
      panel,
      intents,
      receive: (intent) =>
        Promise.resolve(panel.receive({
          type: 'intent', protocolVersion: 1, sessionId: handle.sessionId,
          requestId: `r-${Math.random().toString(36).slice(2)}`,
          intent,
        })),
      patch: (patch) => {
        panel.posted.length = 0;
        handle.update(state({ sessionId: handle.sessionId, ...patch }));
      },
    };
    handle.update(state({ sessionId: handle.sessionId }));
    panel.posted.length = 0;
    return harness;
  }

  it('基线 busy 集合不变：只放行 syncInput，其余（含关闭/重读）拒绝并 toast', async () => {
    const h = makePanel();
    h.patch({ busy: true });
    await h.receive({ kind: 'syncInput', fieldId: 'message', value: 'x', inputRevision: 1 });
    expect(h.intents).toHaveLength(1);
    for (const kind of ['refresh', 'closePanel', 'submit']) {
      await h.receive({ kind });
      expect(h.intents, kind).toHaveLength(1);
    }
    expect(toastMessages(h.panel.posted).length).toBeGreaterThan(0);
    h.handle.dispose();
  });

  it('基线 writeLocked 集合不变：放行 resolveUnknown/refresh（含 bannerAction 按 actionId），拒绝输入同步与其余', async () => {
    const h = makePanel();
    h.patch({
      busy: false,
      writeLocked: true,
      banners: [{ id: 'unknown', level: 'warn', title: '未知', actions: [{ id: 'resolveUnknown', label: '核实' }] }],
    });
    await h.receive({ kind: 'resolveUnknown' });
    await h.receive({ kind: 'refresh' });
    await h.receive({ kind: 'bannerAction', bannerId: 'unknown', actionId: 'resolveUnknown' });
    expect(h.intents).toHaveLength(3);
    await h.receive({ kind: 'syncInput', fieldId: 'message', value: 'x', inputRevision: 1 });
    await h.receive({ kind: 'bannerAction', bannerId: 'unknown', actionId: 'otherAction' });
    await h.receive({ kind: 'submit' });
    expect(h.intents).toHaveLength(3);
    h.handle.dispose();
  });

  it('M7 3C 分组折叠/切片意图：busy 与 writeLocked 帧被基线放行表拒绝（不进入控制器）', async () => {
    const h = makePanel();
    for (const patch of [{ busy: true, writeLocked: false }, { busy: false, writeLocked: true }]) {
      h.patch(patch);
      for (const kind of ['toggleGroupFold', 'showMoreGroup', 'showAllGroup']) {
        await h.receive({ kind, groupId: 'local' });
      }
    }
    expect(h.intents).toHaveLength(0);
    h.handle.dispose();
  });

  it('P3 表 busy：cancelTask 仅运行段放行（connecting 拒绝），syncInput 拒绝', async () => {
    let phase: 'connecting' | 'running' | 'canceling' = 'running';
    const h = makePanel({
      title: 'P3',
      gates: createP3Gates({
        taskPhase: () => phase,
        canResume: () => true,
        isMergedOutcome: () => false,
        isSnapshotIncomplete: () => false,
        isResidueResultPage: () => false,
      }),
    });
    h.patch({ busy: true });
    await h.receive({ kind: 'cancelTask' });
    await h.receive({ kind: 'viewTaskLog' });
    await h.receive({ kind: 'closePanel' });
    expect(h.intents).toHaveLength(3);
    await h.receive({ kind: 'syncInput', fieldId: 'url', value: 'x', inputRevision: 1 });
    expect(h.intents).toHaveLength(3);
    phase = 'connecting';
    await h.receive({ kind: 'cancelTask' });
    expect(h.intents).toHaveLength(3);
    phase = 'canceling';
    await h.receive({ kind: 'cancelTask' });
    expect(h.intents).toHaveLength(3);
    h.handle.dispose();
  });

  it('P3 表 busy 优先于 writeLocked（同真时按 busy 行拒绝 writeLocked 行放行的动作）', async () => {
    const h = makePanel({
      title: 'P3',
      gates: createP3Gates({
        taskPhase: () => 'running',
        canResume: () => true,
        isMergedOutcome: () => false,
        isSnapshotIncomplete: () => false,
        isResidueResultPage: () => false,
      }),
    });
    h.patch({ busy: true, writeLocked: true });
    // resumeCheckout 在 writeLocked 行放行，但 busy 在途必须等待。
    await h.receive({ kind: 'resumeCheckout' });
    expect(h.intents).toHaveLength(0);
    h.patch({ busy: false, writeLocked: true });
    await h.receive({ kind: 'resumeCheckout' });
    expect(h.intents).toHaveLength(1);
    h.handle.dispose();
  });

  it('P3 表 writeLocked：条件收口动作按谓词放行（merged 收口不被写锁拒绝）', async () => {
    let merged = false;
    const h = makePanel({
      title: 'P3',
      gates: createP3Gates({
        taskPhase: () => undefined,
        canResume: () => true,
        isMergedOutcome: () => merged,
        isSnapshotIncomplete: () => false,
        isResidueResultPage: () => true,
      }),
    });
    h.patch({ writeLocked: true });
    await h.receive({ kind: 'acknowledgeMerged' });
    expect(h.intents).toHaveLength(0);
    merged = true;
    await h.receive({ kind: 'acknowledgeMerged' });
    await h.receive({ kind: 'abandonResidue' });
    await h.receive({ kind: 'newTask' });
    expect(h.intents).toHaveLength(3);
    h.handle.dispose();
  });

  it('P4 表 busy：表格只读意图放行、rescan/confirmVacuum 拒绝；DOM 与守卫同源（渲染注入可交互集）', async () => {
    const h = makePanel({
      title: 'P4',
      gates: createP4Gates({ isUserScanning: () => false }),
    });
    const table: TableSpec = {
      id: 'big',
      columns: [{ key: 'path', label: '路径' }, { key: 'size', label: '大小', sortable: true }],
      sort: { key: 'size', direction: 'desc' },
      filters: [{ id: 'path', kind: 'text', cellKey: 'path', value: '' }],
      pagination: { page: 1, pageSize: 50, total: 2, pageCount: 1 },
      rows: [
        { id: 'r1', cells: { path: 'a.bin', size: '100 B' }, actions: [{ id: 'revealFileInOS', label: '定位' }] },
        { id: 'r2', cells: { path: 'b.bin', size: '9 GiB' } },
      ],
      empty: { title: '空' },
    };
    h.patch({ busy: true, table });
    // 守卫：只读意图放行，重新分析/清理确认拒绝。
    await h.receive({ kind: 'setSort', key: 'size', direction: 'asc' });
    await h.receive({ kind: 'setFilter', filterId: 'path', value: 'a' });
    await h.receive({ kind: 'revealFileInOS', rowId: 'r1' });
    expect(h.intents).toHaveLength(3);
    await h.receive({ kind: 'rescan' });
    await h.receive({ kind: 'confirmVacuum' });
    await h.receive({ kind: 'cancelScan' });
    expect(h.intents).toHaveLength(3);
    // DOM 同源：busy 帧中表格只读控件未禁用、行内定位按钮未禁用。
    const html = String((renderMessage(h.panel.posted) as { html?: string })?.html ?? '');
    expect(html).toContain('data-intent="setSort"');
    expect(html).not.toMatch(/data-intent="setSort"[^>]*disabled/);
    expect(html).not.toMatch(/data-intent="setFilter"[^>]*disabled/);
    expect(html).not.toMatch(/data-intent="revealFileInOS"[^>]*disabled/);
    h.handle.dispose();
  });

  it('P4 表 writeLocked：拒绝 confirmVacuum、放行 rescan（记录存在时重新检测不被拦死）', async () => {
    const h = makePanel({
      title: 'P4',
      gates: createP4Gates({ isUserScanning: () => false }),
    });
    h.patch({ writeLocked: true });
    await h.receive({ kind: 'rescan' });
    await h.receive({ kind: 'startScan' });
    await h.receive({ kind: 'viewTaskLog' });
    expect(h.intents).toHaveLength(3);
    await h.receive({ kind: 'confirmVacuum' });
    expect(h.intents).toHaveLength(3);
    h.handle.dispose();
  });

  it('未携带放行表的面板不注入 DOM 可交互视图（占用即全禁，M2 现状）', async () => {
    const h = makePanel();
    h.patch({
      busy: true,
      form: { id: 'm', busy: true, fields: [{ id: 'message', label: '说明', value: '', type: 'textarea' }] },
    });
    const html = String((renderMessage(h.panel.posted) as { html?: string })?.html ?? '');
    expect(html).toMatch(/data-field-id="message"[^>]*disabled/);
    h.handle.dispose();
  });
});

describe('复用与销毁', () => {  it('同 panelId 再次 createPanel 复用并 reveal，不新建', () => {
    const h1 = createPanel('t1', { title: 'T' }, { onIntent: () => {} }, context);
    const h2 = createPanel('t1', { title: 'T' }, { onIntent: () => {} }, context);
    expect(panelsCreated).toHaveLength(1);
    expect(panelsCreated[0].revealed).toBe(1);
    h1.dispose();
    h2.dispose();
  });

  it('面板关闭（onDidDispose）后注册表清理，再创建是新面板', async () => {
    const h1 = createPanel('t1', { title: 'T' }, { onIntent: () => {} }, context);
    const panel = panelsCreated[0];
    panel.fireDispose();
    const h2 = createPanel('t1', { title: 'T' }, { onIntent: () => {} }, context);
    expect(panelsCreated).toHaveLength(2);
    expect(h2.sessionId).not.toBe(h1.sessionId);
    h2.dispose();
  });

  it('switchSession 忙碌时拒绝（返回 undefined）', () => {
    const handle = createPanel('t1', { title: 'T' }, { onIntent: () => {} }, context);
    handle.update(state({ sessionId: handle.sessionId }));
    expect(handle.switchSession()).toBeTypeOf('string');
    handle.update(state({ sessionId: handle.sessionId, busy: true }));
    expect(handle.switchSession()).toBeUndefined();
    handle.dispose();
  });

  it('switchSession 面板已销毁时返回 undefined（与忙碌分支同口径）', () => {
    const handle = createPanel('t1', { title: 'T' }, { onIntent: () => {} }, context);
    panelsCreated[0].fireDispose();
    expect(handle.switchSession()).toBeUndefined();
  });

  it('resetPanelRegistry 显式销毁 panel 本体并清空注册表', () => {
    createPanel('t1', { title: 'T' }, { onIntent: () => {} }, context);
    expect(panelsCreated[0].disposed).toBe(false);
    resetPanelRegistry();
    // panel 本体被显式 dispose，而非只做宿主侧条目清理。
    expect(panelsCreated[0].disposed).toBe(true);
    // 注册表已清空：同 panelId 再创建是全新面板而非复用 reveal。
    const h2 = createPanel('t1', { title: 'T' }, { onIntent: () => {} }, context);
    expect(panelsCreated).toHaveLength(2);
    expect(panelsCreated[1].revealed).toBe(0);
    h2.dispose();
  });
});

describe('panelHtmlTemplate', () => {
  it('CSP 四段约束齐全且不含 http(s) 源', () => {
    const html = panelHtmlTemplate(
      {
        asWebviewUri: (uri: { toString(): string }) => ({ toString: () => `wv://${uri.toString()}` }),
        cspSource: 'wv-src:',
      } as never,
      { toString: () => 'file:///ext' } as never,
    );
    expect(html).toContain("default-src 'none'");
    expect(html).toContain('img-src wv-src: data:');
    expect(html).toContain("style-src wv-src: 'unsafe-inline'");
    expect(html).not.toMatch(/connect-src|http:/);
  });
});

/* ---------------- 验收脚本编程驱动钩子 ---------------- */

describe('inspectPanel / panelIds / injectViewMessage', () => {
  const listState = (sessionId: string) => state({
    sessionId,
    list: {
      id: 'l',
      columns: [],
      rows: [{ id: 'a.ts', cells: { path: 'a.ts', status: 'modified' } }],
      selection: { total: 1, visible: 1, hidden: 0 },
      empty: { title: 'e' },
    },
  });

  it('inspectPanel 返回会话/revision/viewEpoch/state；销毁后为 undefined', () => {
    const handle = createPanel('inspect-a', { title: 'A' }, { onIntent: () => {} }, context);
    handle.update(listState(handle.sessionId));
    const inspection = inspectPanel('inspect-a');
    expect(inspection).toBeDefined();
    expect(inspection?.sessionId).toBe(handle.sessionId);
    expect(inspection?.revision).toBe(1);
    expect(inspection?.viewEpoch).toBe(0);
    expect(inspection?.state?.list?.rows[0]?.id).toBe('a.ts');
    handle.dispose();
    expect(inspectPanel('inspect-a')).toBeUndefined();
    expect(inspectPanel('never-created')).toBeUndefined();
  });

  it('inspectPanel 带瞬时提示历史：按发生顺序保留，超过上限丢最旧，返回的是副本', async () => {
    const handle = createPanel('inspect-toast', { title: 'T' }, { onIntent: () => {} }, context);
    const panel = panelsCreated[0];
    // 第一条提示来自协议版本不兼容的 ready，之后 40 条来自被拒绝的未知意图。
    await panel.receive({ type: 'ready', protocolVersion: 99 });
    for (let index = 0; index < 40; index += 1) {
      await panel.receive({
        type: 'intent', protocolVersion: 1, sessionId: handle.sessionId, requestId: `r${index}`,
        intent: { kind: 'exec', command: `x${index}` },
      });
    }
    expect(toastMessages(panel.posted)).toHaveLength(41);
    const inspection = inspectPanel('inspect-toast');
    expect(inspection?.toasts).toHaveLength(32);
    expect(inspection?.toasts.every((toast) => toast.message.includes('未知意图动作'))).toBe(true);
    expect(inspection?.toasts.every((toast) => toast.level === 'error')).toBe(true);
    // 返回的是历史副本：调用方改动不影响面板里保留的提示。
    inspection?.toasts.push({ level: 'info', message: '外部追加' });
    expect(inspectPanel('inspect-toast')?.toasts).toHaveLength(32);
    handle.dispose();
  });

  it('panelIds 只列出未销毁的面板', () => {
    const kept = createPanel('ids-kept', { title: 'K' }, { onIntent: () => {} }, context);
    const dropped = createPanel('ids-dropped', { title: 'D' }, { onIntent: () => {} }, context);
    expect(panelIds()).toEqual(expect.arrayContaining(['ids-kept', 'ids-dropped']));
    dropped.dispose();
    const ids = panelIds();
    expect(ids).toContain('ids-kept');
    expect(ids).not.toContain('ids-dropped');
    kept.dispose();
    expect(panelIds()).not.toContain('ids-kept');
  });

  it('injectViewMessage 走与真实视图相同的入站链：合法意图到控制器，非法消息被拒', async () => {
    const intents: unknown[] = [];
    const handle = createPanel('inject-a', { title: 'I' }, { onIntent: (intent) => { intents.push(intent); } }, context);
    handle.update(listState(handle.sessionId));
    const panel = panelsCreated[0];
    panel.posted.length = 0;
    await injectViewMessage('inject-a', {
      type: 'intent', protocolVersion: 1, sessionId: handle.sessionId, requestId: 'r1',
      intent: { kind: 'openDiff', itemId: 'a.ts' },
    });
    expect(intents).toEqual([{ kind: 'openDiff', itemId: 'a.ts' }]);
    // 旧会话 ID：会话校验拒绝，不进控制器。
    await injectViewMessage('inject-a', {
      type: 'intent', protocolVersion: 1, sessionId: 'stale', requestId: 'r2',
      intent: { kind: 'refresh' },
    });
    expect(intents).toHaveLength(1);
    // 未知动作：协议层拒绝并弹 toast（与真实视图同链路可见）。
    await injectViewMessage('inject-a', {
      type: 'intent', protocolVersion: 1, sessionId: handle.sessionId, requestId: 'r3',
      intent: { kind: 'no-such-action' } as never,
    });
    expect(intents).toHaveLength(1);
    expect(toastMessages(panel.posted)[0]?.message).toContain('未知意图动作');
    handle.dispose();
  });

  it('injectViewMessage 对不存在或已销毁的面板抛出明确错误', async () => {
    await expect(injectViewMessage('no-such-panel', { type: 'ready', protocolVersion: 1 }))
      .rejects.toThrow('no-such-panel');
    const handle = createPanel('inject-gone', { title: 'G' }, { onIntent: () => {} }, context);
    handle.dispose();
    await expect(injectViewMessage('inject-gone', { type: 'ready', protocolVersion: 1 }))
      .rejects.toThrow('inject-gone');
  });
});

/* ---------------- M4：读请求代次 ---------------- */

describe('读请求代次：targetKey + requestSeq + viewEpoch', () => {
  it('beginReadRequest 递增代次并携带会话/目标/视图代次；新请求使旧票据过期', () => {
    const handle = createPanel('t1', { title: 'T' }, { onIntent: () => {} }, context);
    const first = handle.beginReadRequest('target-a');
    expect(first.sessionId).toBe(handle.sessionId);
    expect(first.targetKey).toBe('target-a');
    expect(first.requestSeq).toBe(1);
    expect(first.viewEpoch).toBe(0);
    expect(handle.isReadRequestCurrent(first)).toBe(true);

    const second = handle.beginReadRequest('target-a');
    expect(second.requestSeq).toBe(2);
    expect(handle.isReadRequestCurrent(first)).toBe(false);
    expect(handle.isReadRequestCurrent(second)).toBe(true);
    handle.dispose();
  });

  it('切换目标后旧会话票据全部过期，新会话读代次从 1 重开', () => {
    const handle = createPanel('t1', { title: 'T' }, { onIntent: () => {} }, context);
    handle.update(state({ sessionId: handle.sessionId }));
    const ticket = handle.beginReadRequest('target-a');
    const nextSessionId = handle.switchSession();
    expect(nextSessionId).toBeTypeOf('string');
    expect(nextSessionId).not.toBe(ticket.sessionId);
    // 旧目标迟到回包：票据属于旧会话，不得上屏（控制器只写旧目标缓存）。
    expect(handle.isReadRequestCurrent(ticket)).toBe(false);

    const next = handle.beginReadRequest('target-b');
    expect(next.sessionId).toBe(nextSessionId);
    expect(next.requestSeq).toBe(1);
    expect(next.viewEpoch).toBe(0);
    expect(handle.isReadRequestCurrent(next)).toBe(true);
    handle.dispose();
  });

  it('视图重建（ready）不使票据过期：viewEpoch 记录发起代次供控制器比对', async () => {
    const handle = createPanel('t1', { title: 'T' }, { onIntent: () => {} }, context);
    handle.update(state({ sessionId: handle.sessionId }));
    const ticket = handle.beginReadRequest('target-a');
    expect(ticket.viewEpoch).toBe(0);
    await panelsCreated[0].receive({ type: 'ready', protocolVersion: 1 });
    // 宿主状态仍有效（重推即可上屏），票据只按会话与读代次判定。
    expect(handle.isReadRequestCurrent(ticket)).toBe(true);
    // 新发起的读请求携带重建后的视图代次。
    expect(handle.beginReadRequest('target-a').viewEpoch).toBe(1);
    handle.dispose();
  });

  it('面板销毁后票据过期（迟到回包不写已销毁面板）', () => {
    const handle = createPanel('t1', { title: 'T' }, { onIntent: () => {} }, context);
    const ticket = handle.beginReadRequest('target-a');
    handle.dispose();
    expect(handle.isReadRequestCurrent(ticket)).toBe(false);
  });

  it('读请求代次与视图意图的请求去重互不干扰（同名 requestId 空间独立）', async () => {
    const intents: unknown[] = [];
    const handle = createPanel('t1', { title: 'T' }, { onIntent: (intent) => { intents.push(intent); } }, context);
    handle.update(state({ sessionId: handle.sessionId }));
    const ticket = handle.beginReadRequest('target-a');
    await panelsCreated[0].receive({
      type: 'intent', protocolVersion: 1, sessionId: handle.sessionId, requestId: 'r1',
      intent: { kind: 'refresh' },
    });
    expect(intents).toHaveLength(1);
    expect(handle.isReadRequestCurrent(ticket)).toBe(true);
    handle.dispose();
  });
});

/* ---------------- M4：写锁时切换目标拒绝 ---------------- */

describe('切换目标：M4 写锁拒绝（M1-M3 既有行为不变）', () => {
  it('blockSwitchWhenWriteLocked：writeLocked 时拒绝切换，busy 仍优先拒绝', () => {
    const handle = createPanel(
      't1',
      { title: 'T', blockSwitchWhenWriteLocked: true },
      { onIntent: () => {} },
      context,
    );
    handle.update(state({ sessionId: handle.sessionId, writeLocked: true }));
    expect(handle.switchSession()).toBeUndefined();
    handle.update(state({ sessionId: handle.sessionId, busy: true, writeLocked: true }));
    expect(handle.switchSession()).toBeUndefined();
    handle.update(state({ sessionId: handle.sessionId, busy: false, writeLocked: false }));
    expect(handle.switchSession()).toBeTypeOf('string');
    handle.dispose();
  });

  it('未携带该选项的 M1-M3 面板：writeLocked 不阻止切换目标（既有行为不变）', () => {
    const handle = createPanel('t1', { title: 'T' }, { onIntent: () => {} }, context);
    handle.update(state({ sessionId: handle.sessionId, writeLocked: true }));
    expect(handle.switchSession()).toBeTypeOf('string');
    handle.dispose();
  });
});

/* ---------------- M4：P5/P6/P7 门禁经宿主守卫与 DOM 注入 ---------------- */

describe('M4 门禁注册（P5/P6/P7 表走同一宿主守卫）', () => {
  interface M4Harness {
    handle: ReturnType<typeof createPanel>;
    panel: FakePanel;
    intents: unknown[];
    receive(intent: Record<string, unknown>): Promise<void>;
    patch(patch: Partial<PanelState>): void;
  }

  /** M4 意图引用的稳定 ID 必须存在于当前状态：门禁测试提供最小树/行夹具。 */
  const P5_TREE: LazyTreeSpec = {
    id: 'p5-tree',
    rows: [{ id: 'n1', label: 'n1', kind: 'dir', depth: 0, phase: 'ready' }],
    empty: { title: '空目录' },
  };
  const P6_TABLE: TableSpec = {
    id: 'history',
    columns: [{ key: 'revision', label: 'revision' }],
    sort: { key: 'revision', direction: 'desc' },
    pagination: { page: 1, pageSize: 50, total: 1, pageCount: 1 },
    rows: [{ id: 'r10', cells: { revision: '10' } }],
    empty: { title: '没有历史记录' },
  };
  const P7_LIST: ListSpec = {
    id: 'conflicts',
    columns: [{ key: 'path', label: '路径' }],
    rows: [{ id: 'c1', cells: { path: 'a.txt' } }],
    selection: { total: 0, visible: 0, hidden: 0 },
    empty: { title: '没有冲突' },
  };

  function makeM4Panel(
    panelId: string,
    gates: Parameters<typeof createPanel>[1]['gates'],
    options: Partial<Parameters<typeof createPanel>[1]> = {},
  ): M4Harness {
    const intents: unknown[] = [];
    const handle = createPanel(
      panelId,
      { title: panelId, gates, ...options },
      { onIntent: (intent) => { intents.push(intent); } },
      context,
    );
    const panel = panelsCreated.at(-1) as FakePanel;
    const harness: M4Harness = {
      handle,
      panel,
      intents,
      receive: (intent) =>
        Promise.resolve(panel.receive({
          type: 'intent', protocolVersion: 1, sessionId: handle.sessionId,
          requestId: `r-${Math.random().toString(36).slice(2)}`,
          intent,
        })),
      patch: (patch) => {
        panel.posted.length = 0;
        handle.update(state({ sessionId: handle.sessionId, ...patch }));
      },
    };
    handle.update(state({ sessionId: handle.sessionId }));
    panel.posted.length = 0;
    return harness;
  }

  it('P5 表：busy 时浏览器读意图照常转发（读请求不受阻止）', async () => {
    const h = makeM4Panel('p5', createP5Gates());
    h.patch({ busy: true, lazyTree: P5_TREE });
    await h.receive({ kind: 'toggleBrowserNode', nodeId: 'n1' });
    await h.receive({ kind: 'selectBrowserNode', nodeId: 'n1' });
    await h.receive({ kind: 'openHistoryFromBrowser', nodeId: 'n1' });
    expect(h.intents).toHaveLength(3);
    expect(toastMessages(h.panel.posted)).toHaveLength(0);
    h.handle.dispose();
  });

  it('P5 表：writeLocked 时复制 URL 与只读打开放行，非 P5 动作拒绝并 toast', async () => {
    const h = makeM4Panel('p5', createP5Gates());
    h.patch({ writeLocked: true, lazyTree: P5_TREE });
    await h.receive({ kind: 'copyBrowserNodeUrl', nodeId: 'n1' });
    await h.receive({ kind: 'openRemoteNode', nodeId: 'n1' });
    expect(h.intents).toHaveLength(2);
    await h.receive({ kind: 'syncInput', fieldId: 'x', value: 'y', inputRevision: 1 });
    expect(h.intents).toHaveLength(2);
    expect(toastMessages(h.panel.posted)[0]?.message).toContain('忽略重复请求');
    h.handle.dispose();
  });

  it('P5 稳定节点 ID 校验：引用不存在节点被静默丢弃', async () => {
    const h = makeM4Panel('p5', createP5Gates());
    h.patch({ lazyTree: P5_TREE });
    await h.receive({ kind: 'selectBrowserNode', nodeId: 'missing' });
    expect(h.intents).toHaveLength(0);
    await h.receive({ kind: 'selectBrowserNode', nodeId: 'n1' });
    expect(h.intents).toHaveLength(1);
    h.handle.dispose();
  });

  it('P6 表：busy 时拒绝刷新历史上限与更新写入，放行选中查看', async () => {
    const h = makeM4Panel('p6', createP6Gates());
    h.patch({ busy: true, table: P6_TABLE });
    await h.receive({ kind: 'selectHistoryRevision', id: 'r10' });
    await h.receive({ kind: 'setHistoryFilter', id: 'author', value: 'alice' });
    expect(h.intents).toHaveLength(2);
    await h.receive({ kind: 'refreshHistoryUpper', mode: 'head' });
    await h.receive({ kind: 'resetHistorySession' });
    await h.receive({ kind: 'updateToHistoryRevision' });
    await h.receive({ kind: 'loadMoreHistory' });
    expect(h.intents).toHaveLength(2);
    expect(toastMessages(h.panel.posted).length).toBeGreaterThan(0);
    h.handle.dispose();
  });

  it('P6 表：writeLocked 时同样拒绝 reset/refresh（reset 与 refresh 同组禁用）', async () => {
    const h = makeM4Panel('p6', createP6Gates());
    h.patch({ writeLocked: true, table: P6_TABLE });
    await h.receive({ kind: 'resetHistorySession' });
    await h.receive({ kind: 'refreshHistoryUpper', mode: 'base-fallback' });
    expect(h.intents).toHaveLength(0);
    await h.receive({ kind: 'compareHistoryRevisions' });
    await h.receive({ kind: 'viewTaskLog' });
    expect(h.intents).toHaveLength(2);
    h.handle.dispose();
  });

  it('P7 表：writeLocked 放行重新扫描（unknown 回扫入口）、拒绝应用解决', async () => {
    const h = makeM4Panel('p7', createP7Gates());
    h.patch({ writeLocked: true, list: P7_LIST });
    await h.receive({ kind: 'rescanConflicts', scope: 'task' });
    await h.receive({ kind: 'scanWholeWorkCopy' });
    await h.receive({ kind: 'selectConflict', id: 'c1' });
    expect(h.intents).toHaveLength(3);
    await h.receive({ kind: 'applyConflictResolution' });
    await h.receive({ kind: 'startConflictBatch' });
    expect(h.intents).toHaveLength(3);
    h.handle.dispose();
  });

  it('P7 冲突列表行校验：conflictList 行 ID 放行，缺失行静默丢弃', async () => {
    const h = makeM4Panel('p7', createP7Gates());
    h.patch({
      conflictList: {
        id: 'conflicts',
        rows: [{ id: 'fp-1', path: 'a.txt', kinds: ['text'], status: 'unresolved' }],
        empty: { title: '没有冲突' },
      },
    });
    await h.receive({ kind: 'selectConflict', id: 'fp-1' });
    await h.receive({ kind: 'copyConflictPath', id: 'fp-1' });
    expect(h.intents).toHaveLength(2);
    await h.receive({ kind: 'selectConflict', id: 'missing' });
    await h.receive({ kind: 'copyConflictPath', id: 'missing' });
    expect(h.intents).toHaveLength(2);
    h.handle.dispose();
  });

  it('P7 表：busy 时重复扫描与批量被拒，日志/关闭与查看放行', async () => {
    const h = makeM4Panel('p7', createP7Gates());
    h.patch({ busy: true });
    await h.receive({ kind: 'rescanConflicts', scope: 'whole' });
    await h.receive({ kind: 'startConflictBatch' });
    await h.receive({ kind: 'postponeConflict' });
    await h.receive({ kind: 'viewTaskLog' });
    await h.receive({ kind: 'closePanel' });
    expect(h.intents).toHaveLength(3);
    h.handle.dispose();
  });

  it('DOM 注入同源：P7 写锁帧的可交互集含重新扫描、不含应用解决', () => {
    const h = makeM4Panel('p7', createP7Gates());
    h.patch({
      writeLocked: true,
      headerActions: [
        { id: 'rescanConflicts', label: '重新扫描' },
        { id: 'applyConflictResolution', label: '应用解决' },
      ],
    });
    const html = String((renderMessage(h.panel.posted) as { html?: string })?.html ?? '');
    // 与宿主守卫同表：放行的重新扫描按钮可点，未放行的写入按钮禁用。
    expect(html).not.toMatch(/data-intent="rescanConflicts"[^>]*disabled/);
    expect(html).toMatch(/data-intent="applyConflictResolution"[^>]*disabled/);
    h.handle.dispose();
  });

  it('bannerAction 在 M4 表的命名空间：P7 写锁下横幅回扫按钮放行', async () => {
    const h = makeM4Panel('p7', createP7Gates());
    h.patch({
      writeLocked: true,
      banners: [{
        id: 'unknown',
        level: 'warn',
        title: '结果未知',
        actions: [{ id: 'rescanConflicts', label: '重新扫描' }],
      }],
    });
    await h.receive({ kind: 'bannerAction', bannerId: 'unknown', actionId: 'rescanConflicts' });
    expect(h.intents).toHaveLength(1);
    h.handle.dispose();
  });
});
