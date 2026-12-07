/**
 * 节点属性的严格解析、换行归一与读写。解析样例沿用真实 `svn proplist --xml`
 * 输出的形态：`target` 与 `property` 的标签和属性分行、没有属性的目标不输出
 * `target`、属性顺序不稳定。
 */
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parsePropertyTargetXml, parsePropertyValuesXml } from '../src/core/conflict';
import {
  buildPropertyReadArgs,
  buildPropertyWriteArgs,
  isToggleProperty,
  propertyBytes,
  propertyDigest,
  propertyText,
  readNodeProperties,
  writeNodeProperty,
  type PropertyEntry,
} from '../src/core/properties';
import { run } from '../src/core/svnCli';
import { createSvnLab, writeFile, type SvnLab } from './helpers';

const HEADER = '<?xml version="1.0" encoding="UTF-8"?>\n';

function targetXml(path: string, ...properties: string[]): string {
  return `<target\n   path="${path}">\n${properties.join('')}</target>\n`;
}

function propertyXml(name: string, value: string, encoding?: string): string {
  return `<property\n   name="${name}"${encoding ? `\n   encoding="${encoding}"` : ''}>${value}</property>\n`;
}

const NO_PROPERTIES = `${HEADER}<properties>\n</properties>\n`;
const ONE_TARGET = `${HEADER}<properties>\n${targetXml('a.txt', propertyXml('p-file', 'v-file'), propertyXml('p-multi', 'l1\nl2\n\n'))}</properties>\n`;
const TWO_TARGETS = `${HEADER}<properties>\n${targetXml('a.txt', propertyXml('p-file', 'v-file'))}${targetXml('docs', propertyXml('p-dir', 'v-dir'))}</properties>\n`;
const SAME_TARGET_TWICE = `${HEADER}<properties>\n${targetXml('a.txt', propertyXml('p-file', 'v-file'))}${targetXml('a.txt', propertyXml('p-file', 'v-file'))}</properties>\n`;

function entry(name: string, value: string | Buffer, binary = false): PropertyEntry {
  return { name, value: Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8'), binary };
}

describe('属性列表的严格单目标解析', () => {
  it('没有任何属性的目标不输出 target，返回 undefined', () => {
    expect(parsePropertyTargetXml(NO_PROPERTIES)).toBeUndefined();
  });

  it('单个目标：path 原样回显，属性保持输出顺序，值的尾随换行原样保留', () => {
    expect(parsePropertyTargetXml(ONE_TARGET)).toEqual({
      path: 'a.txt',
      properties: [entry('p-file', 'v-file'), entry('p-multi', 'l1\nl2\n\n')],
    });
  });

  it('target 多于一个（含同一目标重复出现）时报告读取错误，不取第一个', () => {
    expect(() => parsePropertyTargetXml(TWO_TARGETS)).toThrow('属性列表包含多个目标');
    expect(() => parsePropertyTargetXml(SAME_TARGET_TWICE)).toThrow('属性列表包含多个目标');
  });

  it('输出不完整或无法解析时报告读取错误，不按没有属性处理', () => {
    expect(() => parsePropertyTargetXml(ONE_TARGET.slice(0, ONE_TARGET.length - 20))).toThrow('属性列表输出不完整');
    expect(() => parsePropertyTargetXml('')).toThrow('属性列表输出不完整');
    expect(() => parsePropertyTargetXml(`${HEADER}<properties>\n<target path="a.txt">\n`)).toThrow('属性列表输出不完整');
  });

  it('目标缺少 path 或属性缺少名称时报告读取错误', () => {
    expect(() => parsePropertyTargetXml(`${HEADER}<properties>\n<target>\n</target>\n</properties>\n`)).toThrow('属性列表缺少目标路径');
    expect(() => parsePropertyTargetXml(`${HEADER}<properties>\n<target path="a.txt">\n<property>v</property>\n</target>\n</properties>\n`))
      .toThrow('缺少名称');
  });

  it('根节点不是 properties 时报告读取错误', () => {
    expect(() => parsePropertyTargetXml(`${HEADER}<info>\n</info>\n</properties>\n`)).toThrow('属性列表输出无法解析');
    expect(() => parsePropertyTargetXml(`${HEADER}<status>\n</status>\n</properties>\n`)).toThrow('属性列表输出无法解析');
  });

  it('属性顺序不稳定不影响结果', () => {
    const forward = parsePropertyTargetXml(`${HEADER}<properties>\n${targetXml('a.txt', propertyXml('a', '1'), propertyXml('b', '2'))}</properties>\n`);
    const backward = parsePropertyTargetXml(`${HEADER}<properties>\n${targetXml('a.txt', propertyXml('b', '2'), propertyXml('a', '1'))}</properties>\n`);
    expect(Object.fromEntries(forward!.properties.map((item) => [item.name, item.value.toString()])))
      .toEqual(Object.fromEntries(backward!.properties.map((item) => [item.name, item.value.toString()])));
  });

  it('base64 的值解码为原始字节并标记为二进制，回车以数字实体输出时还原为 CR', () => {
    // a \x01 b 的 base64 是 YQFi；VT、NUL、非 UTF-8 字节都触发 base64。
    const xml = `${HEADER}<properties>\n${targetXml(
      'a.txt',
      propertyXml('p-ctl', 'YQFi', 'base64'),
      propertyXml('p-cr', 'x&#13;y'),
      propertyXml('p-empty', ''),
    )}</properties>\n`;
    expect(parsePropertyTargetXml(xml)).toEqual({
      path: 'a.txt',
      properties: [entry('p-ctl', Buffer.from('a\x01b', 'latin1'), true), entry('p-cr', 'x\ry'), entry('p-empty', '')],
    });
  });

  it('XML 1.0 之外的合法字符按文本输出时不被拒绝（不加 XML 合法性校验）', () => {
    const xml = `${HEADER}<properties>\n${targetXml('a.txt', propertyXml('p-odd', `x\u007fy\u2028z\uFFFF`))}</properties>\n`;
    expect(parsePropertyTargetXml(xml)?.properties[0]).toEqual(entry('p-odd', `x\u007fy\u2028z\uFFFF`));
  });

  it('与宽松解析共用值解码：单个目标时两者得到相同的名称与字节', () => {
    const strict = parsePropertyTargetXml(ONE_TARGET)!;
    const lenient = parsePropertyValuesXml(ONE_TARGET);
    for (const item of strict.properties) {
      expect(lenient[item.name].equals(item.value)).toBe(true);
    }
    // 宽松解析在目标重复时合并成一个值，严格解析则直接拒绝。
    expect(Object.keys(parsePropertyValuesXml(TWO_TARGETS))).toEqual(['p-file', 'p-dir']);
    expect(() => parsePropertyTargetXml(TWO_TARGETS)).toThrow();
  });
});

describe('属性值的文本形态与摘要', () => {
  it('CRLF 与孤立的 CR 归一为 LF，二进制值没有文本形态', () => {
    expect(propertyText(entry('p', 'a\r\nb\rc\n'))).toBe('a\nb\nc\n');
    expect(propertyText(entry('p', Buffer.from([0x61, 0x00]), true))).toBeUndefined();
  });

  it('回传文本按原值的换行风格还原', () => {
    expect(propertyBytes('a\nb\n', entry('p', 'a\r\nb\r\n')).toString()).toBe('a\r\nb\r\n');
    expect(propertyBytes('a\nb\n', entry('p', 'a\rb\r')).toString()).toBe('a\rb\r');
    // 原值只有 LF、是新增属性或是二进制值时都保留 LF。
    expect(propertyBytes('a\nb\n', entry('p', 'a\nb\n')).toString()).toBe('a\nb\n');
    expect(propertyBytes('a\nb\n').toString()).toBe('a\nb\n');
    expect(propertyBytes('a\nb\n', entry('p', Buffer.from([0x61, 0x00]), true)).toString()).toBe('a\nb\n');
  });

  it('未编辑的判定：回传文本与归一后的原值相同', () => {
    const original = entry('p', 'a\r\nb\r\n');
    expect(propertyBytes(propertyText(original)!, original).equals(original.value)).toBe(true);
  });

  it('摘要是值的 SHA-256；两个以开关表达的属性按名称识别', () => {
    expect(propertyDigest(Buffer.from('v', 'utf8'))).toHaveLength(64);
    expect(propertyDigest(Buffer.from('a'))).not.toBe(propertyDigest(Buffer.from('b')));
    expect(isToggleProperty('svn:needs-lock')).toBe(true);
    expect(isToggleProperty('svn:executable')).toBe(true);
    expect(isToggleProperty('svn:ignore')).toBe(false);
  });
});

describe('命令参数', () => {
  it('读取：相对路径含 @ 时转义，置于 -- 之后', () => {
    expect(buildPropertyReadArgs('src/b@3.txt')).toEqual(['proplist', '--xml', '--verbose', '--depth', 'empty', '--', 'src/b@3.txt@']);
    expect(buildPropertyReadArgs('-odd')).toEqual(['proplist', '--xml', '--verbose', '--depth', 'empty', '--', './-odd']);
  });

  it('写回：设置经值文件传入，删除只有名称', () => {
    expect(buildPropertyWriteArgs({ action: 'set', name: 'p', value: Buffer.from('v') }, 'a.txt', '/tmp/v')).toEqual(['propset', 'p', '--file', '/tmp/v', '--', 'a.txt']);
    expect(buildPropertyWriteArgs({ action: 'del', name: 'p' }, 'dir@')).toEqual(['propdel', 'p', '--', 'dir@@']);
  });
});

describe('真实 svn 上的属性读写', () => {
  let lab: SvnLab;
  let wc: string;
  const options = { cwd: '' };

  beforeAll(() => {
    lab = createSvnLab('svn-anywhere-properties-');
    const seed = lab.root + '/seed';
    writeFile(seed, 'a.txt', 'content\n');
    writeFile(seed, 'b@3.txt', 'at\n');
    writeFile(seed, 'gone.txt', 'gone\n');
    const multi = join(lab.root, 'multi');
    writeFileSync(multi, 'l1\nl2\n\n');
    writeFileSync(join(lab.root, 'binary'), Buffer.from([0x61, 0x00, 0x62, 0xff]));
    lab.svn(['import', '-q', '-m', 'r1', seed, `${lab.repoUrl}/trunk`]);
    // 检出仓库根，属性操作都以 trunk 子目录为工作目录、传相对路径（与产品一致）。
    wc = join(lab.checkout('wc'), 'trunk');
    lab.svn(['propset', 'p-multi', '-F', multi, '--', 'a.txt'], wc);
    lab.svn(['propset', 'svn:ignore', '*.log', '--', '.'], wc);
    lab.svn(['propset', 'p-at', 'v-at', '--', 'b@3.txt@'], wc);
    lab.svn(['propset', 'p-binary', '-F', join(lab.root, 'binary'), '--', 'a.txt'], wc);
    options.cwd = wc;
  });

  afterAll(() => {
    lab.cleanup();
  });

  it('读取文件目标：多行值的尾随换行、二进制值与含 @ 的文件名', async () => {
    const result = await readNodeProperties('svn', 'a.txt', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    const byName = Object.fromEntries(result.target!.properties.map((item) => [item.name, item]));
    expect(result.target!.path).toBe('a.txt');
    expect(byName['p-multi']).toEqual(entry('p-multi', 'l1\nl2\n\n'));
    expect(byName['p-binary']).toEqual({ name: 'p-binary', value: Buffer.from([0x61, 0x00, 0x62, 0xff]), binary: true });
    expect(propertyText(byName['p-binary'])).toBeUndefined();
  });

  it('目录没有属性时不输出 target；本地缺失的文件读取成功且没有属性', async () => {
    expect(await readNodeProperties('svn', 'gone.txt', options)).toEqual({ status: 'ok', target: undefined });
    rmSync(join(wc, 'gone.txt'));
    expect(await readNodeProperties('svn', 'gone.txt', options)).toEqual({ status: 'ok', target: undefined });
  });

  it('SVN 回显的 target 路径去掉了为 peg 追加的末尾 @ 与开头的 ./', async () => {
    expect(await readNodeProperties('svn', 'b@3.txt', options)).toEqual({
      status: 'ok', target: { path: 'b@3.txt', properties: [entry('p-at', 'v-at')] },
    });
    expect(await readNodeProperties('svn', './b@3.txt', options)).toEqual({
      status: 'ok', target: { path: 'b@3.txt', properties: [entry('p-at', 'v-at')] },
    });
  });

  it('未纳管的路径退出码非零，按读取错误报告并保留 SVN 的消息', async () => {
    const result = await readNodeProperties('svn', 'notes.txt', options);
    expect(result.status).toBe('error');
    expect((result as { message: string }).message).toMatch(/W200005.*is not under version control/);
  });

  it('onLog 在执行前收到与实际执行一致的参数（读取、带值文件的设置、删除）', async () => {
    const calls: Array<{ args: string[]; cwd: string | undefined }> = [];
    let valueFileReady = false;
    const onLog = (args: string[], cwd: string | undefined) => {
      calls.push({ args, cwd });
      // 带值文件的设置：回调（执行前）时值文件已按回显的真实路径写好。
      if (args[0] === 'propset') {
        valueFileReady = existsSync(args[3]);
      }
      return undefined;
    };

    const read = await readNodeProperties('svn', 'a.txt', { ...options, onLog });
    expect(read.status).toBe('ok');
    expect(calls).toEqual([{ args: buildPropertyReadArgs('a.txt'), cwd: wc }]);

    const set = await writeNodeProperty('svn', { action: 'set', name: 'p-log', value: Buffer.from('v', 'utf8') }, 'a.txt', { ...options, onLog });
    expect(set.exitCode).toBe(0);
    expect(calls).toHaveLength(2);
    expect(calls[1].args.slice(0, 3)).toEqual(['propset', 'p-log', '--file']);
    expect(calls[1].args.slice(-2)).toEqual(['--', 'a.txt']);
    expect(calls[1].args[3]).toMatch(/svn-anywhere-property-/);
    expect(valueFileReady).toBe(true);

    const del = await writeNodeProperty('svn', { action: 'del', name: 'p-log' }, 'a.txt', { ...options, onLog });
    expect(del.exitCode).toBe(0);
    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual({ args: ['propdel', 'p-log', '--', 'a.txt'], cwd: wc });
  });

  /** 读取 a.txt 的属性并按名称索引；读取失败时直接让用例失败。 */
  async function propertiesOfA(): Promise<Record<string, PropertyEntry>> {
    const result = await readNodeProperties('svn', 'a.txt', options);
    if (result.status !== 'ok') throw new Error(result.message);
    return Object.fromEntries((result.target?.properties ?? []).map((item) => [item.name, item]));
  }

  it('设置后读回的字节一致，值文件在命令结束后删除', async () => {
    const before = propertyTempDirs();
    const value = Buffer.from('x\r\ny\n', 'utf8');
    const written = await writeNodeProperty('svn', { action: 'set', name: 'p-new', value }, 'a.txt', options);
    expect(written.exitCode).toBe(0);
    expect(propertyTempDirs().filter((dir) => !before.includes(dir))).toEqual([]);
    expect((await propertiesOfA())['p-new']).toEqual(entry('p-new', value));
  });

  it('二进制值按字节写回；非法名称由 SVN 拒绝', async () => {
    const value = Buffer.from([0x01, 0x02, 0x00, 0x03]);
    expect((await writeNodeProperty('svn', { action: 'set', name: 'p-bin2', value }, 'a.txt', options)).exitCode).toBe(0);
    expect((await propertiesOfA())['p-bin2']).toEqual({ name: 'p-bin2', value, binary: true });

    const rejected = await writeNodeProperty('svn', { action: 'set', name: 'has space', value: Buffer.from('v') }, 'a.txt', options);
    expect(rejected.exitCode).toBe(1);
    expect(rejected.stderr).toMatch(/E195011/);
  });

  it('删除后读回不再有该属性；以开关表达的属性写入后存为 *', async () => {
    expect((await writeNodeProperty('svn', { action: 'del', name: 'p-new' }, 'a.txt', options)).exitCode).toBe(0);
    expect('p-new' in (await propertiesOfA())).toBe(false);

    expect((await writeNodeProperty('svn', { action: 'set', name: 'svn:executable', value: Buffer.from('*', 'utf8') }, 'a.txt', options)).exitCode).toBe(0);
    expect((await propertiesOfA())['svn:executable']).toEqual(entry('svn:executable', '*'));
    expect((await writeNodeProperty('svn', { action: 'del', name: 'svn:executable' }, 'a.txt', options)).exitCode).toBe(0);
    expect((await run('svn', ['propget', 'svn:executable', '--', 'a.txt'], options)).exitCode).toBe(1);
  });

  it('写回含 @ 的路径时按转义形态定位', async () => {
    expect((await writeNodeProperty('svn', { action: 'del', name: 'p-at' }, 'b@3.txt', options)).exitCode).toBe(0);
    expect(await readNodeProperties('svn', 'b@3.txt', options)).toEqual({ status: 'ok', target: undefined });
  });
});

function propertyTempDirs(): string[] {
  return readdirSync(tmpdir()).filter((name) => name.startsWith('svn-anywhere-property-'));
}
