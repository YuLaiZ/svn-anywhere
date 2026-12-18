import { describe, expect, it } from 'vitest';
import {
  MAX_ERROR_TAIL_CHARS,
  SvnError,
  assertSuccess,
  classifySvnError,
  extractSvnErrorCodes,
  isAuthFailure,
  tailText,
  withAuthScope,
} from '../src/core/errors';

describe('extractSvnErrorCodes', () => {
  it('提取单个错误码', () => {
    expect(extractSvnErrorCodes("svn: E155007: '/x' is not a working copy"))
      .toEqual(['E155007']);
  });

  it('提取多个错误码', () => {
    expect(extractSvnErrorCodes('svn: E170013: Unable to connect\nsvn: E215004: No more credentials'))
      .toEqual(['E170013', 'E215004']);
  });

  it('无错误码时返回空数组', () => {
    expect(extractSvnErrorCodes('clean output')).toEqual([]);
  });

  it('不把非 E 开头的 6 位数字当错误码', () => {
    expect(extractSvnErrorCodes('revision 123456')).toEqual([]);
  });
});

describe('isAuthFailure', () => {
  it.each([
    ['svn: E170001: Authentication failed', true],
    ['svn: E215004: No more credentials or we tried too many times.', true],
    ['Authorization failed', true],
    ['svn: E170013: Unable to connect to a repository', false],
    ["svn: E155007: not a working copy", false],
  ])('%s => %s', (text, expected) => {
    expect(isAuthFailure(text)).toBe(expected);
  });
});

describe('tailText', () => {
  it('短文本原样返回', () => {
    expect(tailText('abc')).toBe('abc');
  });

  it('超长时只保留尾部并加省略标记', () => {
    const text = 'a'.repeat(MAX_ERROR_TAIL_CHARS + 100) + 'tail-marker';
    const tailed = tailText(text);
    expect(tailed.length).toBeLessThanOrEqual(MAX_ERROR_TAIL_CHARS + 20);
    expect(tailed).toContain('tail-marker');
    expect(tailed.startsWith('…')).toBe(true);
  });
});

describe('SvnError', () => {
  it('构造时对 command 做密码脱敏', () => {
    const err = new SvnError({ message: 'm', command: ['commit', '--password', 's3cret', 'path'] });
    expect(err.command).toEqual(['commit', '--password', '***', 'path']);
  });
});

describe('assertSuccess', () => {
  it('退出码为 0 时原样返回', () => {
    const result = { stdout: 'ok', stderr: '', exitCode: 0 };
    expect(assertSuccess(result, ['status'])).toBe(result);
  });

  it('主码取结构化链首：warning 行文件名中的 E 码不作为错误主码', () => {
    const result = {
      stdout: '',
      stderr: "svn: warning: W155010: 'E155004.txt' was not found\nsvn: E200009: File not found",
      exitCode: 1,
    };
    try {
      assertSuccess(result, ['commit'], '/tmp/wc');
      expect.unreachable('应当抛出 SvnError');
    } catch (err) {
      expect(err).toBeInstanceOf(SvnError);
      expect((err as SvnError).code).toBe('E200009');
    }
  });

  it('非零退出码时抛携带上下文的 SvnError', () => {
    const result = { stdout: '', stderr: 'svn: E155007: boom', exitCode: 1 };
    try {
      assertSuccess(result, ['status'], '/tmp/wc');
      expect.unreachable('应当抛出 SvnError');
    } catch (err) {
      expect(err).toBeInstanceOf(SvnError);
      const svnErr = err as SvnError;
      expect(svnErr.command).toEqual(['status']);
      expect(svnErr.cwd).toBe('/tmp/wc');
      expect(svnErr.exitCode).toBe(1);
      expect(svnErr.stderr).toBe('svn: E155007: boom');
      expect(svnErr.code).toBe('E155007');
      expect(svnErr.message).toContain('E155007');
    }
  });
});

describe('classifySvnError', () => {
  const svnError = (message: string, extra?: Partial<ConstructorParameters<typeof SvnError>[0]>): SvnError =>
    new SvnError({ message, command: ['status'], stderr: message, ...extra });

  it.each([
    ['E155004', 'locked'],
    ['E155011', 'outOfDate'],
    ['E160028', 'outOfDate'],
    ['E170004', 'outOfDate'],
    ['E230001', 'certificate'],
    ['E240019', 'certificate'],
    ['E175012', 'timeout'],
    ['E170013', 'network'],
    ['E175002', 'network'],
    ['E180001', 'network'],
    ['E000061', 'network'],
    ['E120108', 'network'],
    ['E155007', 'notWorkingCopy'],
    ['E200009', 'notVersioned'],
    ['E155015', 'conflict'],
    ['E175013', 'permission'],
  ])('按错误码归类：%s -> %s', (code, category) => {
    const err = svnError(`svn: ${code}: boom`);
    expect(classifySvnError(err)).toEqual({ category, code });
  });

  it('固定错误码 TIMEOUT 归 timeout（无 svn 错误码形态）', () => {
    const err = new SvnError({ message: '操作超时', command: ['log'], code: 'TIMEOUT' });
    expect(classifySvnError(err)).toEqual({ category: 'timeout', code: 'TIMEOUT' });
  });

  it('E170013 + 证书码先归 certificate，不落 network', () => {
    const err = svnError('svn: E170013: Unable to connect\nsvn: E230001: certificate problem');
    expect(classifySvnError(err)).toEqual({ category: 'certificate', code: 'E230001' });
  });

  it('E170013 + E175012 先归 timeout，不落 network', () => {
    const err = svnError('svn: E170013: Unable to connect\nsvn: E175012: timed out');
    expect(classifySvnError(err)).toEqual({ category: 'timeout', code: 'E175012' });
  });

  it('E170013 单独出现归 network', () => {
    const err = svnError('svn: E170013: Unable to connect to a repository');
    expect(classifySvnError(err)).toEqual({ category: 'network', code: 'E170013' });
  });

  it('E170001 归 auth；svn:// 下 Authorization failed 细分为 permission', () => {
    const plain = svnError('svn: E170001: Authentication failed');
    expect(classifySvnError(plain)).toEqual({ category: 'auth', code: 'E170001' });

    const svnAuthz = svnError('svn: E170001: Authorization failed', {
      authScope: { scheme: 'svn', host: 'host', port: 3690 },
    });
    expect(classifySvnError(svnAuthz)).toEqual({ category: 'permission', code: 'E170001' });

    const httpAuthz = svnError('svn: E170001: Authorization failed', {
      authScope: { scheme: 'http', host: 'host', port: 80 },
    });
    expect(classifySvnError(httpAuthz)).toEqual({ category: 'auth', code: 'E170001' });
  });

  it('E215004 归 auth', () => {
    const err = svnError('svn: E215004: No more credentials or we tried too many times.');
    expect(classifySvnError(err)).toEqual({ category: 'auth', code: 'E215004' });
  });

  it('svnmucc 启动 ENOENT 归 svnmuccMissing；普通 svn ENOENT 不命中该类', () => {
    const svnmuccErr = new SvnError({
      message: '无法启动 svn（/usr/local/bin/svnmucc）：spawn svnmucc ENOENT',
      command: ['rm', 'svn://host/repo'],
      stderr: 'spawn svnmucc ENOENT',
      code: 'ENOENT',
    });
    expect(classifySvnError(svnmuccErr)).toEqual({ category: 'svnmuccMissing', code: 'ENOENT' });

    const svnErr = new SvnError({
      message: '无法启动 svn（/usr/local/bin/svn）：spawn svn ENOENT',
      command: ['status'],
      stderr: 'spawn svn ENOENT',
      code: 'ENOENT',
    });
    expect(classifySvnError(svnErr)).toBeUndefined();
  });

  it('文件名/路径含 E 码不改变主码分类（只取行首结构化链码）', () => {
    const notFound = svnError('svn: E200009: File not found: E155004.txt');
    expect(classifySvnError(notFound)).toEqual({ category: 'notVersioned', code: 'E200009' });

    const notWorkingCopy = svnError("svn: E155007: not a working copy: E155015.txt");
    expect(classifySvnError(notWorkingCopy)).toEqual({ category: 'notWorkingCopy', code: 'E155007' });
  });

  it('err.code 本身取自文件名行时不补入分类（不覆盖结构化链主码）', () => {
    const err = new SvnError({
      message: 'File not found: E155004.txt\nsvn: E200009: File not found',
      command: ['commit'],
      stderr: 'File not found: E155004.txt\nsvn: E200009: File not found',
      code: 'E155004',
    });
    expect(classifySvnError(err)).toEqual({ category: 'notVersioned', code: 'E200009' });
  });

  it('stderr 被截断无结构化行、仅 err.code 时按 err.code 回退归类', () => {
    const err = new SvnError({
      message: '…（前文已截断）尾部残余文本',
      command: ['commit'],
      stderr: '…（前文已截断）尾部残余文本',
      code: 'E170001',
    });
    expect(classifySvnError(err)).toEqual({ category: 'auth', code: 'E170001' });
  });

  it('结构化错误行中的文件名 E 码不干扰认证/权限分类（复用结构化码判定）', () => {
    const locked = svnError("svn: E155004: Working copy '/wc/E175013.txt' locked", { code: 'E155004' });
    expect(classifySvnError(locked)).toEqual({ category: 'locked', code: 'E155004' });

    const conflict = svnError("svn: E155015: conflict in '/wc/E170001.txt'", { code: 'E155015' });
    expect(classifySvnError(conflict)).toEqual({ category: 'conflict', code: 'E155015' });

    // 真实样本两行：warning 行文件名 + 结构化主码行，均不得归 permission。
    const notVersioned = svnError(
      "svn: warning: W155010: '/wc/E175013.txt' was not found\nsvn: E200009: '/wc/E175013.txt' is not under version control",
      { code: 'E200009' },
    );
    expect(classifySvnError(notVersioned)).toEqual({ category: 'notVersioned', code: 'E200009' });
  });

  it('无错误码的 SvnError 返回 undefined', () => {
    const err = new SvnError({ message: 'svn status 退出码 1', command: ['status'] });
    expect(classifySvnError(err)).toBeUndefined();
  });

  it('普通 Error 只看 message：命中 E 码归类，未命中返回 undefined', () => {
    expect(classifySvnError(new Error('svn: E155004: Working copy locked')))
      .toEqual({ category: 'locked', code: 'E155004' });
    expect(classifySvnError(new Error('plain failure'))).toBeUndefined();
  });

  it('非 Error 输入返回 undefined', () => {
    expect(classifySvnError('svn: E155004: locked')).toBeUndefined();
    expect(classifySvnError(undefined)).toBeUndefined();
    expect(classifySvnError(null)).toBeUndefined();
  });
});

describe('withAuthScope', () => {
  const scope = { scheme: 'https', host: 'host', port: 443 } as const;

  it('SvnError 未携带 scope 时重建为携带 scope 的同类错误', () => {
    const err = new SvnError({ message: 'boom', command: ['list'], code: 'E175013' });
    const scoped = withAuthScope(err, scope) as SvnError;
    expect(scoped).not.toBe(err);
    expect(scoped).toBeInstanceOf(SvnError);
    expect(scoped.authScope).toEqual(scope);
    expect(scoped.message).toBe(err.message);
    expect(scoped.code).toBe('E175013');
    expect(scoped.command).toEqual(err.command);
    expect(scoped.stack).toBe(err.stack);
  });

  it('已携带 scope、scope 缺省或非 SvnError 时原样返回', () => {
    const err = new SvnError({ message: 'boom', command: ['list'], code: 'E175013', authScope: scope });
    expect(withAuthScope(err, scope)).toBe(err);
    expect(withAuthScope(err, undefined)).toBe(err);
    const plain = new Error('boom');
    expect(withAuthScope(plain, scope)).toBe(plain);
  });
});
