/**
 * 测试凭据的结果判定：探活命令的参数构造，以及按退出码、XML 条目数、
 * 超时与错误链（认证、授权、证书、连接、其他）的归类。全部用真实形态
 * 的固定文本断言，不访问任何网络。
 */
import { describe, expect, it } from 'vitest';
import { buildCredentialProbeArgs, classifyCredentialProbe, type CredentialProbeResult } from '../src/core/credentials';

const UUID = '11111111-2222-3333-4444-555555555555';

/** 失败形态的基线：退出码 1、无输出；各用例按需覆盖。 */
function probe(partial: Partial<CredentialProbeResult> = {}): CredentialProbeResult {
  return { exitCode: 1, stdout: '', stderr: '', ...partial };
}

/** `svn info --xml` 成功时单个 entry 的真实形态。 */
function singleEntryXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<info>',
    '<entry kind="dir" revision="12" path="trunk">',
    '<url>http://h/svn/trunk</url>',
    '<relative-url>^/trunk</relative-url>',
    '<repository>',
    '<root>http://h/svn</root>',
    `<uuid>${UUID}</uuid>`,
    '</repository>',
    '<commit revision="12">',
    '<author>alice</author>',
    '<date>2026-12-03T00:00:00.000000Z</date>',
    '</commit>',
    '</entry>',
    '</info>',
    '',
  ].join('\n');
}

describe('探活命令的参数', () => {
  it('统一为 info --xml 且不缓存认证，含 @ 的 URL 在末尾追加空 peg', () => {
    expect(buildCredentialProbeArgs('http://h/svn/trunk@x'))
      .toEqual(['info', '--xml', '--non-interactive', '--no-auth-cache', '--', 'http://h/svn/trunk@x@']);
  });
});

describe('探活结果的归类', () => {
  it('退出码 0 且解析出单个条目时判成功', () => {
    expect(classifyCredentialProbe(probe({ exitCode: 0, stdout: singleEntryXml() }))).toBe('ok');
  });

  it('退出码 0 但只有 XML 头与空 info（证书失败时的真实形态）时判其他', () => {
    const stdout = '<?xml version="1.0" encoding="UTF-8"?>\n<info>\n\n</info>\n';
    expect(classifyCredentialProbe(probe({ exitCode: 0, stdout }))).toBe('other');
  });

  it('退出码 0 但解析出两个条目时判其他', () => {
    const stdout = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<info>',
      '<entry kind="dir" revision="12" path="trunk"></entry>',
      '<entry kind="dir" revision="13" path="branches"></entry>',
      '</info>',
      '',
    ].join('\n');
    expect(classifyCredentialProbe(probe({ exitCode: 0, stdout }))).toBe('other');
  });

  it('退出码 0 但 stdout 为空时判其他', () => {
    expect(classifyCredentialProbe(probe({ exitCode: 0, stdout: '' }))).toBe('other');
  });

  it('超时且没有退出码时判连接失败', () => {
    expect(classifyCredentialProbe(probe({ exitCode: undefined, timedOut: true }))).toBe('connection');
  });

  it('HTTP 的认证失败判可补录凭据', () => {
    const stderr = [
      `svn: E170013: Unable to connect to a repository at URL 'http://h/svn/trunk'`,
      `svn: E215004: No access granted to 'trunk'`,
      '',
    ].join('\n');
    expect(classifyCredentialProbe(probe({ stderr }), 'http')).toBe('auth');
  });

  it('HTTP 的授权拒绝判权限问题', () => {
    expect(classifyCredentialProbe(probe({ stderr: `svn: E175013: Access to '/svn/test/!svn/me' forbidden\n` }), 'http'))
      .toBe('permission');
  });

  it('svn 协议的 Authorization failed 判权限拒绝', () => {
    expect(classifyCredentialProbe(probe({ stderr: `svn: E170001: Authorization failed\n` }), 'svn'))
      .toBe('permission');
  });

  it('svn 协议的要账号密码判可补录凭据', () => {
    expect(classifyCredentialProbe(probe({ stderr: `svn: E170001: Can't get username or password\n` }), 'svn'))
      .toBe('auth');
  });

  it('证书校验失败判证书问题，带 https 亦然，不被连接类错误码误判', () => {
    const stderr = [
      `svn: E170013: Unable to connect to a repository at URL 'https://h/svn/trunk'`,
      `svn: E230001: Server SSL certificate verification failed: issuer is not trusted`,
      '',
    ].join('\n');
    expect(classifyCredentialProbe(probe({ stderr }))).toBe('certificate');
    expect(classifyCredentialProbe(probe({ stderr }), 'https')).toBe('certificate');
  });

  it('连接类错误码判连接失败，E170013 加超时也归连接', () => {
    expect(classifyCredentialProbe(probe({ stderr: `svn: E000061: Can't connect to host 'h': Connection refused\n` })))
      .toBe('connection');
    expect(classifyCredentialProbe(probe({ stderr: `svn: E120108: Error running context\n` }))).toBe('connection');
    expect(classifyCredentialProbe(probe({ stderr: `svn: E120171: SSL communication error\n` }))).toBe('connection');
    const timeout = [
      `svn: E170013: Unable to connect to a repository at URL 'http://h/svn/trunk'`,
      `svn: E175012: Connection timed out`,
      '',
    ].join('\n');
    expect(classifyCredentialProbe(probe({ stderr: timeout }))).toBe('connection');
  });

  it('目标路径不存在与完全无关的错误都判其他', () => {
    const stderr = [
      `svn: warning: W170000: URL 'http://h/svn/nope' non-existent in revision HEAD`,
      `svn: E200009: Could not display info for all targets because some targets don't exist`,
      '',
    ].join('\n');
    expect(classifyCredentialProbe(probe({ stderr }))).toBe('other');
    expect(classifyCredentialProbe(probe({ stderr: `svn: E155007: '/wc' is not a working copy\n` }))).toBe('other');
  });
});
