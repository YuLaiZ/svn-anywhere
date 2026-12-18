/**
 * 错误摘要纯函数单测：core 分类 + host 中文摘要/弹窗文本的拼接形态。
 * 不 mock vscode：errorGuide/i18n/core/errors 均不依赖 vscode。
 */
import { describe, expect, it } from 'vitest';
import { SvnError } from '../src/core/errors';
import { describeSvnError, failureDetail, failureText } from '../src/host/errorGuide';
import { strings } from '../src/host/i18n';

describe('describeSvnError', () => {
  it('可分类错误返回带错误码的中文摘要', () => {
    const err = new SvnError({ message: 'svn: E155004: locked', command: ['cleanup'], stderr: 'svn: E155004: locked' });
    expect(describeSvnError(err)).toBe('工作副本存在残留锁，上一操作可能中断（E155004）');
  });

  it('无错误码类别不出现空括号', () => {
    const err = new SvnError({
      message: '无法启动 svn（/usr/local/bin/svnmucc）：spawn svnmucc ENOENT',
      command: ['rm'],
      stderr: 'spawn svnmucc ENOENT',
      code: 'ENOENT',
    });
    expect(describeSvnError(err)).toBe('未找到 svnmucc（ENOENT），远端分支/标签创建与删除依赖它（随 svn 一同安装）');
  });

  it('未分类返回 undefined', () => {
    expect(describeSvnError(new Error('plain'))).toBeUndefined();
    expect(describeSvnError('string')).toBeUndefined();
  });
});

describe('failureText', () => {
  it('可分类 SvnError：中文摘要 + 原始错误首行（截短 300 字）', () => {
    const longFirstLine = `${'x'.repeat(301)}tail`;
    const err = new SvnError({ message: longFirstLine, command: ['status'], stderr: 'svn: E155004: locked', code: 'E155004' });
    const expectedFirst = `${'x'.repeat(300)}…`;
    expect(failureText(err)).toBe(
      `工作副本存在残留锁，上一操作可能中断（E155004）\n${strings.error.originalLine.replace('{message}', expectedFirst)}`,
    );
  });

  it('多行 message 只取首行', () => {
    const err = new SvnError({ message: 'svn: E200009: not found\nsecond line', command: ['info'], stderr: 'svn: E200009: not found\nsecond line' });
    expect(failureText(err)).toBe(
      `目标路径尚未纳入版本控制或不存在（E200009）\n原始错误：svn: E200009: not found`,
    );
  });

  it('未分类 SvnError 与非 SvnError 维持原 message', () => {
    const plainSvn = new SvnError({ message: 'svn 退出码 1', command: ['status'] });
    expect(failureText(plainSvn)).toBe('svn 退出码 1');
    expect(failureText(new Error('plain'))).toBe('plain');
    expect(failureText('raw string')).toBe('raw string');
  });
});

describe('failureDetail（面板横幅两行、完整原始 message）', () => {
  it('可分类 SvnError：摘要 + 完整 message（多行 stderr 链不截断）', () => {
    const fullMessage = 'svn: E170013: Unable to connect to a repository\nsvn: E175013: access to /repo forbidden';
    const err = new SvnError({ message: fullMessage, command: ['info'], stderr: fullMessage });
    expect(failureDetail(err)).toBe(
      `仓库权限不足，当前账号无权执行该操作（E175013）\n原始错误：${fullMessage}`,
    );
  });

  it('未分类与非 SvnError 原样返回 message', () => {
    expect(failureDetail(new Error('普通失败'))).toBe('普通失败');
    expect(failureDetail('raw')).toBe('raw');
    const plainSvn = new SvnError({ message: 'svn 退出码 1', command: ['status'] });
    expect(failureDetail(plainSvn)).toBe('svn 退出码 1');
  });
});
