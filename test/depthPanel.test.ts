/**
 * P8 深度面板错误横幅的定点链路测试：可分类 SvnError 用 errorGuide 的
 * 中文摘要 + 原始错误两行；普通 Error 保持原始 message。
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SvnError } from '../src/core/errors';
import { readSparseListing } from '../src/core/sparse';
import { OperationRegistry, resetRunningOperationsForTest, setOperationRegistryForTest } from '../src/core/operations';
import { resetPanelRegistry } from '../src/host/panel/host';
import { disposeOutputChannel, resetOutputState } from '../src/host/output';
import { format, strings } from '../src/host/i18n';
import { describeSvnError } from '../src/host/errorGuide';
import { openDepthPanel, setDepthPanelContext } from '../src/host/panel/panels/depth';

vi.mock('../src/core/svnCli', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/svnCli')>();
  return { ...actual, run: vi.fn() };
});

vi.mock('../src/core/sparse', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/sparse')>();
  return {
    ...actual,
    readSparseListing: vi.fn(),
    readSparseSnapshot: vi.fn(),
  };
});

const vscodeMock = vi.hoisted(() => ({
  panels: [] as Array<{ html: string; posted: Array<Record<string, unknown>>; webview: {
    html: string;
    postMessage(message: unknown): Promise<boolean>;
    asWebviewUri(uri: { toString(): string }): { toString(): string };
    cspSource: string;
    onDidReceiveMessage(handler: (raw: unknown) => unknown): { dispose(): void };
  }; disposed: boolean; onDidDispose(handler: () => void): { dispose(): void } }>,
  config: {} as Record<string, unknown>,
  outputChannels: [] as Array<{ lines: string[]; appendLine(line: string): void; show(preserveFocus: boolean): void; dispose(): void }>,
}));

vi.mock('vscode', () => ({
  ViewColumn: { Active: 1, Beside: 2 },
  ThemeIcon: class { constructor(public id: string) {} },
  Uri: {
    file: (path: string) => ({ scheme: 'file', path, fsPath: path, toString: () => `file://${path}` }),
    joinPath: (base: { scheme: string; path: string }, ...parts: string[]) => ({
      scheme: base.scheme,
      path: [base.path.replace(/\/$/, ''), ...parts].join('/'),
      fsPath: [base.path.replace(/\/$/, ''), ...parts].join('/'),
      toString: () => `file://${[base.path.replace(/\/$/, ''), ...parts].join('/')}`,
    }),
  },
  window: {
    createOutputChannel: () => {
      const channel = {
        lines: [] as string[],
        shows: [] as boolean[],
        appendLine(line: string) { channel.lines.push(line); },
        show(preserveFocus: boolean) { channel.shows.push(preserveFocus); },
        dispose() {},
      };
      vscodeMock.outputChannels.push(channel);
      return channel;
    },
    createWebviewPanel: (viewType: string, title: string) => {
      let disposeHandler: (() => void) | undefined;
      const panel = {
        viewType,
        title,
        html: '',
        posted: [] as Array<Record<string, unknown>>,
        disposed: false,
        webview: {
          html: '',
          postMessage(message: unknown) {
            panel.posted.push(message as Record<string, unknown>);
            return Promise.resolve(true);
          },
          asWebviewUri: (uri: { toString(): string }) => ({ toString: () => `vscode-webview://test${uri.toString()}` }),
          cspSource: 'vscode-webview-test:',
          onDidReceiveMessage(_handler: (raw: unknown) => unknown) {
            return { dispose: () => {} };
          },
        },
        onDidDispose(handler: () => void) {
          disposeHandler = handler;
          return { dispose: () => { disposeHandler = undefined; } };
        },
      };
      Object.defineProperty(panel.webview, 'html', {
        set(value: string) { panel.html = value; },
        get() { return panel.html; },
      });
      (panel as unknown as { dispose(): void }).dispose = () => {
        if (panel.disposed) return;
        panel.disposed = true;
        disposeHandler?.();
      };
      vscodeMock.panels.push(panel);
      return panel;
    },
  },
  workspace: {
    getConfiguration: () => ({ get: (key: string, fallback: unknown) => (key in vscodeMock.config ? vscodeMock.config[key] : fallback) }),
  },
  commands: { executeCommand: async () => undefined },
}));

import { run } from '../src/core/svnCli';

function makeWc(): { root: string; target: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svn-anywhere-depth-panel-')));
  mkdirSync(join(root, '.svn'), { recursive: true });
  writeFileSync(join(root, '.svn', 'wc.db'), 'fake');
  const target = join(root, 'src');
  mkdirSync(target, { recursive: true });
  return { root, target };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetOutputState();
  resetRunningOperationsForTest();
  setOperationRegistryForTest(new OperationRegistry());
  vscodeMock.panels.length = 0;
  vscodeMock.config = {};
  vscodeMock.outputChannels.length = 0;
  vi.mocked(run).mockResolvedValue({ stdout: 'file:///repo/src\n', stderr: '', exitCode: 0 } as never);
  vi.mocked(readSparseListing).mockRejectedValue(new Error('普通失败'));
  setDepthPanelContext({
    extensionUri: { scheme: 'file', path: '/ext', fsPath: '/ext', toString: () => 'file:///ext' } as never,
    subscriptions: [],
  } as never);
});

afterEach(() => {
  for (const panel of vscodeMock.panels.splice(0)) {
    (panel as unknown as { dispose(): void }).dispose();
  }
  setOperationRegistryForTest(undefined);
  resetPanelRegistry();
  resetOutputState();
  disposeOutputChannel();
});

describe('P8 深度面板错误横幅', () => {
  it('可分类 SvnError 显示中文摘要加原始错误两行', async () => {
    const { root, target } = makeWc();
    const err = new SvnError({
      message: 'svn: E155004: Working copy locked',
      stderr: 'svn: E155004: Working copy locked',
      code: 'E155004',
      command: ['svn', 'info', target],
    });
    vi.mocked(readSparseListing).mockRejectedValue(err);
    const summary = format(strings.error.summaries.locked, { code: 'E155004' });
    const original = format(strings.error.originalLine, { message: 'svn: E155004: Working copy locked' });
    try {
      await openDepthPanel({ wcRoot: root, targetPath: target });
      const frames = vscodeMock.panels.at(-1)!.posted.filter((frame) => frame.type === 'render');
      const html = String(frames.at(-1)?.html);
      expect(html).toContain('无法完成操作');
      // depth-error 显式声明 preformatted：两行 detail 不被 HTML 折叠。
      expect(html).toContain(`<pre>${summary}\n${original}</pre>`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('多行 SvnError 横幅保留两行摘要，Output 保留完整原始 message', async () => {
    const { root, target } = makeWc();
    const firstLine = 'svn: E155004: Working copy locked';
    const secondLine = 'svn: E175013: Previous operation has not finished; log it and retry';
    const err = new SvnError({
      message: `${firstLine}\n${secondLine}`,
      stderr: `${firstLine}\n${secondLine}`,
      code: 'E155004',
      command: ['svn', 'info', target],
    });
    vi.mocked(readSparseListing).mockRejectedValue(err);
    const summary = describeSvnError(err)!;
    const original = format(strings.error.originalLine, { message: firstLine });
    try {
      await openDepthPanel({ wcRoot: root, targetPath: target });
      const html = String(vscodeMock.panels.at(-1)!.posted
        .filter((frame) => frame.type === 'render')
        .at(-1)?.html);
      expect(html).toContain('无法完成操作');
      expect(html).toContain(`<pre>${summary}\n${original}</pre>`);
      // 横幅只取首行；Output 是 P8 命令路径错误的唯一记录，必须保留多行原文。
      const output = vscodeMock.outputChannels.at(-1);
      expect(output?.lines.at(-1)).toBe(`${firstLine}\n${secondLine}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('普通 Error 保持原始 message', async () => {
    const { root, target } = makeWc();
    try {
      await openDepthPanel({ wcRoot: root, targetPath: target });
      const frames = vscodeMock.panels.at(-1)!.posted.filter((frame) => frame.type === 'render');
      const html = String(frames.at(-1)?.html);
      expect(html).toContain('无法完成操作');
      expect(html).toContain('<pre>普通失败</pre>');
      expect(html).not.toContain(strings.error.originalLine.replace('{message}', ''));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
