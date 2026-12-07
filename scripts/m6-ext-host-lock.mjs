#!/usr/bin/env node
/**
 * 跨宿主操作锁继承验收包装脚本。
 *
 * 用法：node scripts/m6-ext-host-lock.mjs [扩展目录]（默认仓库根；也可以是
 * 解压后的 VSIX 的 extension 目录）。
 *
 * 搭建夹具后对两个场景各跑一轮「owner + observer」双宿主：
 * - 仓库键场景：本地版本库（trunk/branches 布局）+ pre-commit 钩子挂住
 *   远端复制提交；owner 经浏览面板真实路径发起创建分支；
 * - 目的路径场景：导出源工作副本 + svn 包装脚本把 export 子命令停在
 *   释放标志上；owner 经导出目录命令真实入口发起导出。
 * 两轮的宿主共享同一份文件态操作登记表与文件锁目录（SVN_ANYWHERE_STATE_DIR），
 * 互斥由跨宿主文件锁承担。任一场景失败以非零码退出。
 *
 * 所有测试自有的 svn/svnadmin 调用都带 --non-interactive --no-auth-cache
 * --config-dir（隔离目录）；宿主内扩展发起的子进程经隔离 HOME（含关闭凭据
 * 存储的 .subversion/config），不读写真实 ~/.subversion。
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const extension = resolve(process.argv[2] ?? '.');
// 宿主测试脚本与测试入口随仓库分发，位置按本文件所在目录解析；扩展目录
// 可以是仓库根，也可以是解压后的 VSIX（此时它不在仓库内）。
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
// macOS Unix-domain sockets 对路径长度敏感：产物目录放 /tmp 并取真实路径。
const output = realpathSync(mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'sva-lock-')));

function svnFlags(configDir) {
  return ['--non-interactive', '--no-auth-cache', '--config-dir', configDir];
}

const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

function resolveRealSvn() {
  try {
    return execFileSync('which', ['svn'], { encoding: 'utf8' }).trim();
  } catch {
    return '/opt/homebrew/bin/svn';
  }
}

/**
 * 仓库键场景夹具：版本库（trunk 含文件、branches 含 .keep）+ 工作副本 +
 * 另一个空版本库 + pre-commit 钩子（到达标志 + 等待释放标志）。钩子在初始
 * 布局提交完成后安装，只对后续写入生效（对 svnmucc 的提交同样生效）。
 */
function buildRepoFixture(roundDir) {
  const fixture = join(roundDir, 'fixture');
  mkdirSync(fixture, { recursive: true });
  const configDir = join(fixture, 'svn-config');
  mkdirSync(configDir);
  const repo = join(fixture, 'repo');
  execFileSync('svnadmin', ['create', repo]);
  const repoUrl = pathToFileURL(repo).href;
  const wc = join(fixture, 'wc');
  execFileSync('svn', [...svnFlags(configDir), 'checkout', '-q', repoUrl, wc]);
  mkdirSync(join(wc, 'trunk'), { recursive: true });
  mkdirSync(join(wc, 'branches'), { recursive: true });
  writeFileSync(join(wc, 'trunk', 'readme.txt'), 'lock inheritance probe');
  writeFileSync(join(wc, 'branches', '.keep'), '');
  execFileSync('svn', [...svnFlags(configDir), 'add', '--force', join(wc, 'trunk'), join(wc, 'branches')]);
  execFileSync('svn', [...svnFlags(configDir), 'commit', '-q', '-m', '初始布局', '--', wc]);
  execFileSync('svn', [...svnFlags(configDir), 'update', '-q', '--', wc]);
  const reached = quote(join(fixture, 'hook-reached'));
  const release = quote(join(fixture, 'release-hook'));
  writeFileSync(join(repo, 'hooks', 'pre-commit'), [
    '#!/bin/sh', ': > ' + reached, 'while [ ! -f ' + release + ' ]; do /bin/sleep 0.08; done', '',
  ].join('\n'), { mode: 0o700 });
  const otherRepo = join(fixture, 'other-repo');
  execFileSync('svnadmin', ['create', otherRepo]);
  return { fixture, configDir, repoUrl };
}

/**
 * 目的路径场景夹具：导出源工作副本（data 目录含若干文件）+ 目的上级目录 +
 * svn 包装脚本（export 子命令先写到达标志、等待释放标志，再 exec 真实 svn；
 * 其余子命令直接透传，激活探测等不受影响）。
 */
function buildExportFixture(roundDir) {
  const fixture = join(roundDir, 'fixture');
  mkdirSync(fixture, { recursive: true });
  const configDir = join(fixture, 'svn-config');
  mkdirSync(configDir);
  const repo = join(fixture, 'repo');
  execFileSync('svnadmin', ['create', repo]);
  const wc = join(fixture, 'wc');
  execFileSync('svn', [...svnFlags(configDir), 'checkout', '-q', pathToFileURL(repo).href, wc]);
  const data = join(wc, 'data');
  mkdirSync(data, { recursive: true });
  for (const name of ['alpha.txt', 'beta.txt', 'gamma.txt']) {
    writeFileSync(join(data, name), `export probe content for ${name}\n`);
  }
  execFileSync('svn', [...svnFlags(configDir), 'add', '--force', '--', wc]);
  execFileSync('svn', [...svnFlags(configDir), 'commit', '-q', '-m', '初始内容', '--', wc]);
  mkdirSync(join(fixture, 'export-parent'));
  const realSvn = resolveRealSvn();
  const reached = quote(join(fixture, 'hook-reached-export'));
  const release = quote(join(fixture, 'release-export'));
  const wrapper = join(fixture, 'svn-wrapper');
  writeFileSync(wrapper, [
    '#!/bin/sh',
    'if [ "$1" = "export" ]; then',
    '  : > ' + reached,
    '  while [ ! -f ' + release + ' ]; do /bin/sleep 0.05; done',
    'fi',
    'exec ' + quote(realSvn) + ' "$@"',
    '',
  ].join('\n'), { mode: 0o700 });
  return { fixture, configDir, wrapper };
}

const ROUNDS = [
  { name: 'repo', scenario: 'repo', build: buildRepoFixture, ownerSignal: 'owner-pid', releaseFlag: 'release-hook' },
  { name: 'export', scenario: 'export', build: buildExportFixture, ownerSignal: 'owner-export-pid', releaseFlag: 'release-export' },
];

function runHost(round, role) {
  const log = openSync(join(round.roundDir, role + '.log'), 'w');
  const child = spawn(process.execPath, [
    join(repoRoot, 'scripts', 'extension-host-test.mjs'), '--extension', extension,
    '--tests', join(repoRoot, 'test', 'ext-host', 'm6-cross-host.cjs'),
    '--out', join(round.roundDir, role), '--timeout', '240000', '--verbose',
  ], {
    cwd: repoRoot,
    env: {
      ...process.env,
      SVN_ANYWHERE_STATE_DIR: join(round.roundDir, 'shared-state'),
      SVN_ANYWHERE_CROSS_HOST_ROLE: role,
      SVN_ANYWHERE_CROSS_HOST_FIXTURE: join(round.roundDir, 'fixture'),
      SVN_ANYWHERE_CROSS_HOST_SCENARIO: round.scenario,
    },
    stdio: ['ignore', log, log],
  });
  closeSync(log);
  const exited = new Promise((promiseResolve) => {
    child.on('error', (error) => promiseResolve(-1));
    child.on('exit', (code) => promiseResolve(code ?? -1));
  });
  return { child, exited };
}

/** 终止一个宿主实例的 VS Code 应用进程树与其包装进程（不影响在途 SVN 子进程）。 */
function stopHost(roundDir, role, child) {
  const userDataDir = join(roundDir, role, 'user-data');
  // 模式刻意不以 - 开头：-f 按命令行子串匹配，不带前导连字符同样命中
  // `--user-data-dir=…` 且避免被 pkill 当成选项解析。
  spawnSync('pkill', ['-TERM', '-f', `user-data-dir=${userDataDir}`], { stdio: 'ignore' });
  if (child && child.exitCode === null) child.kill();
}

/**
 * 等待写入方宿主登记自身进程号（探针已在途）。写入方提前退出或写出失败的
 * 结果时立即中断，读其日志定位问题。
 */
async function waitOwnerSignal(round) {
  const pidFile = join(round.roundDir, 'fixture', round.ownerSignal);
  const { child } = round.owner;
  for (let attempts = 0; attempts < 400 && !existsSync(pidFile); attempts++) {
    if (child.exitCode !== null || existsSync(join(round.roundDir, 'owner', 'result.json'))) break;
    await delay(350);
  }
  if (!existsSync(pidFile)) {
    throw new Error('写入方宿主未派发探针\n' + readFileSync(join(round.roundDir, 'owner.log'), 'utf8'));
  }
}

async function runRound(round) {
  mkdirSync(round.roundDir, { recursive: true });
  round.build(round.roundDir);
  console.log(`\n===== 场景 ${round.name}（记录目录 ${round.roundDir}）=====`);
  round.owner = runHost(round, 'owner');
  let observerCode = 1;
  try {
    await waitOwnerSignal(round);
    const observer = runHost(round, 'observer');
    observerCode = await observer.exited;
    const log = readFileSync(join(round.roundDir, 'observer.log'), 'utf8');
    console.log(log.trimEnd());
  } finally {
    // 兜底释放挂住的写入并收掉两个宿主实例（在途子进程由锁助手独立保持）。
    // 测试入口写出结果后宿主应用不会自行退出，显式终止避免残留窗口。
    writeFileSync(join(round.roundDir, 'fixture', round.releaseFlag), '');
    stopHost(round.roundDir, 'observer');
    stopHost(round.roundDir, 'owner', round.owner.child);
    await round.owner.exited;
  }
  const resultPath = join(round.roundDir, 'observer', 'result.json');
  if (!existsSync(resultPath)) {
    throw new Error(`观察方宿主没有写出结果：${resultPath}`);
  }
  const report = JSON.parse(readFileSync(resultPath, 'utf8'));
  if (report.runId === undefined) {
    throw new Error('观察方结果缺少本次运行标识（runId）');
  }
  for (const item of report.checks ?? []) {
    console.log(`  ${item.ok === false ? 'FAIL' : 'PASS'} ${item.name}`);
  }
  if (observerCode !== 0 || report.ok !== true) {
    throw new Error(`场景 ${round.name} 验证失败：${report.error ?? `退出码 ${observerCode}`}`);
  }
  return report;
}

async function main() {
  if (!existsSync(join(extension, 'package.json'))) {
    console.error(`扩展目录缺少 package.json：${extension}`);
    process.exit(1);
  }
  if (spawnSync('which', ['svn'], { encoding: 'utf8' }).status !== 0) {
    console.error('PATH 上找不到 svn（需要 1.15+；Homebrew 安装通常在 /opt/homebrew/bin）');
    process.exit(1);
  }
  console.log(`跨宿主操作锁继承验收\n  扩展目录：${extension}\n  产物目录：${output}`);
  const reports = [];
  try {
    for (const round of ROUNDS) {
      round.roundDir = join(output, round.name);
      reports.push(await runRound(round));
    }
  } catch (error) {
    console.error('\n失败：');
    console.error('- ' + (error instanceof Error ? error.message : String(error)));
    for (const round of ROUNDS) {
      const ownerLog = join(round.roundDir ?? '', 'owner.log');
      if (existsSync(ownerLog)) {
        console.error(`--- ${round.name} 写入方日志（末 30 行）---`);
        console.error(readFileSync(ownerLog, 'utf8').trimEnd().split('\n').slice(-30).join('\n'));
      }
    }
    console.error(`产物目录已保留：${output}`);
    process.exit(1);
  }
  const total = reports.reduce((sum, report) => sum + (report.checks?.length ?? 0), 0);
  console.log(`\n两个场景全部通过（共 ${total} 项检查，产物目录 ${output}）`);
}

main();
