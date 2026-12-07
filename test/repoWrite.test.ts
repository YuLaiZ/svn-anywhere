/**
 * 仓库写原语测试：svnmucc 参数形态（`--` 的位置、`--revision` 数字、
 * URL 原样不加 peg、创建与删除两种动作）、成功回执解析、失败归类
 * （每类一条真实形态的错误文本）、可删除节点判定的全部边界；真实
 * svnmucc + 本地 svnadmin 实验仓库（file://，不碰任何远端服务器）的
 * 创建与删除各一次并用 `svn log --xml -v` 核对路径、动作与复制来源，
 * 目标已存在的拒绝归类，多行与空提交说明经说明文件原样保存。
 * 本机未安装 svnmucc 时真实执行用例整组跳过。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildSvnmuccArgs,
  canDeleteNode,
  classifyRepoWriteFailure,
  classifyRepoWriteRejection,
  listTopLevelDirectories,
  parseSvnmuccReceipt,
  type SvnmuccInvocation,
} from '../src/core/repoWrite';
import { svnEnv } from '../src/core/svnCli';
import { createSvnLab, type SvnLab } from './helpers';

const hasSvnmucc = spawnSync('svnmucc', ['--version'], { stdio: 'ignore' }).error === undefined;

describe('svnmucc 参数形态', () => {
  const invocation: SvnmuccInvocation = {
    messageFile: '/tmp/msg',
    baseRevision: 7,
    action: 'cp',
    source: { revision: 3, url: 'file:///repo/trunk' },
    target: 'file:///repo/branches/x',
  };

  it('创建动作：全局选项 + -- + cp 来源修订 源URL 目标URL', () => {
    expect(buildSvnmuccArgs(invocation)).toEqual([
      '--non-interactive',
      '--file',
      '/tmp/msg',
      '--revision',
      '7',
      '--',
      'cp',
      '3',
      'file:///repo/trunk',
      'file:///repo/branches/x',
    ]);
  });

  it('删除动作：全局选项 + -- + rm 目标URL', () => {
    expect(buildSvnmuccArgs({ ...invocation, action: 'rm', source: undefined })).toEqual([
      '--non-interactive',
      '--file',
      '/tmp/msg',
      '--revision',
      '7',
      '--',
      'rm',
      'file:///repo/branches/x',
    ]);
  });

  it('--revision 为数字字符串，不接受 HEAD 等非数字形态', () => {
    const args = buildSvnmuccArgs({ ...invocation, baseRevision: 12 });
    const revisionIndex = args.indexOf('--revision');
    expect(args[revisionIndex + 1]).toBe('12');
    expect(Number(args[revisionIndex + 1])).toBe(12);
  });

  it('URL 原样传入：目标含字面 @ 时不追加 peg', () => {
    const args = buildSvnmuccArgs({
      ...invocation,
      target: 'file:///repo/branches/b@x',
    });
    expect(args[args.length - 1]).toBe('file:///repo/branches/b@x');
  });

  it('创建动作缺来源时抛错（防御）', () => {
    expect(() => buildSvnmuccArgs({ ...invocation, source: undefined })).toThrow();
  });
});

describe('成功回执解析', () => {
  it('标准回执取修订号', () => {
    expect(parseSvnmuccReceipt('r42 committed by alice at 2026-12-03T10:00:00.123456Z\n')).toBe(42);
  });

  it('多行输出中定位回执行（m 标志）', () => {
    expect(parseSvnmuccReceipt(' Sending…\nr99 committed by bob at now\n')).toBe(99);
  });

  it('解析不出返回 undefined：空串、无回执、非数字修订', () => {
    expect(parseSvnmuccReceipt('')).toBeUndefined();
    expect(parseSvnmuccReceipt('Some other output\n')).toBeUndefined();
    expect(parseSvnmuccReceipt('committed by alice at now\n')).toBeUndefined();
  });
});

describe('失败归类', () => {
  it('E160020 归入目标已存在', () => {
    expect(classifyRepoWriteFailure("svnmucc: E160020: Path '/tags/x' already exists")).toBe('targetExists');
  });

  it('E160028 归入目标在确认后被修改', () => {
    expect(classifyRepoWriteFailure('svnmucc: E160028: Commit failed (details follow):\nsvnmucc: E160028: Directory \'/branches/x\' is out of date')).toBe('modifiedAfterConfirm');
  });

  it('E170004 归入目标在确认后被修改', () => {
    expect(classifyRepoWriteFailure("svnmucc: E170004: Directory '/tags/m6x-stale' is out of date")).toBe('modifiedAfterConfirm');
  });

  it('E160024 归入目标在确认后被修改', () => {
    expect(classifyRepoWriteFailure('svnmucc: E160024: resource out of date; try updating')).toBe('modifiedAfterConfirm');
  });

  it('E175014 归入目标状态已变化', () => {
    expect(classifyRepoWriteFailure("svnmucc: E175014: Precondition on '/svn/test/!svn/rvr/3/trunk' failed")).toBe('stateChanged');
  });

  it('E160013 归入来源或目标不存在', () => {
    expect(classifyRepoWriteFailure("svnmucc: E160013: '/branches/nope' not found")).toBe('notFound');
  });

  it('其余输出归入 other', () => {
    expect(classifyRepoWriteFailure("svnmucc: E200004: '--username' is not an action")).toBe('other');
    expect(classifyRepoWriteFailure('')).toBe('other');
  });
});

describe('明确拒绝的判定', () => {
  it('认证与权限拒绝、四类服务端拒绝码算明确拒绝（提交不可能产生修订）', () => {
    expect(classifyRepoWriteRejection(
      "svnmucc: E170013: Unable to connect to a repository at URL 'http://127.0.0.1:9/svn/test'\n"
      + 'svnmucc: E215004: No more credentials or we tried too many times. Authentication failed', 'http',
    )).toBe('auth');
    expect(classifyRepoWriteRejection(
      "svnmucc: E170013: Unable to connect to a repository at URL 'svn://127.0.0.1:9/test'\n"
      + "svnmucc: E170001: Authentication error from server: Password incorrect", 'svn',
    )).toBe('auth');
    expect(classifyRepoWriteRejection("svnmucc: E175013: Access to '/svn/test/!svn/me' forbidden", 'http')).toBe('permission');
    expect(classifyRepoWriteRejection('svnmucc: E170001: Authorization failed', 'svn')).toBe('permission');
    expect(classifyRepoWriteRejection("svnmucc: E160020: Path '/branches/x' already exists", 'http')).toBe('targetExists');
    expect(classifyRepoWriteRejection("svnmucc: E160028: File '…' out of date", undefined)).toBe('modifiedAfterConfirm');
    expect(classifyRepoWriteRejection("svnmucc: E170004: Directory '/tags/x' out of date", 'http')).toBe('modifiedAfterConfirm');
    expect(classifyRepoWriteRejection('svnmucc: E160024: resource out of date; try updating', 'http')).toBe('modifiedAfterConfirm');
    expect(classifyRepoWriteRejection("svnmucc: E175014: Precondition on '/tags/x' failed", 'http')).toBe('stateChanged');
    expect(classifyRepoWriteRejection("svnmucc: E160013: File not found: revision 99, path '/trunk'", 'http')).toBe('notFound');
    // E175002 是 DAV 请求失败的外壳：里面包着 403 时按内层拒绝码判，不被外壳否决。
    expect(classifyRepoWriteRejection(
      "svnmucc: E170013: Unable to connect to a repository at URL 'http://127.0.0.1:9/svn/test'\n"
      + 'svnmucc: E175002: Unexpected HTTP status 403 Forbidden\n'
      + "svnmucc: E175013: Access to '/svn/test/!svn/me' forbidden", 'http',
    )).toBe('permission');
  });

  it('连接、超时与证书失败不是明确拒绝：它们与认证失败共用一级外壳 E170013，要按回读结算', () => {
    expect(classifyRepoWriteRejection(
      "svnmucc: E170013: Unable to connect to a repository at URL 'http://127.0.0.1:9/svn/test'\n"
      + 'svnmucc: E120108: Connection interrupted', 'http',
    )).toBeUndefined();
    expect(classifyRepoWriteRejection(
      "svnmucc: E170013: Unable to connect to a repository at URL 'http://127.0.0.1:9/svn/test'\n"
      + 'svnmucc: E000061: Connection refused', 'http',
    )).toBeUndefined();
    expect(classifyRepoWriteRejection(
      "svnmucc: E170013: Unable to connect to a repository at URL 'http://127.0.0.1:9/svn/test'\n"
      + "svnmucc: E175012: timed out", 'http',
    )).toBeUndefined();
    expect(classifyRepoWriteRejection(
      "svnmucc: E170013: Unable to connect to a repository at URL 'https://127.0.0.1:9/svn/test'\n"
      + 'svnmucc: E230001: Server SSL certificate verification failed', 'https',
    )).toBeUndefined();
    // 只有 E175002 外壳而没有更具体的拒绝码（如服务端 5xx）同样不算明确拒绝。
    expect(classifyRepoWriteRejection(
      "svnmucc: E170013: Unable to connect to a repository at URL 'http://127.0.0.1:9/svn/test'\n"
      + 'svnmucc: E175002: Unexpected HTTP status 500 Internal Server Error', 'http',
    )).toBeUndefined();
  });

  it('未命中白名单的失败不算明确拒绝', () => {
    expect(classifyRepoWriteRejection("svnmucc: E200004: '--username' is not an action", 'http')).toBeUndefined();
    expect(classifyRepoWriteRejection('svnmucc: E165001: something unexpected', 'http')).toBeUndefined();
    expect(classifyRepoWriteRejection('svnmucc: 退出码 1', undefined)).toBeUndefined();
    expect(classifyRepoWriteRejection('', undefined)).toBeUndefined();
  });
});

describe('可删除节点判定', () => {
  it('一级子目录的直接子节点可删除，规则不依赖目录名称', () => {
    expect(canDeleteNode('branches/feat-a')).toBe(true);
    expect(canDeleteNode('tags/v1')).toBe(true);
    expect(canDeleteNode('releases/1.0')).toBe(true);
    expect(canDeleteNode('custom/feat')).toBe(true);
  });

  it('根与一级子目录自身不可删除', () => {
    expect(canDeleteNode('')).toBe(false);
    expect(canDeleteNode('branches')).toBe(false);
    expect(canDeleteNode('tags')).toBe(false);
    expect(canDeleteNode('only')).toBe(false);
  });

  it('trunk 子树整体不可删除', () => {
    expect(canDeleteNode('trunk')).toBe(false);
    expect(canDeleteNode('trunk/a')).toBe(false);
    expect(canDeleteNode('trunk/a/b')).toBe(false);
  });

  it('更深层节点不可删除', () => {
    expect(canDeleteNode('branches/feat-a/sub')).toBe(false);
    expect(canDeleteNode('releases/1.0/sub/deep')).toBe(false);
  });
});

/* ---------------------------------------------------------------------------
 * 真实 svnmucc + file:// 实验仓库（本机没有 svnmucc 时整组跳过）。
 * ------------------------------------------------------------------------- */

let lab: SvnLab;

/** 当前仓库 HEAD revision（svn info 的仓库根 revision）。 */
function headRevision(): number {
  const info = lab.svn(['info', '--xml', '--', `${lab.repoUrl}@`]);
  const match = /<entry[^>]*revision="(\d+)"/.exec(info);
  if (match === null) {
    throw new Error(`无法解析仓库 revision：${info}`);
  }
  return Number(match[1]);
}

/** 执行一次 svnmucc（与产品同款参数构造），返回 stdout。 */
function svnmucc(args: string[]): string {
  return execFileSync('svnmucc', args, { encoding: 'utf8', env: svnEnv() });
}

/** 写一份私有 UTF-8 说明文件并返回路径。 */
function writeMessage(message: string): string {
  const file = join(lab.root, `message-${Math.random().toString(36).slice(2)}`);
  writeFileSync(file, message, 'utf8');
  return file;
}

/**
 * 取仓库在指定修订的日志 XML。路径被删除后按路径查询会报位置不存在，
 * 统一对仓库根 URL 查 `-r <修订>`，从全部路径条目里断言目标路径的动作、
 * 复制来源与提交说明。
 */
function logXml(actionRevision: number): string {
  return lab.svn(['log', '--xml', '-v', '-r', String(actionRevision), '--', `${lab.repoUrl}@${actionRevision}`]);
}

describe.skipIf(!hasSvnmucc)('真实创建与删除（file:// 实验仓库）', () => {
  beforeAll(() => {
    lab = createSvnLab('svn-anywhere-repowrite-');
    // 布局：trunk（带文件）+ branches / tags / releases + 根级文件。
    const seed = join(lab.root, 'seed');
    mkdirSync(join(seed, 'trunk'), { recursive: true });
    writeFileSync(join(seed, 'trunk', 'hello.txt'), 'hello\n');
    lab.svn(['import', '-q', '-m', 'seed', seed, lab.repoUrl]);
    lab.svn(['mkdir', '-q', '-m', 'layout', `${lab.repoUrl}/branches`, `${lab.repoUrl}/tags`, `${lab.repoUrl}/releases`]);
    writeFileSync(join(lab.root, 'note.txt'), 'root note\n');
    lab.svn(['import', '-q', '-m', 'note', join(lab.root, 'note.txt'), `${lab.repoUrl}/note.txt`]);
  });

  afterAll(() => {
    lab.cleanup();
  });

  it('从 trunk 固定快照创建分支，log 核对路径、动作与复制来源', () => {
    const base = headRevision();
    const sourceRevision = headRevision() - 1; // 来源取更早的快照 revision。
    const messageFile = writeMessage('创建集成分支');
    const args = buildSvnmuccArgs({
      messageFile,
      baseRevision: base,
      action: 'cp',
      source: { revision: sourceRevision, url: `${lab.repoUrl}/trunk` },
      target: `${lab.repoUrl}/branches/m6x`,
    });
    const receipt = svnmucc(args);
    expect(parseSvnmuccReceipt(receipt)).toBe(base + 1);
    const log = logXml(base + 1);
    expect(log).toContain('action="A"');
    expect(log).toContain('/branches/m6x</path>');
    expect(log).toMatch(new RegExp(`copyfrom-path="[^"]*trunk"`));
    expect(log).toContain(`copyfrom-rev="${sourceRevision}"`);
    expect(log).toContain('创建集成分支');
  });

  it('目标已存在时报 targetExists，不产生额外修订', () => {
    const base = headRevision();
    const messageFile = writeMessage('重复创建');
    const args = buildSvnmuccArgs({
      messageFile,
      baseRevision: base,
      action: 'cp',
      source: { revision: base, url: `${lab.repoUrl}/trunk` },
      target: `${lab.repoUrl}/branches/m6x`,
    });
    let stderr = '';
    try {
      svnmucc(args);
      throw new Error('重复创建应当失败');
    } catch (err) {
      stderr = (err as { stderr?: string }).stderr ?? String(err);
    }
    expect(stderr).toContain('E160020');
    expect(classifyRepoWriteFailure(stderr)).toBe('targetExists');
    expect(headRevision()).toBe(base);
  });

  it('删除限范围内的节点，log 核对删除动作', () => {
    const base = headRevision();
    const messageFile = writeMessage('删除过期分支');
    const args = buildSvnmuccArgs({
      messageFile,
      baseRevision: base,
      action: 'rm',
      target: `${lab.repoUrl}/branches/m6x`,
    });
    const receipt = svnmucc(args);
    expect(parseSvnmuccReceipt(receipt)).toBe(base + 1);
    const log = logXml(base + 1);
    expect(log).toContain('action="D"');
    expect(log).toContain('/branches/m6x</path>');
    expect(log).toContain('删除过期分支');
  });

  it('多行中文与以 -- 开头的行经说明文件原样保存', () => {
    const base = headRevision();
    const message = '第一行 中文\n\n-- 伪装选项的行\n尾行\n';
    const messageFile = writeMessage(message);
    const args = buildSvnmuccArgs({
      messageFile,
      baseRevision: base,
      action: 'cp',
      source: { revision: base, url: `${lab.repoUrl}/trunk` },
      target: `${lab.repoUrl}/tags/msg-check`,
    });
    svnmucc(args);
    const log = logXml(headRevision());
    const msgMatch = /<msg>([\s\S]*?)<\/msg>/.exec(log);
    expect(msgMatch).not.toBeNull();
    expect(msgMatch![1]).toBe(message);
  });

  it('空说明写空文件后提交成功，log 的说明为空', () => {
    const base = headRevision();
    const messageFile = writeMessage('');
    const args = buildSvnmuccArgs({
      messageFile,
      baseRevision: base,
      action: 'rm',
      target: `${lab.repoUrl}/tags/msg-check`,
    });
    svnmucc(args);
    const log = logXml(headRevision());
    expect(log).toContain('action="D"');
    expect(log).toContain('/tags/msg-check</path>');
    expect(log).toMatch(/<msg><\/msg>/);
  });

  it('仓库根一级子目录列表：只含目录，不含根级文件', async () => {
    const result = await listTopLevelDirectories('svn', lab.repoUrl, { revision: headRevision() });
    expect(result.status).toBe('ready');
    if (result.status !== 'ready') {
      return;
    }
    expect(result.directories).toContain('trunk');
    expect(result.directories).toContain('branches');
    expect(result.directories).toContain('tags');
    expect(result.directories).toContain('releases');
    expect(result.directories).not.toContain('note.txt');
  });
});
