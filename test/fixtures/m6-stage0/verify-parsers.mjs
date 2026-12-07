#!/usr/bin/env node
// 用项目自身的解析函数复核探针采集的 SVN 原始输出，确认解析口径与字节一致。
// 用法：node verify-parsers.mjs [props|merge|all]（默认 all）。
// 样例取自 $WORK_DIR/out（与 env.sh 相同的默认值）；项目模块经 esbuild 打包到
// $WORK_DIR/verify 后加载，不改仓库构建产物。
import { build } from 'esbuild';
import { XMLParser } from 'fast-xml-parser';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const WORK_DIR = process.env.WORK_DIR ?? '/tmp/svn-anywhere-m6-stage0';
const OUT = path.join(WORK_DIR, 'out');
const mode = process.argv[2] ?? 'all';

async function loadProjectParsers() {
  const outfile = path.join(WORK_DIR, 'verify', 'project-parsers.mjs');
  mkdirSync(path.dirname(outfile), { recursive: true });
  await build({
    stdin: {
      contents: `
        export { parsePropertyValuesXml } from './src/core/conflict';
        export { classifyAuthFailure, extractSvnErrorCodes } from './src/core/errors';
        export { parseStatusXml } from './src/core/status';
        export { escapePeg } from './src/core/workspace';
      `,
      resolveDir: repoRoot,
      loader: 'ts',
      sourcefile: 'verify-entry.ts',
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile,
    logLevel: 'silent',
  });
  return await import(pathToFileURL(outfile).href);
}

const sha = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 12);
const esc = (s) => JSON.stringify(s);

// 与项目属性解析器相同的选项，用来取出 target / encoding 等结构信息做严格检查。
function strictShape(xml) {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '',
    trimValues: false,
    htmlEntities: true,
    parseTagValue: false,
    parseAttributeValue: false,
    isArray: (name) => name === 'property' || name === 'target',
  });
  let parsed;
  try {
    parsed = parser.parse(xml);
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
  return { targets: parsed?.properties?.target ?? [] };
}

function validBase64(text) {
  const compact = text.replace(/\s+/g, '');
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) return false;
  return Buffer.from(compact, 'base64').toString('base64').replace(/=+$/, '') === compact.replace(/=+$/, '');
}

async function checkProps(parsers, xmlPath, bytesDir) {
  const xml = readFileSync(xmlPath, 'utf8');
  const lines = [];
  lines.push(`## ${path.relative(OUT, xmlPath)}`);
  const map = parsers.parsePropertyValuesXml(xml);
  const shape = strictShape(xml);
  if (shape.error) {
    lines.push(`- 解析器抛错：${shape.error}`);
  } else {
    lines.push(`- target 数量：${shape.targets.length}`);
    for (const target of shape.targets) {
      lines.push(`  - target.path=${esc(target.path)}，属性数=${(target.property ?? []).length}`);
    }
    const encodings = new Set();
    for (const target of shape.targets) {
      for (const property of target.property ?? []) {
        encodings.add(property.encoding ?? '<缺省>');
        if (property.encoding === 'base64' && !validBase64(property['#text'] ?? '')) {
          lines.push(`  - base64 不可严格解码：${property.name}`);
        }
      }
    }
    lines.push(`- encoding 取值：${[...encodings].join(', ')}`);
  }
  lines.push('');
  lines.push('| 属性 | 解析字节 | 读回字节 | 一致 | sha(解析) | 备注 |');
  lines.push('|---|---|---|---|---|---|');
  const names = new Set([...Object.keys(map), ...readdirSync(existsSync(bytesDir) ? bytesDir : '.')
    .filter((f) => f.startsWith('readback-')).map((f) => f.slice('readback-'.length, -'.bin'.length))]);
  for (const name of [...names].sort()) {
    const parsed = map[name];
    const readbackPath = path.join(bytesDir, `readback-${name}.bin`);
    const readback = existsSync(readbackPath) ? readFileSync(readbackPath) : undefined;
    let note = '';
    if (!parsed) note = '解析结果无此属性';
    else if (!readback) note = '无读回样例';
    else if (!parsed.equals(readback)) {
      note = `字节不同：解析=${esc(parsed.toString('latin1'))} 读回=${esc(readback.toString('latin1'))}`;
    } else {
      const raw = parsed;
      if (/[\r]/.test(raw.toString('latin1'))) note = '含 CR';
      if (raw.length === 0) note = '空值';
      if (raw.length > 0 && /^[\s]+$/.test(raw.toString('utf8')) && raw.length < 8) note = `纯空白 ${esc(raw.toString('latin1'))}`;
    }
    lines.push(`| ${esc(name)} | ${parsed?.length ?? '-'} | ${readback?.length ?? '-'} | ${parsed && readback ? parsed.equals(readback) : '-'} | ${parsed ? sha(parsed) : '-'} | ${note} |`);
  }
  return lines.join('\n');
}

// 仅属性变更时第一列为空格；第二列为属性动作，第四列为树冲突。
const HEAD = /^--- (Merging|Reverse-merging) r(\d+)(?: through r(\d+))? into '(.*)':$/;
const STATE = /^([ADURGC ])([UGC ])([ ])([C ]) (.+)$/;
const SKIPPED = /^(\s*)Skipped\b/;
const SUMMARY_TITLE = /^Summary of conflicts:/;
const SUMMARY_COUNT = /^\s+(Text|Property|Tree|Skipped paths)(?: conflicts)?: (\d+)$/;
const RECORDING = /^--- (Recording|Eliding) mergeinfo\b/;

function classifyLine(line) {
  if (line === '') return 'blank';
  if (HEAD.test(line)) return 'head';
  if (STATE.test(line)) return 'state';
  if (SUMMARY_TITLE.test(line)) return 'summary-title';
  if (SUMMARY_COUNT.test(line)) return 'summary-count';
  if (SKIPPED.test(line)) return 'skipped';
  if (RECORDING.test(line)) return 'mergeinfo';
  return 'other';
}

function checkMerge(file) {
  const lines = readFileSync(file, 'utf8').split('\n');
  const counts = {};
  const other = [];
  const heads = [];
  lines.forEach((line, index) => {
    const kind = classifyLine(line);
    counts[kind] = (counts[kind] ?? 0) + 1;
    if (kind === 'other') other.push(`${index + 1}: ${line}`);
    if (kind === 'head') heads.push(line);
  });
  return { file, lines: lines.length, counts, other, heads };
}

async function main() {
  const parsers = await loadProjectParsers();
  if (mode === 'props' || mode === 'all') {
    const dir = path.join(OUT, 'v1');
    const bytesDir = path.join(dir, 'bytes');
    const files = existsSync(dir) ? readdirSync(dir).filter((f) => /^P\d+[a-z]?\.out$/.test(f)).sort() : [];
    const report = [];
    for (const file of files) {
      const xmlPath = path.join(dir, file);
      if (readFileSync(xmlPath, 'utf8').includes('<properties')) {
        report.push(await checkProps(parsers, xmlPath, bytesDir));
      }
    }
    // 属性名含中文、冒号等，按文件名字节序稳定；写入报告并打印摘要行数
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'verify-props.md'), report.join('\n\n') + '\n');
    console.log(`props：已复核 ${report.length} 个 proplist 样例 → ${path.join(dir, 'verify-props.md')}`);
    for (const section of report) {
      const header = section.split('\n').slice(0, 2).join(' | ');
      const mismatch = section.split('\n').filter((l) => /字节不同|解析结果无此属性|无读回样例|不可严格解码|抛错/.test(l));
      console.log(`- ${header}`);
      for (const line of mismatch) console.log(`    ! ${line}`);
    }
  }
  if (mode === 'merge' || mode === 'all') {
    const dir = path.join(OUT, 'v2');
    // 只看 merge 命令自身的 stdout：跳过 XML 输出与标签表明是 status/info/diff 的文件。
    const skipName = /(status|info|before|after|diff|help|propget|rev|map|find|ls|cmp|md5)/i;
    const files = existsSync(dir) ? readdirSync(dir).filter((f) => /^M.*\.out$/.test(f) && !skipName.test(f)).sort() : [];
    const report = ['# 合并输出按口径归类', ''];
    const otherTotal = new Map();
    for (const file of files) {
      const full = path.join(dir, file);
      if (readFileSync(full, 'utf8').trimStart().startsWith('<?xml')) continue;
      const result = checkMerge(full);
      report.push(`## ${file}（${result.lines} 行）`);
      report.push(`- 分类：${esc(result.counts)}`);
      for (const head of result.heads) report.push(`- 段头：${head}`);
      if (result.other.length) {
        report.push('- 未归类行：');
        for (const line of result.other) report.push(`  - ${line}`);
        for (const line of result.other) {
          const text = line.replace(/^\d+: /, '');
          otherTotal.set(text, (otherTotal.get(text) ?? 0) + 1);
        }
      }
      report.push('');
    }
    report.push('## 未归类行去重');
    for (const [text, count] of [...otherTotal.entries()].sort((a, b) => b[1] - a[1])) report.push(`- ×${count} ${text}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'verify-merge.md'), report.join('\n') + '\n');
    console.log(`merge：已复核 ${files.length} 个输出样例 → ${path.join(dir, 'verify-merge.md')}`);
    console.log(`未归类行种类：${otherTotal.size}`);
    for (const [text, count] of [...otherTotal.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log(`  ×${count} ${text}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
