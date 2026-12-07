/**
 * 「测试凭据」命令：替身 svn 应答固定输出，验证探活成功与各类失败的
 * 提示文案、统一错误收口与输出频道摘要行；带右键 uri 的 QuickPick 入口
 * 用本地实验仓库取证（svnadmin + file://，不访问任何远端服务器）。
 */
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commandTestCredentials } from '../src/host/commands/credentials';
import { format, strings } from '../src/host/i18n';
import { createSvnLab, type SvnLab } from './helpers';

const ui = vi.hoisted(() => ({
  config: new Map<string, unknown>(),
  /** 输入框返回值；undefined 表示取消。 */
  input: undefined as string | undefined,
  /** 最近一次输入框的选项（校验 validateInput 用）。 */
  inputOptions: undefined as Record<string, unknown> | undefined,
  items: [] as Array<{ label: string; description?: string }>,
  /** 选中的 QuickPick 项序号；undefined 表示取消。 */
  choice: undefined as number | undefined,
  information: [] as string[],
  warnings: [] as string[],
  errors: [] as string[],
}));
const logLine = vi.hoisted(() => vi.fn());
const logCommand = vi.hoisted(() => vi.fn(() => vi.fn()));

vi.mock('vscode', () => ({
  window: {
    showInformationMessage: (message: string) => {
      ui.information.push(message);
      return Promise.resolve(undefined);
    },
    showWarningMessage: (message: string) => {
      ui.warnings.push(message);
      return Promise.resolve(undefined);
    },
    showErrorMessage: (message: string) => {
      ui.errors.push(message);
      return Promise.resolve(undefined);
    },
    showInputBox: (options?: Record<string, unknown>) => {
      ui.inputOptions = options;
      return Promise.resolve(ui.input);
    },
    showQuickPick: (items: Array<{ label: string; description?: string }>) => {
      ui.items = items;
      return Promise.resolve(ui.choice === undefined ? undefined : items[ui.choice]);
    },
    createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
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
  logCommand,
  showOutput: vi.fn(),
}));

const uri = (path: string) => ({ scheme: 'file', path, fsPath: path }) as vscode.Uri;

const lines = () => logLine.mock.calls.map(([line]) => line as string);

const summary = (url: string, kind: string) =>
  format(strings.credentialsCommand.probeSummary, { url, kind });

let dir: string;
let lab: SvnLab;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'svn-anywhere-credentials-')));
  lab = createSvnLab('svn-anywhere-credentials-wc-');
  ui.config.clear();
  ui.input = undefined;
  ui.inputOptions = undefined;
  ui.items = [];
  ui.choice = undefined;
  ui.information = [];
  ui.warnings = [];
  ui.errors = [];
  logLine.mockReset();
  logCommand.mockReset().mockImplementation(() => vi.fn());
});

afterEach(() => {
  lab.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * 应答固定输出的替身 svn：探活按目标 URL 的关键字分发结果，其余 URL
 * 一律应答单个 entry 的成功 XML。每次调用把参数追加到调用记录文件，
 * 用例据此断言「命令是否被执行、探的是哪个 URL」。
 */
function writeFakeSvn(): { svnPath: string; marker: string } {
  const marker = join(dir, 'calls.log');
  const okXml = join(dir, 'info-ok.xml');
  writeFileSync(okXml, [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<info>',
    '<entry kind="dir" revision="12" path="">',
    '<url>https://svn.example.com/repos/trunk</url>',
    '<repository>',
    '<root>https://svn.example.com/repos</root>',
    '<uuid>11111111-2222-3333-4444-555555555555</uuid>',
    '</repository>',
    '</entry>',
    '</info>',
    '',
  ].join('\n'));
  const fail = (line: string) => `echo ${shellQuote(line)} >&2`;
  const path = join(dir, 'fake-svn');
  writeFileSync(path, [
    '#!/bin/sh',
    `echo "$@" >> ${shellQuote(marker)}`,
    'url=""',
    'for argument in "$@"; do url="$argument"; done',
    'case "$url" in',
    '  *probe-auth*)',
    fail("svn: E170013: Unable to connect to a repository at URL 'x'"),
    fail('svn: E215004: Authentication failed'),
    '    exit 1 ;;',
    '  *probe-perm*)',
    fail("svn: E170013: Unable to connect to a repository at URL 'x'"),
    fail("svn: E175013: Access to '/!svn/me' forbidden"),
    '    exit 1 ;;',
    '  *probe-cert*)',
    fail("svn: E170013: Unable to connect to a repository at URL 'x'"),
    fail('svn: E230001: Server certificate verification failed: issuer is not trusted'),
    '    exit 1 ;;',
    '  *probe-refuse*)',
    fail("svn: E170013: Unable to connect to a repository at URL 'x'"),
    fail('svn: E000061: Connection refused'),
    '    exit 1 ;;',
    '  *probe-missing*)',
    "    echo '<?xml version=\"1.0\" encoding=\"UTF-8\"?>'",
    "    echo '<info></info>'",
    fail("svn: warning: W170000: URL 'x' non-existent in that revision"),
    fail("svn: E200009: Could not display info for all targets because some targets don't exist"),
    '    exit 1 ;;',
    '  *)',
    `    cat ${shellQuote(okXml)} ;;`,
    'esac',
    '',
  ].join('\n'), { mode: 0o755 });
  return { svnPath: path, marker };
}

/** 单引号包裹 shell 参数（本测试的路径不含单引号）。 */
function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/** 替身 svn 的调用记录：每行一条，参数以空格分隔。 */
function readCalls(marker: string): string[][] {
  if (!existsSync(marker)) {
    return [];
  }
  return readFileSync(marker, 'utf8').split('\n').filter((line) => line !== '').map((line) => line.split(' '));
}

describe('测试凭据的探活结果呈现', () => {
  it('成功（单个 entry）时给出目标可读的信息提示，频道写结果摘要', async () => {
    const { svnPath, marker } = writeFakeSvn();
    ui.config.set('svnPath', svnPath);
    ui.input = 'https://svn.example.com/repos/probe-ok';
    await commandTestCredentials();
    expect(ui.information).toEqual([strings.credentialsCommand.probeOk]);
    expect(ui.warnings).toEqual([]);
    expect(ui.errors).toEqual([]);
    expect(lines()).toContain(summary('https://svn.example.com/repos/probe-ok', 'ok'));
    // 探活命令给 URL 追加空 peg，字面 @ 才不会被当作 peg 分隔符。
    const args = readCalls(marker)[0]!;
    expect(args[0]).toBe('info');
    expect(args[args.length - 1]).toBe('https://svn.example.com/repos/probe-ok@');
  });

  it('认证失败时提示凭据被拒绝或未提供', async () => {
    const { svnPath } = writeFakeSvn();
    ui.config.set('svnPath', svnPath);
    ui.input = 'https://svn.example.com/repos/probe-auth';
    await commandTestCredentials();
    expect(ui.warnings).toEqual([strings.credentialsCommand.probeAuth]);
    expect(ui.errors).toEqual([]);
    expect(lines()).toContain(summary('https://svn.example.com/repos/probe-auth', 'auth'));
  });

  it('权限拒绝时提示无权读取该路径', async () => {
    const { svnPath } = writeFakeSvn();
    ui.config.set('svnPath', svnPath);
    ui.input = 'https://svn.example.com/repos/probe-perm';
    await commandTestCredentials();
    expect(ui.warnings).toEqual([strings.credentialsCommand.probePermission]);
    expect(lines()).toContain(summary('https://svn.example.com/repos/probe-perm', 'permission'));
  });

  it('证书校验失败时提示失败并附 SVN 给出的原因', async () => {
    const { svnPath } = writeFakeSvn();
    ui.config.set('svnPath', svnPath);
    ui.input = 'https://svn.example.com/repos/probe-cert';
    await commandTestCredentials();
    expect(ui.warnings).toEqual([format(strings.credentialsCommand.probeCertificate, {
      reason: 'Server certificate verification failed: issuer is not trusted',
    })]);
    expect(lines()).toContain(summary('https://svn.example.com/repos/probe-cert', 'certificate'));
  });

  it('连接拒绝时提示无法连接或响应超时', async () => {
    const { svnPath } = writeFakeSvn();
    ui.config.set('svnPath', svnPath);
    ui.input = 'svn://127.0.0.1:13690/probe-refuse';
    await commandTestCredentials();
    expect(ui.warnings).toEqual([strings.credentialsCommand.probeConnection]);
    expect(lines()).toContain(summary('svn://127.0.0.1:13690/probe-refuse', 'connection'));
  });

  it('路径不存在（退出码 1 且 stdout 有 XML 头）不按成功处理，走统一错误收口', async () => {
    const { svnPath } = writeFakeSvn();
    ui.config.set('svnPath', svnPath);
    ui.input = 'https://svn.example.com/repos/probe-missing';
    await commandTestCredentials();
    expect(ui.information).toEqual([]);
    expect(ui.warnings).toEqual([]);
    expect(ui.errors).toHaveLength(1);
    // 错误摘要保留原始错误的首行，不冒充成功。
    expect(ui.errors[0]).toContain('W170000');
    expect(lines()).toContain(summary('https://svn.example.com/repos/probe-missing', 'other'));
  });
});

/**
 * 目标选择入口的替身 svn：节点身份读取（`svn info -- <路径>`）应答指定的
 * 当前 URL，探活命令应答单个 entry 的成功 XML，两者都把参数记入调用
 * 记录；其余命令转发给真实 svn。
 */
function writePickStubSvn(identity: { url: string; root: string }): { svnPath: string; marker: string } {
  const marker = join(dir, 'pick-calls.log');
  const okXml = join(dir, 'pick-ok.xml');
  writeFileSync(okXml, [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<info>',
    '<entry kind="dir" revision="12" path="">',
    `<url>${identity.url}</url>`,
    '<repository>',
    `<root>${identity.root}</root>`,
    '<uuid>11111111-2222-3333-4444-555555555555</uuid>',
    '</repository>',
    '</entry>',
    '</info>',
    '',
  ].join('\n'));
  const svnPath = join(dir, 'pick-fake-svn');
  writeFileSync(svnPath, [
    '#!/bin/sh',
    `echo "$@" >> ${shellQuote(marker)}`,
    // 探活是 `info --xml --non-interactive --no-auth-cache -- <url>`，身份读取是 `info -- <路径>`。
    'case "$1:$2" in',
    '  info:--xml)',
    `    cat ${shellQuote(okXml)}`,
    '    exit 0 ;;',
    '  info:--)',
    '    cat <<EOF',
    'Path: node',
    `URL: ${identity.url}`,
    `Repository Root: ${identity.root}`,
    'Repository UUID: 11111111-2222-3333-4444-555555555555',
    'Revision: 12',
    'Node Kind: directory',
    'EOF',
    '    exit 0 ;;',
    'esac',
    'exec svn "$@"',
    '',
  ].join('\n'), { mode: 0o755 });
  return { svnPath, marker };
}

/** 调用记录里的探活命令（按 `--no-auth-cache` 识别）。 */
function probeCalls(marker: string): string[][] {
  return readCalls(marker).filter((args) => args.includes('--no-auth-cache'));
}

describe('测试凭据的目标选择入口', () => {
  it('带右键 uri 时 QuickPick 提供当前 URL 与输入其他 URL，选当前 URL 后直接探活该 URL', async () => {
    const current = { url: 'https://svn.example.com/repos/trunk', root: 'https://svn.example.com/repos' };
    const { svnPath, marker } = writePickStubSvn(current);
    ui.config.set('svnPath', svnPath);
    const wc = lab.checkout('wc');
    ui.choice = 0;
    await commandTestCredentials(uri(wc));
    // 两项：工作副本当前 URL（说明列是本地 svn info 读到的 URL）与输入其他 URL。
    expect(ui.items.map((item) => item.label)).toEqual([
      strings.credentialsCommand.pickCurrentUrl,
      strings.credentialsCommand.pickOtherUrl,
    ]);
    expect(ui.items[0]!.description).toBe(current.url);
    // 当前 URL 合规：不再经过输入框。
    expect(ui.inputOptions).toBeUndefined();
    expect(ui.information).toEqual([strings.credentialsCommand.probeOk]);
    const probe = probeCalls(marker)[0]!;
    expect(probe[probe.length - 1]).toBe(`${current.url}@`);
  });

  it('当前 URL 的协议不受支持（file://）时回到输入框：预填该 URL 并给出原因，不探活', async () => {
    const { svnPath, marker } = writePickStubSvn({ url: `${lab.repoUrl}/trunk`, root: lab.repoUrl });
    ui.config.set('svnPath', svnPath);
    const wc = lab.checkout('wc');
    ui.choice = 0;
    // 用户在输入框里取消。
    ui.input = undefined;
    await commandTestCredentials(uri(wc));
    expect(probeCalls(marker)).toEqual([]);
    // 回到的是目标 URL 输入框，预填当前 URL，校验说明它为什么不能直接用。
    expect(ui.inputOptions?.prompt).toBe(strings.credentialsCommand.inputPrompt);
    expect(ui.inputOptions?.value).toBe(`${lab.repoUrl}/trunk`);
    const validate = ui.inputOptions?.validateInput as ((value: string) => string | undefined) | undefined;
    expect(typeof validate).toBe('function');
    expect(validate?.(`${lab.repoUrl}/trunk`)).toBe(strings.browse.urlSchemeOnly);
    // 取消输入沿用原有口径：不执行命令、不给任何提示。
    expect(ui.information).toEqual([]);
    expect(ui.warnings).toEqual([]);
    expect(ui.errors).toEqual([]);
  });

  it('当前 URL 不合规时在输入框改填合规 URL：探活改填的 URL', async () => {
    const { svnPath, marker } = writePickStubSvn({ url: `${lab.repoUrl}/trunk`, root: lab.repoUrl });
    ui.config.set('svnPath', svnPath);
    const wc = lab.checkout('wc');
    ui.choice = 0;
    ui.input = 'https://svn.example.com/repos/trunk';
    await commandTestCredentials(uri(wc));
    const probe = probeCalls(marker)[0]!;
    expect(probe[probe.length - 1]).toBe('https://svn.example.com/repos/trunk@');
    expect(ui.information).toEqual([strings.credentialsCommand.probeOk]);
  });

  it('取消输入时不执行任何命令、不给任何提示', async () => {
    const { svnPath, marker } = writeFakeSvn();
    ui.config.set('svnPath', svnPath);
    await commandTestCredentials();
    expect(readCalls(marker)).toEqual([]);
    expect(ui.information).toEqual([]);
    expect(ui.warnings).toEqual([]);
    expect(ui.errors).toEqual([]);
    expect(logCommand).not.toHaveBeenCalled();
  });

  it('输入框实时校验：空与非 http/https/svn 协议给出错误消息，非法输入不执行命令', async () => {
    const { svnPath, marker } = writeFakeSvn();
    ui.config.set('svnPath', svnPath);
    ui.input = 'ftp://svn.example.com/repos';
    await commandTestCredentials();
    const validate = ui.inputOptions?.validateInput as ((value: string) => string | undefined) | undefined;
    expect(typeof validate).toBe('function');
    expect(validate?.('')).toBe(strings.browse.urlEmpty);
    expect(validate?.('ftp://svn.example.com/repos')).toBe(strings.browse.urlSchemeOnly);
    expect(readCalls(marker)).toEqual([]);
    expect(ui.information).toEqual([]);
    expect(ui.errors).toEqual([]);
  });
});
