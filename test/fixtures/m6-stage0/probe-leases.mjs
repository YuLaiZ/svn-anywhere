#!/usr/bin/env node
/**
 * 资源键与租约继承运行时核验探针（本文件为新增探针，不改动仓库其他内容）。
 *
 * 子命令（观察者主流程会自行拉起，也可手动单独运行）：
 *   hold-repo <repoKey> <releaseFile> <readyFile>
 *       打开仓库键唯一锁文件并以独占模式加锁，把加锁结果写入 ready 文件，
 *       常驻等待 release 文件出现后退出；不显式解锁，锁随进程退出由内核释放。
 *   host-svnmucc [--no-helper]
 *       R2 宿主：取仓库键租约，经锁助手 run 启动 svnmucc（提交说明含
 *       [HOLD]，被 pre-commit 钩子挂住），登记 pid 后关闭自己的描述符并
 *       立即退出；--no-helper 为不经助手的对照宿主。
 *   host-export [--no-helper]
 *       R3 宿主：取目的路径键租约（目标独占 + 每级祖先共享），经锁助手
 *       run 启动 svn export，登记 pid 并 SIGSTOP 后退出；--no-helper 对照。
 *   （默认，无子命令）
 *       观察者主流程：编排 R1/R2/R3/R4，产出 events.jsonl 与 SUMMARY.md。
 *
 * 环境变量（probe-leases.sh 注入）：WORK_DIR、ROOT、OUT_DIR、CFG_DIR、
 * LOCKS_DIR、HELPER、M6_SVN、M6_SVNMUCC、M6_SVNADMIN、M6_SVNLOOK。
 * 所有 svn/svnmucc 调用一律带隔离的 --config-dir 与 --non-interactive，
 * 不触碰 ~/.subversion。
 */
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync, closeSync, constants, existsSync, mkdirSync, openSync,
  readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 仓库内锁助手源码：与 scripts/esbuild.mjs 的扩展构建用相同 cc 参数编译。
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const HELPER_SRC = join(REPO_ROOT, 'src', 'native', 'workspace-lock.c');

const env = process.env;
const WORK_DIR = env.WORK_DIR ?? '/tmp/svn-anywhere-m6-stage0';
const ROOT = env.ROOT ?? join(WORK_DIR, 'v5');
const OUT_DIR = env.OUT_DIR ?? join(WORK_DIR, 'out', 'v5');
const CFG_DIR = env.CFG_DIR ?? join(WORK_DIR, 'config-dir-leases');
const HELPER = env.HELPER ?? join(WORK_DIR, 'helper', 'workspace-lock');
const LOCKS_DIR = env.LOCKS_DIR ?? join(ROOT, 'locks');
const SVN = env.M6_SVN ?? 'svn';
const SVNMUCC = env.M6_SVNMUCC ?? 'svnmucc';
const SVNADMIN = env.M6_SVNADMIN ?? 'svnadmin';
const SVNLOOK = env.M6_SVNLOOK ?? 'svnlook';
const ACTOR = env.PROBE_ACTOR ?? 'observer';
const EVENTS_FILE = join(OUT_DIR, 'events.jsonl');
const SELF = process.argv[1];

/** 观察者拉起并需要在收尾时兜底清理的子进程。 */
const spawned = [];

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function now() {
  return new Date().toISOString();
}

/** 追加一行事件：{time, actor, action, target, rc, pid, note}（O_APPEND 单行写入）。 */
function event(action, { target = '', rc = null, pid = null, note = '' } = {}) {
  const line = JSON.stringify({ time: now(), actor: ACTOR, action, target, rc, pid, note });
  appendFileSync(EVENTS_FILE, line + '\n');
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 同步轮询直到 check() 为真或超时（返回最终一次 check 的结果）。 */
function waitUntil(check, timeoutMs, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (check()) return true;
    if (Date.now() >= deadline) return check();
    sleep(stepMs);
  }
}

/* ---------------------------------------------------------------------------
 * 与 src/core/workspaceLock.ts 相同的键规范化与资源展开（照抄实现）。
 * ------------------------------------------------------------------------- */

function canonicalPath(path) {
  let current = resolve(path);
  const suffix = [];
  for (;;) {
    try {
      return join(realpathSync.native(current), ...suffix);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = dirname(current);
      if (parent === current) throw error;
      suffix.unshift(basename(current));
      current = parent;
    }
  }
}

function lockPath(path) {
  const canonical = canonicalPath(path);
  // macOS 卷可不区分大小写，路径尚未创建时也沿用同一锁键。
  return process.platform === 'darwin' ? canonical.normalize('NFC').toLowerCase() : canonical;
}

/** 路径键的资源列表：reverse 后祖先在前、canonical 在最后（mode 序列 s...x）。 */
function resourcesFor(key) {
  const canonical = lockPath(key);
  const resources = [canonical];
  for (let path = dirname(canonical); path !== resources.at(-1); path = dirname(path)) resources.push(path);
  resources.reverse();
  return { canonical, resources };
}

function openLockFiles(resources) {
  return resources.map((path) =>
    openSync(join(LOCKS_DIR, sha256(path) + '.lock'), constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600));
}

/**
 * 仓库键：字符串 `repo:<UUID>`，不经路径规范化，只占单个锁文件、
 * 单个 fd、独占（x）模式，不取祖先共享锁。
 * keepOpen=true 时由调用方负责 close（hold/宿主角色）。
 */
function acquireRepoKey(key, keepOpen = false) {
  const file = join(LOCKS_DIR, sha256(key) + '.lock');
  let fd = openSync(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  const result = spawnSync(HELPER, ['acquire', 'x'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
  const keeper = {
    status: result.status,
    fd,
    close: () => { if (fd >= 0) { closeSync(fd); fd = -1; } },
  };
  if (!keepOpen) keeper.close();
  return keeper;
}

/** 路径键：目标 fd x + 每级祖先 fd s，一次 `helper acquire s ... x`。 */
function acquirePathKey(key, keepOpen = false) {
  const { canonical, resources } = resourcesFor(key);
  const fds = openLockFiles(resources);
  const modes = resources.map((path) => (path === canonical ? 'x' : 's'));
  const result = spawnSync(HELPER, ['acquire', ...modes], { stdio: ['ignore', 'ignore', 'ignore', ...fds] });
  const keeper = {
    status: result.status,
    fds,
    close: () => { while (fds.length) closeSync(fds.pop()); },
  };
  if (!keepOpen || result.status !== 0) keeper.close();
  return keeper;
}

/* ---------------------------------------------------------------------------
 * 进程观测工具。
 * ------------------------------------------------------------------------- */

/** `ps -p <pid> -o pid,ppid,stat,etime,command` 原样输出；进程不存在返回空串。 */
function psInfo(pid) {
  if (pid == null) return '';
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'pid,ppid,stat,etime,command'], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

function childPids(pid) {
  if (pid == null) return [];
  try {
    return execFileSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' })
      .split('\n').filter(Boolean).map(Number);
  } catch {
    return [];
  }
}

/** 进程是否已消亡：ps 无记录，或 stat 含 Z（zombie：内核已回收，锁与 fd 均已释放）。 */
function procGone(pid) {
  const text = psInfo(pid);
  return text === '' || /\bZ\b/.test(text);
}

/** 轮询等待进程消亡（含 zombie）；返回是否消亡。 */
function waitPidGone(pid, timeoutMs) {
  const gone = waitUntil(() => procGone(pid), timeoutMs, 200);
  event('wait-exit', { pid, rc: gone ? 0 : 1, note: gone ? '进程已退出' : '等待超时，进程仍在' });
  return gone;
}

function countFiles(rootPath) {
  let count = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.svn') continue;
      if (entry.isDirectory()) walk(join(dir, entry.name));
      else if (entry.isFile()) count += 1;
    }
  };
  walk(rootPath);
  return count;
}

/* ---------------------------------------------------------------------------
 * 对照表行构造。
 * ------------------------------------------------------------------------- */

function row(stage, key, rc, expect, rcNote = '') {
  return {
    time: now(), stage, key, pid: null, ppid: '-', stat: '-', etime: '-',
    rc, rcNote, expect: String(expect), ok: rc === expect,
  };
}

/** 由 ps 输出解析 pid/ppid/stat/etime 的过程行；ok 与期望文本由调用方给出。 */
function stageRow(stage, pid, psText, ok, expectText, key = '') {
  const data = (psText.split('\n').filter(Boolean)[1] ?? '').trim();
  const parts = data ? data.split(/\s+/) : [];
  return {
    time: now(), stage, key, pid: pid ?? null,
    ppid: parts[1] ?? '-', stat: parts[2] ?? '-', etime: parts[3] ?? '-',
    rc: null, rcNote: '', expect: expectText, ok,
  };
}

function renderRows(rows) {
  const head = '| 时间 | 阶段 | 键/目标 | pid | ppid | stat | etime | rc | 期望 | 一致 |';
  const sep = '|---|---|---|---|---|---|---|---|---|---|';
  const body = rows.map((r) => `| ${r.time} | ${r.stage} | ${r.key || '-'} | ${r.pid ?? '-'} | ${r.ppid} | ${r.stat} | ${r.etime} | ${r.rcNote || (r.rc ?? '-')} | ${r.expect} | ${r.ok ? '是' : '否'} |`);
  return [head, sep, ...body].join('\n');
}

function renderTimeline(items) {
  return ['| 事件 | 时间（UTC） |', '|---|---|',
    ...items.map((t) => `| ${t.label} | ${t.time} |`)].join('\n');
}

/* ---------------------------------------------------------------------------
 * 子进程角色。
 * ------------------------------------------------------------------------- */

/** 拉起 hold-repo 常驻持锁进程。 */
function spawnHold(key, releaseFile, readyFile, actor) {
  const child = spawn(process.execPath, [SELF, 'hold-repo', key, releaseFile, readyFile], {
    stdio: 'ignore',
    env: { ...process.env, PROBE_ACTOR: actor },
  });
  spawned.push(child);
  return child;
}

function holdRepo(key, releaseFile, readyFile) {
  const keeper = acquireRepoKey(key, true);
  writeFileSync(readyFile, String(keeper.status));
  event('hold-acquire', {
    target: key, rc: keeper.status, pid: process.pid,
    note: '仓库键单 fd 独占，常驻等待释放文件',
  });
  if (keeper.status !== 0) process.exit(keeper.status);
  const deadline = Date.now() + 220_000;
  while (!existsSync(releaseFile) && Date.now() < deadline) sleep(100);
  event('hold-exit', { target: key, pid: process.pid, rc: 0, note: '释放文件出现，进程退出（不显式解锁）' });
  process.exit(0);
}

/** 读取宿主登记的 pid 文件（第一行 pid，第二行宿主退出时间）。 */
function readPidFile(file) {
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  return { pid: Number(lines[0]), hostExitAt: lines[1] ?? '' };
}

/**
 * R2 宿主：经锁助手 run 启动 svnmucc 并登记 pid 后立即退出。
 * 锁随继承的描述符留在 helper / svnmucc 上，模拟宿主释放登记后退出。
 */
function hostSvnmucc(useHelper) {
  let lease = null;
  if (useHelper) {
    lease = acquireRepoKey(env.KEY, true);
    event('host-acquire', { target: env.KEY, rc: lease.status, note: '宿主取仓库键独占租约' });
    if (lease.status !== 0) process.exit(3);
  }
  const logFd = openSync(env.LOG_FILE, 'a');
  const args = ['--non-interactive', '--config-dir', CFG_DIR, '--file', env.MSG_FILE,
    '--revision', env.BASE_REV, '--', 'cp', '1', env.SRC_URL, env.DST_URL];
  const child = useHelper
    ? spawn(HELPER, ['run', SVNMUCC, ...args], { stdio: ['ignore', logFd, logFd, lease.fd] })
    : spawn(SVNMUCC, args, { stdio: ['ignore', logFd, logFd] });
  writeFileSync(env.PID_FILE, `${child.pid}\n${now()}\n`);
  event('host-spawn', {
    target: useHelper ? 'helper run svnmucc' : '裸 svnmucc（无租约 fd）', rc: 0, pid: child.pid,
  });
  if (lease) lease.close();
  event('host-exit', { pid: process.pid, rc: 0, note: '宿主退出，锁由继承描述符的子进程维持' });
  process.exit(0);
}

/**
 * R3 宿主：经锁助手 run 启动 svn export，登记 pid 并 SIGSTOP 后退出。
 * 目的路径按现算法展开资源（目标 x + 每级祖先 s），全部租约 fd 传给子进程。
 */
function hostExport(useHelper) {
  const { canonical, resources } = resourcesFor(env.DST);
  let keeper = null;
  if (useHelper) {
    const fds = openLockFiles(resources);
    const modes = resources.map((path) => (path === canonical ? 'x' : 's'));
    const result = spawnSync(HELPER, ['acquire', ...modes], { stdio: ['ignore', 'ignore', 'ignore', ...fds] });
    event('host-acquire', { target: env.DST, rc: result.status, note: `宿主取目的路径键租约（fd 数=${fds.length}）` });
    if (result.status !== 0) {
      while (fds.length) closeSync(fds.pop());
      process.exit(3);
    }
    keeper = { fds, close: () => { while (fds.length) closeSync(fds.pop()); } };
  }
  const logFd = openSync(env.LOG_FILE, 'a');
  const args = ['export', '--non-interactive', '--config-dir', CFG_DIR, '--', env.SRC_URL, env.DST];
  const child = useHelper
    ? spawn(HELPER, ['run', SVN, ...args], { stdio: ['ignore', logFd, logFd, ...keeper.fds] })
    : spawn(SVN, args, { stdio: ['ignore', logFd, logFd] });
  writeFileSync(env.PID_FILE, `${child.pid}\n${now()}\n`);
  process.kill(child.pid, 'SIGSTOP');
  event('host-spawn', {
    target: useHelper ? 'helper run svn export' : '裸 svn export（无租约 fd）', rc: 0, pid: child.pid,
    note: useHelper ? '已 SIGSTOP helper' : '已 SIGSTOP svn（对照）',
  });
  if (keeper) keeper.close();
  event('host-exit', { pid: process.pid, rc: 0, note: '宿主退出' });
  process.exit(0);
}

/* ---------------------------------------------------------------------------
 * R1：仓库键只占单个锁文件，与路径键互不冲突。
 * ------------------------------------------------------------------------- */

/** R1-5：照抄 lockPath 对非路径键与相对路径求值，记录旁路必要性的证据。 */
function bypassEvidence(uuid) {
  const notes = [];
  const prevCwd = process.cwd();
  process.chdir(ROOT);
  try {
    const polluted = lockPath('repo:' + uuid);
    notes.push(`字符串键 'repo:<uuid>' 照抄 lockPath（cwd=${ROOT}）→ 得到 '${polluted}'：` +
      '非绝对键被 resolve 拼进当前工作目录，键随 cwd 漂移、不同窗口不一致（未抛异常）——仓库键必须旁路 lockPath。');
    const rel = lockPath('wcA');
    notes.push(`相对路径 'wcA' 照抄 lockPath → 得到 '${rel}'：同样依赖 cwd，进程间不稳定。`);
    const abs = lockPath(join(ROOT, 'wcA'));
    notes.push(`绝对路径经 lockPath → '${abs}'：realpath 解析 /tmp 符号链接并做 macOS 小写折叠，与各进程取键一致。`);
  } catch (error) {
    notes.push(`lockPath 抛出异常：${error.code ?? ''} ${error.message}`);
  } finally {
    process.chdir(prevCwd);
  }
  event('r1-bypass', { rc: 0, note: notes.join(' ') });
  return notes;
}

function runR1(uuid) {
  const rows = [];
  const wcA = join(ROOT, 'wcA');
  const wcB = join(ROOT, 'wcB');
  mkdirSync(wcA, { recursive: true });
  mkdirSync(wcB, { recursive: true });
  const repoKey = 'repo:' + uuid;
  const otherKey = 'repo:' + randomUUID();
  event('r1-start', { target: repoKey, note: `对照仓库键=${repoKey}，另一仓库键=${otherKey}` });

  // 进程 A 持仓库键，观察者依次尝试各类键。
  const releaseA = join(ROOT, 'release-A');
  const readyA = join(ROOT, 'ready-A');
  const a = spawnHold(repoKey, releaseA, readyA, 'hold-repo-A');
  const ready = waitUntil(() => existsSync(readyA), 10_000, 50);
  const rcA = ready ? Number(readFileSync(readyA, 'utf8') || '-1') : -1;
  event('r1-ready', { pid: a.pid, rc: rcA, note: ready ? '宿主 A 已持仓库键' : '宿主 A 未就绪' });
  rows.push(row('R1-2 宿主 A 取仓库键', repoKey, rcA, 0));

  // R1-2a 同一仓库键 → 期望被拒。
  const t1 = acquireRepoKey(repoKey);
  event('r1-acquire', { target: repoKey, rc: t1.status, note: '同一仓库键，A 持有中' });
  rows.push(row('R1-2a 同一仓库键（A 持有中）', repoKey, t1.status, 1));

  // R1-2b 路径键 → 期望成功。
  const t2 = acquirePathKey(wcA);
  event('r1-acquire', { target: wcA, rc: t2.status, note: '路径键（祖先 s + 目标 x）' });
  rows.push(row('R1-2b 路径键 wcA（与仓库键并存）', wcA, t2.status, 0));

  // R1-2c 另一仓库键 → 期望成功。
  const t3 = acquireRepoKey(otherKey);
  event('r1-acquire', { target: otherKey, rc: t3.status, note: '另一仓库键' });
  rows.push(row('R1-2c 另一仓库键', otherKey, t3.status, 0));

  // R1-2d 同仓库两份副本的路径键并行持有 → 各自期望成功。
  const holdA = acquirePathKey(wcA, true);
  const holdB = acquirePathKey(wcB, true);
  event('r1-acquire', { target: wcA, rc: holdA.status, note: '两份副本并行持锁之一' });
  event('r1-acquire', { target: wcB, rc: holdB.status, note: '两份副本并行持锁之二' });
  rows.push(row('R1-2d 副本 1 wcA（并行持有）', wcA, holdA.status, 0));
  rows.push(row('R1-2d 副本 2 wcB（并行持有）', wcB, holdB.status, 0));
  holdA.close();
  holdB.close();

  // R1-4 释放 A 后同一仓库键 → 期望成功。
  writeFileSync(releaseA, '');
  const gone = waitPidGone(a.pid, 220_000);
  rows.push(stageRow('R1-4 宿主 A 退出', a.pid, gone ? '' : psInfo(a.pid), gone, '已退出', repoKey));
  const t5 = acquireRepoKey(repoKey);
  event('r1-acquire', { target: repoKey, rc: t5.status, note: 'A 退出后取同一仓库键' });
  rows.push(row('R1-4 A 退出后同一仓库键', repoKey, t5.status, 0));

  // R1-6 交错对照（正向：观察者持路径键，另一进程取仓库键）。
  const held = acquirePathKey(wcA, true);
  event('r1-acquire', { target: wcA, rc: held.status, note: '交错正向：观察者先持路径键' });
  rows.push(row('R1-6 正向：观察者持路径键 wcA', wcA, held.status, 0));
  const releaseB1 = join(ROOT, 'release-B1');
  const readyB1 = join(ROOT, 'ready-B1');
  const b1 = spawnHold(repoKey, releaseB1, readyB1, 'hold-repo-B1');
  waitUntil(() => existsSync(readyB1), 10_000, 50);
  const rcB1 = existsSync(readyB1) ? Number(readFileSync(readyB1, 'utf8') || '-1') : -1;
  event('r1-acquire', { target: repoKey, rc: rcB1, pid: b1.pid, note: '交错正向：路径键持有中另一进程取仓库键' });
  rows.push(row('R1-6 正向：路径键持有中另一进程取仓库键', repoKey, rcB1, 0));
  writeFileSync(releaseB1, '');
  waitPidGone(b1.pid, 20_000);
  // 正向结束先释放观察者的路径键，避免反向测试与自己此前持有的锁相撞。
  held.close();

  // R1-6 交错对照（反向：另一进程先持仓库键，观察者取路径键）。
  const releaseB2 = join(ROOT, 'release-B2');
  const readyB2 = join(ROOT, 'ready-B2');
  const b2 = spawnHold(otherKey, releaseB2, readyB2, 'hold-repo-B2');
  waitUntil(() => existsSync(readyB2), 10_000, 50);
  const rcB2 = existsSync(readyB2) ? Number(readFileSync(readyB2, 'utf8') || '-1') : -1;
  event('r1-acquire', { target: otherKey, rc: rcB2, pid: b2.pid, note: '交错反向：另一进程先持仓库键' });
  rows.push(row('R1-6 反向：另一进程持另一仓库键', otherKey, rcB2, 0));
  const t6 = acquirePathKey(wcA);
  event('r1-acquire', { target: wcA, rc: t6.status, note: '交错反向：仓库键持有中观察者取路径键' });
  rows.push(row('R1-6 反向：仓库键持有中观察者取路径键', wcA, t6.status, 0));
  writeFileSync(releaseB2, '');
  waitPidGone(b2.pid, 20_000);
  held.close();
  return rows;
}

/* ---------------------------------------------------------------------------
 * R2：svnmucc 经锁助手继承仓库键租约。
 * ------------------------------------------------------------------------- */

/** 写 pre-commit 钩子：提交说明含 [HOLD] 时等放行文件，最多 180 秒后放弃。 */
function writeHook(repoPath) {
  const quote = (path) => "'" + path.replaceAll("'", "'\\''") + "'";
  const hook = join(repoPath, 'hooks', 'pre-commit');
  const body = `#!/bin/sh
# 探针钩子：提交说明含 [HOLD] 时等待放行文件出现后放行，最多 180 秒后放弃（exit 1）。
REPOS="$1"
TXN="$2"
GO=${quote(join(ROOT, 'go'))}
{
  echo "=== pre-commit $(date -u +%FT%T.%NZ) repos=$REPOS txn=$TXN"
  echo "log: $(${quote(SVNLOOK)} log -t "$TXN" "$REPOS" 2>&1 | head -2)"
  echo "go: $([ -f "$GO" ] && echo present || echo absent)"
} >> ${quote(join(OUT_DIR, 'hook-debug.log'))} 2>&1
if ${quote(SVNLOOK)} log -t "$TXN" "$REPOS" | grep -qF '[HOLD]'; then
  : > ${quote(join(ROOT, 'hook-reached'))}
  i=0
  while [ ! -f "$GO" ]; do
    [ "$i" -ge 1800 ] && exit 1
    sleep 0.1
    i=$((i + 1))
  done
fi
exit 0
`;
  writeFileSync(hook, body, { mode: 0o755 });
}

function runR2(uuid, repoPath, repoUrl) {
  const rows = [];
  const timeline = [];
  const repoKey = 'repo:' + uuid;

  // 布局 r1：trunk/a.txt + branches/（钩子在此之后才写入，init 不受挂住逻辑影响）。
  const seed = join(ROOT, 'a.txt');
  writeFileSync(seed, 'seed\n');
  // svnmucc 的相对路径 action 需要 -U 指定仓库根 URL。
  execFileSync(SVNMUCC, ['--non-interactive', '--config-dir', CFG_DIR, '-U', repoUrl, '-m', 'init',
    'mkdir', 'trunk', 'mkdir', 'branches', 'put', seed, 'trunk/a.txt']);
  const base = Number(execFileSync(SVNLOOK, ['youngest', repoPath], { encoding: 'utf8' }).trim());
  writeHook(repoPath);
  event('r2-setup', { rc: 0, note: `布局与 pre-commit 钩子就绪，base=${base}` });

  // ---- 主流程：宿主 H 经 helper 继承租约后退出 ----
  rmSync(join(ROOT, 'go'), { force: true });
  const msgFile = join(ROOT, 'msg-hold.txt');
  writeFileSync(msgFile, '[HOLD] 租约继承探针提交\n');
  const pidFile = join(ROOT, 'svnmucc.pid');
  const logFile = join(ROOT, 'svnmucc.log');
  rmSync(pidFile, { force: true });
  const host = spawn(process.execPath, [SELF, 'host-svnmucc'], {
    stdio: 'ignore',
    env: {
      ...process.env, PROBE_ACTOR: 'host-svnmucc', KEY: repoKey, MSG_FILE: msgFile,
      BASE_REV: String(base), SRC_URL: `${repoUrl}/trunk`,
      DST_URL: `${repoUrl}/branches/hold-branch`, PID_FILE: pidFile, LOG_FILE: logFile,
    },
  });
  spawned.push(host);
  waitUntil(() => existsSync(pidFile), 15_000, 50);
  const { pid: helperPid, hostExitAt } = readPidFile(pidFile);
  timeline.push({ label: 'R2 宿主 H 登记 pid 并退出', time: hostExitAt });
  // 等钩子确认挂住（标记文件由钩子在进入等待循环前写入），保证放行时序可靠。
  const hookReached = join(ROOT, 'hook-reached');
  rmSync(hookReached, { force: true });
  const reached = waitUntil(() => existsSync(hookReached), 15_000, 50);
  event('r2-hook', { rc: reached ? 0 : 1, note: reached ? '钩子已挂住 svnmucc' : '钩子未到达（超时）' });

  // 等 svnmucc 真正出现后再记录在途进程证据。
  waitUntil(() => childPids(helperPid).length > 0, 5_000, 50);
  const psHelper = psInfo(helperPid);
  const svnmuccPid = childPids(helperPid)[0] ?? null;
  const psSvn = psInfo(svnmuccPid);
  event('r2-ps', { pid: helperPid, note: psHelper || '（进程不存在）' });
  if (svnmuccPid) event('r2-ps', { pid: svnmuccPid, note: psSvn });
  rows.push(stageRow('R2 主流程 helper 在途（宿主已退出）', helperPid, psHelper,
    Boolean(psHelper) && !/\bZ\b/.test(psHelper), '存活（ppid=1，被收养）', repoKey));
  rows.push(stageRow('R2 主流程 svnmucc 在途', svnmuccPid, psSvn,
    Boolean(psSvn) && !/\bZ\b/.test(psSvn), '存活', repoKey));
  timeline.push({ label: 'R2 记录在途 ps', time: now() });

  // 放行前对同一仓库键 acquire → 期望被拒。
  const before = acquireRepoKey(repoKey);
  event('r2-acquire', { target: repoKey, rc: before.status, note: 'svnmucc 在途（钩子挂住）时取仓库键' });
  rows.push(row('R2 主流程 svnmucc 在途时取仓库键', repoKey, before.status, 1));
  timeline.push({ label: 'R2 放行前 acquire（被拒）', time: now() });

  // 放行并等 helper / svnmucc 退出。
  writeFileSync(join(ROOT, 'go'), '');
  event('r2-go', { rc: 0, note: '写放行文件，钩子放行提交' });
  timeline.push({ label: 'R2 写 go 放行钩子', time: now() });
  const gone = waitPidGone(helperPid, 200_000);
  rows.push(stageRow('R2 主流程 放行后 helper 消失', helperPid, psInfo(helperPid), gone, '已退出', repoKey));
  timeline.push({ label: 'R2 svnmucc/helper 退出', time: now() });

  // 退出后取仓库键 → 期望成功；svn log 确认修订已提交。
  const after = acquireRepoKey(repoKey);
  event('r2-acquire', { target: repoKey, rc: after.status, note: 'svnmucc 退出后取仓库键' });
  rows.push(row('R2 主流程 svnmucc 退出后取仓库键', repoKey, after.status, 0));
  timeline.push({ label: 'R2 退出后 acquire（成功）', time: now() });
  const logXml = execFileSync(SVN, ['log', '--xml', '-v', '-l', '1', repoUrl,
    '--non-interactive', '--config-dir', CFG_DIR], { encoding: 'utf8' });
  const committed = logXml.includes('hold-branch');
  event('r2-log', { rc: committed ? 0 : 1, note: committed ? '最新修订含 hold-branch' : '未发现 hold-branch' });
  rows.push(row('R2 主流程 svn log 确认修订（含 hold-branch）', repoUrl, committed ? 0 : 1, 0));
  rmSync(join(ROOT, 'go'), { force: true });

  // ---- 对照：不经 helper、不带租约 fd ----
  const msgFile2 = join(ROOT, 'msg-plain.txt');
  writeFileSync(msgFile2, '[HOLD] 不经助手的对照提交\n');
  const pidFile2 = join(ROOT, 'svnmucc-plain.pid');
  const logFile2 = join(ROOT, 'svnmucc-plain.log');
  rmSync(pidFile2, { force: true });
  const plain = spawn(process.execPath, [SELF, 'host-svnmucc', '--no-helper'], {
    stdio: 'ignore',
    env: {
      ...process.env, PROBE_ACTOR: 'host-svnmucc-plain', KEY: repoKey, MSG_FILE: msgFile2,
      BASE_REV: String(base), SRC_URL: `${repoUrl}/trunk`,
      DST_URL: `${repoUrl}/branches/plain-branch`, PID_FILE: pidFile2, LOG_FILE: logFile2,
    },
  });
  spawned.push(plain);
  waitUntil(() => existsSync(pidFile2), 15_000, 50);
  const plainInfo = readPidFile(pidFile2);
  timeline.push({ label: 'R2 对照宿主登记 pid 并退出', time: plainInfo.hostExitAt });
  // 对照同样等钩子挂住标记，保证与主流程在相同相位上对照。
  rmSync(hookReached, { force: true });
  const reached2 = waitUntil(() => existsSync(hookReached), 15_000, 50);
  event('r2-hook', { rc: reached2 ? 0 : 1, note: reached2 ? '对照钩子已挂住 svnmucc' : '对照钩子未到达（超时）' });
  waitUntil(() => childPids(plainInfo.pid).length > 0 || psInfo(plainInfo.pid) === '', 5_000, 50);
  const psPlain = psInfo(plainInfo.pid);
  event('r2-ps', { pid: plainInfo.pid, note: psPlain || '（进程不存在）' });
  rows.push(stageRow('R2 对照 svnmucc 在途（无租约）', plainInfo.pid, psPlain,
    Boolean(psPlain) && !/\bZ\b/.test(psPlain), '存活', repoKey));

  // 无租约时同键 acquire → 期望成功（互斥不成立）。
  const ctlBefore = acquireRepoKey(repoKey);
  event('r2-acquire', { target: repoKey, rc: ctlBefore.status, note: '对照：无租约 svnmucc 在途时取仓库键' });
  rows.push(row('R2 对照 无租约 svnmucc 在途时取仓库键', repoKey, ctlBefore.status, 0));
  writeFileSync(join(ROOT, 'go'), '');
  event('r2-go', { rc: 0, note: '对照：写放行文件' });
  const ctlGone = waitPidGone(plainInfo.pid, 200_000);
  rows.push(stageRow('R2 对照 放行后进程消失', plainInfo.pid, psInfo(plainInfo.pid), ctlGone, '已退出', repoKey));
  const logXml2 = execFileSync(SVN, ['log', '--xml', '-v', '-l', '1', repoUrl,
    '--non-interactive', '--config-dir', CFG_DIR], { encoding: 'utf8' });
  rows.push(row('R2 对照 svn log 确认对照修订（含 plain-branch）', repoUrl, logXml2.includes('plain-branch') ? 0 : 1, 0));
  rmSync(join(ROOT, 'go'), { force: true });
  return { rows, timeline };
}

/* ---------------------------------------------------------------------------
 * R3：svn export 经锁助手继承目的路径键租约。
 * ------------------------------------------------------------------------- */

function runR3(repoPath, repoUrl) {
  const rows = [];
  const timeline = [];

  // 200 个小文件入库（r2），让检出与导出内容可核对。
  const payloadDir = join(ROOT, 'payload');
  mkdirSync(payloadDir, { recursive: true });
  const actions = [];
  for (let i = 0; i < 200; i += 1) {
    const name = `f${String(i).padStart(3, '0')}.txt`;
    writeFileSync(join(payloadDir, name), `payload-${i}\n`);
    actions.push('put', join(payloadDir, name), `trunk/${name}`);
  }
  execFileSync(SVNMUCC, ['--non-interactive', '--config-dir', CFG_DIR, '-U', repoUrl, '-m', 'payload', ...actions]);
  const wcX = join(ROOT, 'wcX');
  execFileSync(SVN, ['checkout', '--non-interactive', '--config-dir', CFG_DIR, `${repoUrl}/trunk`, wcX]);
  const wcCount = countFiles(wcX);
  event('r3-setup', { rc: 0, target: wcX, note: `检出完成，普通文件数=${wcCount}` });
  const dst = join(ROOT, 'dst');

  // ---- 主流程：目的路径键租约经 helper 继承 ----
  rmSync(dst, { recursive: true, force: true });
  const pidFile = join(ROOT, 'export.pid');
  const logFile = join(ROOT, 'export.log');
  rmSync(pidFile, { force: true });
  const host = spawn(process.execPath, [SELF, 'host-export'], {
    stdio: 'ignore',
    env: {
      ...process.env, PROBE_ACTOR: 'host-export', SRC_URL: `${repoUrl}/trunk`,
      DST: dst, PID_FILE: pidFile, LOG_FILE: logFile,
    },
  });
  spawned.push(host);
  waitUntil(() => existsSync(pidFile), 15_000, 50);
  const { pid: helperPid, hostExitAt } = readPidFile(pidFile);
  timeline.push({ label: 'R3 宿主登记 pid、SIGSTOP 并退出', time: hostExitAt });
  waitUntil(() => childPids(helperPid).length > 0, 5_000, 50);
  const psHelper = psInfo(helperPid);
  const svnPid = childPids(helperPid)[0] ?? null;
  const psSvn = psInfo(svnPid);
  event('r3-ps', { pid: helperPid, note: psHelper || '（进程不存在）' });
  if (svnPid) event('r3-ps', { pid: svnPid, note: psSvn });
  rows.push(stageRow('R3 主流程 helper 已 STOP（宿主已退出）', helperPid, psHelper,
    /\bT\b/.test(psHelper), 'stat 含 T（stopped）', dst));
  // SIGSTOP 可能早于 helper fork 出 svn：未 fork 时锁由 helper 自己的继承描述符持有，同样成立。
  rows.push(stageRow('R3 主流程 svn 子进程', svnPid, psSvn,
    svnPid === null ? true : Boolean(psSvn) && !/\bZ\b/.test(psSvn),
    svnPid === null ? '未 fork（STOP 早于 fork，锁由 helper 持有）' : '存活（锁由 helper 与 svn 共同持有）', dst));

  // STOP 期间目的路径键 → 期望被拒；源副本根路径键 → 期望成功。
  const before = acquirePathKey(dst);
  event('r3-acquire', { target: dst, rc: before.status, note: 'STOP 期间取目的路径键' });
  rows.push(row('R3 主流程 STOP 期间取目的路径键', dst, before.status, 1));
  const srcLease = acquirePathKey(wcX);
  event('r3-acquire', { target: wcX, rc: srcLease.status, note: '源副本根路径键（导出只对目的取租约）' });
  rows.push(row('R3 主流程 取源副本根 wcX 路径键', wcX, srcLease.status, 0));
  srcLease.close();

  // 放行并等 helper 退出。
  process.kill(helperPid, 'SIGCONT');
  event('r3-sigcont', { pid: helperPid, rc: 0, note: 'SIGCONT 放行 export' });
  timeline.push({ label: 'R3 SIGCONT 放行', time: now() });
  const gone = waitPidGone(helperPid, 120_000);
  rows.push(stageRow('R3 主流程 CONT 后 helper 消失', helperPid, psInfo(helperPid), gone, '已退出', dst));

  // 导出结束后目的路径键 → 期望成功；内容与 wcX 一致。
  const after = acquirePathKey(dst);
  event('r3-acquire', { target: dst, rc: after.status, note: '导出结束后取目的路径键' });
  rows.push(row('R3 主流程 导出结束后取目的路径键', dst, after.status, 0));
  const dstCount = countFiles(dst);
  event('r3-count', { target: dst, rc: dstCount, note: `wcX=${wcCount}` });
  rows.push(row('R3 主流程 目的目录文件数与 wcX 一致', dst, dstCount === wcCount ? 0 : 1, 0, `文件数 ${dstCount}（wcX=${wcCount}）`));

  // ---- 对照：不经 helper、不带租约 fd ----
  rmSync(dst, { recursive: true, force: true });
  const pidFile2 = join(ROOT, 'export-plain.pid');
  const logFile2 = join(ROOT, 'export-plain.log');
  rmSync(pidFile2, { force: true });
  const plain = spawn(process.execPath, [SELF, 'host-export', '--no-helper'], {
    stdio: 'ignore',
    env: {
      ...process.env, PROBE_ACTOR: 'host-export-plain', SRC_URL: `${repoUrl}/trunk`,
      DST: dst, PID_FILE: pidFile2, LOG_FILE: logFile2,
    },
  });
  spawned.push(plain);
  waitUntil(() => existsSync(pidFile2), 15_000, 50);
  const plainInfo = readPidFile(pidFile2);
  timeline.push({ label: 'R3 对照宿主登记 pid、SIGSTOP 并退出', time: plainInfo.hostExitAt });
  const psPlain = psInfo(plainInfo.pid);
  event('r3-ps', { pid: plainInfo.pid, note: psPlain || '（进程不存在）' });
  rows.push(stageRow('R3 对照 svn 已 STOP（无租约）', plainInfo.pid, psPlain,
    /\bT\b/.test(psPlain), 'stat 含 T（stopped）', dst));
  const ctlBefore = acquirePathKey(dst);
  event('r3-acquire', { target: dst, rc: ctlBefore.status, note: '对照：无租约 export STOP 期间取目的路径键' });
  rows.push(row('R3 对照 无租约 export STOP 期间取目的路径键', dst, ctlBefore.status, 0));
  process.kill(plainInfo.pid, 'SIGCONT');
  event('r3-sigcont', { pid: plainInfo.pid, rc: 0, note: '对照：SIGCONT 放行' });
  const ctlGone = waitPidGone(plainInfo.pid, 120_000);
  rows.push(stageRow('R3 对照 CONT 后进程消失', plainInfo.pid, psInfo(plainInfo.pid), ctlGone, '已退出', dst));
  const ctlCount = countFiles(dst);
  event('r3-count', { target: dst, rc: ctlCount, note: `wcX=${wcCount}` });
  rows.push(row('R3 对照 目的目录文件数与 wcX 一致', dst, ctlCount === wcCount ? 0 : 1, 0, `文件数 ${ctlCount}（wcX=${wcCount}）`));
  return { rows, timeline };
}

/* ---------------------------------------------------------------------------
 * R4：现有记录样例（只写样例文件，不改仓库代码）。
 * ------------------------------------------------------------------------- */

function runR4(uuid) {
  const wcXKey = lockPath(join(ROOT, 'wcX'));
  const record = {
    operationId: 'op-m6legacy-sample01',
    wcRoot: wcXKey,
    lockKey: wcXKey,
    kind: 'daily',
    repositoryUuid: uuid,
    targetRelPath: '.',
    nodeKind: 'dir',
    phase: 'running',
    knownRevisions: [],
    updatedAt: Date.now(),
  };
  writeFileSync(join(OUT_DIR, 'legacy-record.sample.json'), `${JSON.stringify(record, null, 2)}\n`);
  event('r4-sample', { target: 'legacy-record.sample.json', rc: 0, note: 'kind=daily 现网格式样例' });
}

/* ---------------------------------------------------------------------------
 * 观察者主流程与汇总。
 * ------------------------------------------------------------------------- */

function writeSummary({ r1Rows, r2Rows, r3Rows, bypassNotes, r2Timeline, r3Timeline, uuid, startedAt }) {
  const bad = [...r1Rows, ...r2Rows, ...r3Rows].filter((r) => !r.ok);
  const lines = [
    '# 资源键与租约继承运行时核验（v5）',
    '',
    `- 运行开始：${startedAt}`,
    `- 仓库 UUID：${uuid}`,
    `- 锁助手：\`${HELPER}\`（与扩展构建相同的 cc 参数编译）`,
    `- 锁目录：\`${LOCKS_DIR}\``,
    `- 事件流水：\`${EVENTS_FILE}\`，每行 {time, actor, action, target, rc, pid, note}`,
    '',
    '## R1 仓库键只占单个锁文件，与路径键互不冲突（双进程锁对照）',
    '',
    '仓库键 = 字符串 `repo:<仓库UUID>`：锁文件名 `sha256(键字符串)+.lock`，单 fd 独占（x），不取祖先共享锁、不经路径规范化；路径键沿用现算法（目标 x + 每级祖先 s）。',
    '',
    renderRows(r1Rows),
    '',
    '### R1-5 旁路必要性证据',
    '',
    ...bypassNotes.map((n) => `- ${n}`),
    '',
    '## R2 svnmucc 经锁助手继承仓库键租约，宿主退出后子进程仍持锁',
    '',
    renderRows(r2Rows),
    '',
    renderTimeline(r2Timeline),
    '',
    '## R3 svn export 经锁助手继承目的路径键租约',
    '',
    renderRows(r3Rows),
    '',
    renderTimeline(r3Timeline),
    '',
    '## R4 现有记录样例',
    '',
    `- 样例文件：\`${join(OUT_DIR, 'legacy-record.sample.json')}\`（kind=daily，字段按 OperationRecord 现网格式）`,
    `- 按 FileOperationStore 规则，该记录的存储文件名应为 \`sha256(operationId)+.json\` = \`${sha256('op-m6legacy-sample01')}.json\``,
    '- 现状：`OperationRecord` 没有键种类字段——记录本身无法区分 lockKey 是路径键还是仓库键；旧记录无 lockKey 时按 wcRoot 兜底（`lockKeyOf`）。',
    '- 键种类缺省读取口径的回归测试留到实施阶段补充。',
    '',
    '## 与预期不符项',
    '',
    ...(bad.length
      ? bad.map((r) => `- ${r.stage}：rc=${r.rcNote || r.rc}，期望 ${r.expect}`)
      : ['- 无（全部与预期一致）']),
    '',
  ];
  writeFileSync(join(OUT_DIR, 'SUMMARY.md'), lines.join('\n'));
}

function observe() {
  const startedAt = now();
  rmSync(ROOT, { recursive: true, force: true });
  rmSync(EVENTS_FILE, { force: true });
  mkdirSync(LOCKS_DIR, { recursive: true, mode: 0o700 });
  mkdirSync(ROOT, { recursive: true });
  mkdirSync(dirname(HELPER), { recursive: true });
  const arch = process.platform === 'darwin'
    ? ['-arch', 'arm64', '-arch', 'x86_64', '-mmacosx-version-min=11.0']
    : [];
  execFileSync(env.CC || 'cc', [...arch, '-Wall', '-Wextra', '-Werror', '-O2', HELPER_SRC, '-o', HELPER],
    { stdio: 'inherit' });
  event('probe-start', { rc: 0, note: `锁助手编译完成：${HELPER}` });

  const repoPath = join(ROOT, 'repo');
  execFileSync(SVNADMIN, ['create', repoPath]);
  const uuid = execFileSync(SVNLOOK, ['uuid', repoPath], { encoding: 'utf8' }).trim();
  const repoUrl = 'file://' + repoPath;
  event('repo-create', { target: repoPath, rc: 0, note: `uuid=${uuid}` });

  const bypassNotes = bypassEvidence(uuid);
  let r1Rows = [];
  let r2Rows = [];
  let r3Rows = [];
  let r2Timeline = [];
  let r3Timeline = [];
  try {
    r1Rows = runR1(uuid);
  } catch (error) {
    event('r1-error', { rc: 1, note: String(error) });
  }
  try {
    ({ rows: r2Rows, timeline: r2Timeline } = runR2(uuid, repoPath, repoUrl));
  } catch (error) {
    event('r2-error', { rc: 1, note: String(error) });
  }
  try {
    ({ rows: r3Rows, timeline: r3Timeline } = runR3(repoPath, repoUrl));
  } catch (error) {
    event('r3-error', { rc: 1, note: String(error) });
  }
  try {
    runR4(uuid);
  } catch (error) {
    event('r4-error', { rc: 1, note: String(error) });
  }

  writeSummary({ r1Rows, r2Rows, r3Rows, bypassNotes, r2Timeline, r3Timeline, uuid, startedAt });
  const bad = [...r1Rows, ...r2Rows, ...r3Rows].filter((r) => !r.ok);
  event('probe-done', { rc: bad.length ? 1 : 0, note: bad.length ? `${bad.length} 项与预期不符` : '全部与预期一致' });
  console.log(`SUMMARY: ${join(OUT_DIR, 'SUMMARY.md')}`);
  console.log(`事件流水: ${EVENTS_FILE}`);
  console.log(bad.length ? `与预期不符 ${bad.length} 项（详见 SUMMARY）` : '全部与预期一致');
}

/* --------------------------------------------------------------------------- */

const [, , cmd, ...rest] = process.argv;
if (cmd === 'hold-repo') holdRepo(rest[0], rest[1], rest[2]);
else if (cmd === 'host-svnmucc') hostSvnmucc(!process.argv.includes('--no-helper'));
else if (cmd === 'host-export') hostExport(!process.argv.includes('--no-helper'));
else observe();
