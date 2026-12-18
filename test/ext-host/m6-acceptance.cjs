'use strict';
/**
 * 真实 Extension Host 验收入口：面板编程驱动、命令注册与恢复入口、
 * 属性面板真实写入等领域检查的总调度。
 *
 * 由 scripts/extension-host-test.mjs 经 --extensionTestsPath 加载：
 *   node scripts/extension-host-test.mjs --extension . \
 *     --tests test/ext-host/m6-acceptance.cjs --out <目录> --timeout 300000
 *
 * 入口职责：
 * - 隔离 HOME：扩展宿主 spawn 的 svn 子进程继承本进程环境（svnCli 的统一
 *   env 展开自 process.env），把 HOME 指向产物目录下的隔离副本并预置
 *   .subversion/config（关闭凭据缓存、明文凭据与任何钥匙串写入）后，
 *   本验收期间的所有 svn 子进程都不读写用户真实配置、不向系统钥匙串写凭据；
 * - 构建本地 svnadmin 仓库与三份工作副本夹具（svn 调用统一携带
 *   --non-interactive --no-auth-cache --config-dir 隔离目录）；
 * - 把扩展实际使用的 window 对象的交互方法替换为按队列应答的桩（记录每次调用与应答，
 *   队列耗尽抛错），命令链路的人机交互可编程驱动、可断言；
 * - 顺序执行各领域检查模块；模块文件不存在登记 skipped（不算失败），
 *   一个模块失败后继续执行后续模块。领域模块各自搭建所需的附加夹具，
 *   不依赖其他模块先运行；环境变量 M6_ACCEPTANCE_AREAS（逗号分隔的领域名）
 *   只运行列出的领域，供单个模块调试。HTTP/SVN 夹具的地址与测试账号经
 *   SVN_ANYWHERE_ACCEPTANCE_OPEN（匿名只读仓库，svn://）/ _OPEN_HTTP（同一
 *   仓库的 HTTP 入口）/ _RESTRICTED（受限仓库根，HTTPv2）/ _RESTRICTED_SVN
 *   （同一仓库的 svn:// 入口）/ _RESTRICTED_V1（同一仓库的旧 HTTPv1 入口）
 *   与测试账号 _RW_USER / _RW_PASS / _RO_USER / _RO_PASS 传入（ctx.urls、
 *   ctx.accounts），未提供的附加场景由模块经 ctx.skip 登记为跳过；
 * - 结果写入 $M4_EXT_HOST_OUT/result.json（runId 来自环境变量，防旧结果冒充）。
 */
const vscode = require('vscode');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const OUT_DIR = process.env.M4_EXT_HOST_OUT;
const RUN_ID = process.env.M4_EXT_HOST_RUN_ID || null;
const ALL_AREAS = ['registry', 'properties', 'locks', 'repo-write', 'merge', 'native'];
const AREAS = process.env.M6_ACCEPTANCE_AREAS === undefined
  ? ALL_AREAS
  : process.env.M6_ACCEPTANCE_AREAS.split(',').map((area) => area.trim()).filter((area) => area !== '');
const EXTENSION_ID = 'yulaiz.svn-anywhere';
/** 面板宿主与视图的协议版本（与 src/host/panel/protocol.ts 的常量一致）。 */
const PROTOCOL_VERSION = 1;

/* 规定的 [auth] 节：svn 子进程不缓存凭据、不写任何钥匙串或明文凭据文件。 */
const AUTH_CONFIG = [
  '[auth]',
  'store-auth-creds = no',
  'store-passwords = no',
  'password-stores =',
  'store-plaintext-passwords = no',
  '',
].join('\n');
/* 配置生效的运行时观察探针：enable-auto-props 让 `svn add` 对匹配文件自动
 * 附带探针属性，随后只读的 `svn proplist` 即可确认子进程读到的确实是隔离
 * HOME 下这份配置，而不是用户真实配置（不依赖人工判读）。 */
const PROBE_CONFIG = [
  '',
  '[miscellany]',
  'enable-auto-props = yes',
  '',
  '[auto-props]',
  '*.svnaproprobe = svn:mime-type=application/x-svn-anywhere-config-probe',
  '',
].join('\n');
const PROBE_FILE = 'acceptance-config-probe.svnaproprobe';

/* ------------------------------ 结果与检查 ------------------------------ */

function createContext() {
  const checks = [];
  const skipped = [];
  const state = { area: 'setup' };
  const ctx = {
    vscode,
    api: undefined,
    registry: undefined,
    scratch: undefined,
    fixture: {
      repoPath: undefined,
      repoUrl: undefined,
      trunkA: undefined,
      trunkB: undefined,
      branch: undefined,
      branchName: 'dev',
      trunkRevision: undefined,
    },
    svnRawBin: 'svn',
    window: undefined,
    urls: {
      open: process.env.SVN_ANYWHERE_ACCEPTANCE_OPEN,
      openHttp: process.env.SVN_ANYWHERE_ACCEPTANCE_OPEN_HTTP,
      restricted: process.env.SVN_ANYWHERE_ACCEPTANCE_RESTRICTED,
      restrictedSvn: process.env.SVN_ANYWHERE_ACCEPTANCE_RESTRICTED_SVN,
      restrictedV1: process.env.SVN_ANYWHERE_ACCEPTANCE_RESTRICTED_V1,
    },
    /**
     * HTTP/SVN 夹具的测试账号（由调用方经环境变量传入，仓库里不保存口令）：
     * rw 可读写，ro 只读且不可读受限目录。未提供时相关领域检查登记为跳过。
     */
    accounts: {
      rw: { user: process.env.SVN_ANYWHERE_ACCEPTANCE_RW_USER, pass: process.env.SVN_ANYWHERE_ACCEPTANCE_RW_PASS },
      ro: { user: process.env.SVN_ANYWHERE_ACCEPTANCE_RO_USER, pass: process.env.SVN_ANYWHERE_ACCEPTANCE_RO_PASS },
    },
    /** 登记一条通过的检查（detail 可选）。 */
    step(name, detail) {
      checks.push({ name, area: state.area, ok: true, ...(detail === undefined ? {} : { detail }) });
    },
    /**
     * 登记一条跳过（不算失败、不计入通过项）：领域模块内的附加场景缺少
     * 夹具或环境（如 HTTP 夹具不可达）时如实记录原因。
     */
    skip(name, detail) {
      skipped.push({ area: state.area, name, detail });
    },
    /** 断言：条件不成立即抛错（当前领域模块失败，后续模块继续）。 */
    check(condition, message) {
      if (!condition) {
        throw new Error(`检查失败：${message}`);
      }
    },
    async until(predicate, message, timeoutMs = 18000) {
      const deadline = Date.now() + timeoutMs;
      let last;
      for (;;) {
        try {
          last = await predicate();
        } catch (err) {
          last = false;
          if (Date.now() >= deadline) {
            throw new Error(`${message}（轮询出错：${String(err && err.message ? err.message : err)}）`);
          }
        }
        if (last) {
          return last;
        }
        if (Date.now() >= deadline) {
          throw new Error(`${message}（等待 ${timeoutMs} ms 超时）`);
        }
        await delay(100);
      }
    },
  };
  ctx.delay = delay;
  return { ctx, checks, skipped, state };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ------------------------------ HOME 隔离 ------------------------------ */

function setupIsolatedHome(ctx) {
  const home = path.join(OUT_DIR, 'home');
  const svnUserConfig = path.join(home, '.subversion');
  fs.mkdirSync(svnUserConfig, { recursive: true });
  fs.writeFileSync(path.join(svnUserConfig, 'config'), AUTH_CONFIG + PROBE_CONFIG);
  // 先于扩展激活设置：激活时的启动探测与之后所有 spawn 的子进程都继承它。
  process.env.HOME = home;
  ctx.isolatedHome = home;
  return home;
}

/* ------------------------------ svn 调用封装 ------------------------------ */

/**
 * 运行 svn：自动追加 --non-interactive --no-auth-cache --config-dir <隔离>。
 * 三个全局选项插在子命令之后（`--` 位置参数分隔符之前），避免被带 `--` 的
 * 调用当作位置参数吞掉。返回 { stdout, stderr, rc }；非零退出码不抛错
 * （调用方按 rc 分支断言）。
 */
function makeSvnRunner(ctx, configDir) {
  return function svn(args, options = {}) {
    const globalFlags = ['--non-interactive', '--no-auth-cache', '--config-dir', configDir];
    const full = args.length > 0 && !args[0].startsWith('-')
      ? [args[0], ...globalFlags, ...args.slice(1)]
      : [...args, ...globalFlags];
    try {
      const stdout = execFileSync(ctx.svnRawBin, full, {
        encoding: 'utf8',
        cwd: options.cwd,
        env: options.env ?? process.env,
        timeout: 60_000,
      });
      return { stdout: stdout ?? '', stderr: '', rc: 0 };
    } catch (err) {
      return {
        stdout: typeof err.stdout === 'string' ? err.stdout : '',
        stderr: typeof err.stderr === 'string' ? err.stderr : '',
        rc: typeof err.status === 'number' ? err.status : -1,
      };
    }
  };
}

/* ------------------------------ 窗口桩 ------------------------------ */

const STUBBED_WINDOW_METHODS = [
  'showInputBox',
  'showQuickPick',
  'showOpenDialog',
  'showSaveDialog',
  'showInformationMessage',
  'showWarningMessage',
  'showErrorMessage',
];

/** 参数/应答的短摘要（循环安全，供 calls 与失败消息使用）。 */
function preview(value, depth = 0) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'string') {
    return JSON.stringify(value.length > 80 ? `${value.slice(0, 80)}…` : value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'function') return '[function]';
  if (Array.isArray(value)) {
    if (depth > 2) return '[…]';
    return `[${value.slice(0, 8).map((item) => preview(item, depth + 1)).join(', ')}]`;
  }
  if (typeof value === 'object') {
    if (depth > 2) return '{…}';
    const keys = Object.keys(value).slice(0, 8);
    return `{${keys.map((key) => `${key}: ${preview(value[key], depth + 1)}`).join(', ')}}`;
  }
  return String(value);
}

/**
 * 安装窗口交互桩。应答形态（按入队顺序消费，undefined 表示「取消」）：
 * - 字符串：InputBox 输入该文本；QuickPick 按候选 label 匹配选中；消息框按按钮文本匹配；
 * - { pick: 文本 }：QuickPick 选中该候选；
 * - { text: 文本 }：InputBox 输入；
 * - { uris: [vscode.Uri…] }：showOpenDialog 返回该数组，showSaveDialog 返回首个；
 * - { item: 按钮文本 }：消息框返回匹配的按钮；
 * - 函数：(call) => 上述任意应答（call 含 method/args）。
 * 队列耗尽时抛错（用例应答与实际交互序列不符），不静默返回 undefined。
 * 同时记录每次调用的方法名、参数与应答，供领域模块断言交互序列。
 */
function installWindowStub(ctx) {
  const stubState = { queue: [], calls: [] };
  const originals = new Map();
  // 窗口方法替换在扩展实际使用的对象上：本入口可能不在被测扩展目录内
  // （例如以解压后的 VSIX 为扩展时），此时 require('vscode') 拿到的是另一份 API。
  const extensionWindow = ctx.extensionWindow;
  ctx.check(extensionWindow !== undefined, '扩展没有暴露它使用的 window 对象（globalThis.__svnAnywhereAcceptance.window）');
  for (const method of STUBBED_WINDOW_METHODS) {
    originals.set(method, extensionWindow[method]);
    extensionWindow[method] = async (...args) => {
      const call = { method, args: [...args], answer: undefined, error: undefined };
      stubState.calls.push(call);
      if (stubState.queue.length === 0) {
        call.error = 'no-queued-answer';
        throw new Error(
          `窗口交互桩的应答队列已空，但 ${method} 被调用（参数：${preview(args)}）。`
          + '用例的应答序列与实际交互不符：请为这次交互 enqueue 应答。',
        );
      }
      const queued = stubState.queue.shift();
      const answer = typeof queued === 'function' ? queued(call) : queued;
      call.answer = preview(answer);
      if (answer === undefined) {
        return undefined;
      }
      if (typeof answer === 'string') {
        return resolveTextAnswer(method, args, answer, call);
      }
      if (typeof answer !== 'object') {
        throw unusableAnswer(method, answer, call);
      }
      if (answer.pick !== undefined) {
        const picked = findPickedItem(args[0], answer.pick);
        if (picked === undefined) {
          throw unusableAnswer(method, answer, call, `候选列表：${preview(args[0])}`);
        }
        return picked;
      }
      if (typeof answer.text === 'string') {
        return answer.text;
      }
      if (Array.isArray(answer.uris)) {
        return method === 'showSaveDialog' ? answer.uris[0] : answer.uris;
      }
      if (answer.item !== undefined) {
        const button = findMessageButton(args, answer.item);
        if (button === undefined) {
          throw unusableAnswer(method, answer, call, `按钮列表：${preview(args.slice(1))}`);
        }
        return button;
      }
      throw unusableAnswer(method, answer, call);
    };
  }
  ctx.window = {
    /** 把若干应答按顺序排队；undefined 表示取消。 */
    enqueue(...answers) {
      stubState.queue.push(...answers);
    },
    calls: stubState.calls,
    /** 清空待消费应答与已记录调用（每个交互步骤后调用，避免错位）。 */
    clear() {
      stubState.queue.length = 0;
      stubState.calls.length = 0;
    },
    /** 交互序列诊断：已记录调用的「方法 → 应答」列表。 */
    describe() {
      return stubState.calls.map((call) => `${call.method} → ${call.answer ?? call.error ?? '?'}`);
    },
  };
  return originals;
}

function unusableAnswer(method, answer, call, extra) {
  return new Error(
    `窗口桩无法把应答 ${preview(answer)} 应用到 ${method}（参数：${preview(call.args)}）`
    + `${extra ? `；${extra}` : ''}`,
  );
}

function findPickedItem(items, label) {
  if (!Array.isArray(items)) {
    return undefined;
  }
  return items.find((item) => item !== undefined && item !== null
    && (item === label || item.label === label));
}

function findMessageButton(args, text) {
  for (const arg of args.slice(1)) {
    if (typeof arg === 'string' && arg === text) return arg;
    if (arg !== undefined && arg !== null && typeof arg === 'object' && arg.title === text) return arg;
  }
  return undefined;
}

function resolveTextAnswer(method, args, text, call) {
  if (method === 'showQuickPick') {
    const picked = findPickedItem(args[0], text);
    if (picked === undefined) {
      throw unusableAnswer(method, text, call, `候选列表：${preview(args[0])}`);
    }
    return picked;
  }
  if (method === 'showInformationMessage' || method === 'showWarningMessage' || method === 'showErrorMessage') {
    const button = findMessageButton(args, text);
    if (button === undefined) {
      throw unusableAnswer(method, text, call, `按钮列表：${preview(args.slice(1))}`);
    }
    return button;
  }
  // showInputBox 及其他：文本即输入值。
  return text;
}

function restoreWindowStub(originals, extensionWindow) {
  for (const [method, original] of originals) {
    extensionWindow[method] = original;
  }
}

/* ------------------------------ 夹具 ------------------------------ */

function buildFixture(ctx) {
  const scratch = path.join(OUT_DIR, 'fixture');
  const svnConfigDir = path.join(OUT_DIR, 'svn-config');
  fs.mkdirSync(svnConfigDir, { recursive: true });
  const svn = makeSvnRunner(ctx, svnConfigDir);
  ctx.svn = svn;
  ctx.svnConfigDir = svnConfigDir;

  const repoPath = path.join(scratch, 'repo');
  fs.mkdirSync(scratch, { recursive: true });
  // svnadmin 只做本地建库（不联网、不读 auth 配置，也不支持全局选项）。
  execFileSync('svnadmin', ['create', repoPath]);
  const repoUrl = pathToFileURL(repoPath).href;
  ctx.scratch = scratch;
  ctx.fixture.repoPath = repoPath;
  ctx.fixture.repoUrl = repoUrl;

  // r1：一次性 import 基本布局。空目录不入库，先各放 .keep 再删除保证目录存在。
  const importDir = path.join(scratch, 'import');
  const trunkDir = path.join(importDir, 'trunk');
  fs.mkdirSync(trunkDir, { recursive: true });
  fs.writeFileSync(path.join(trunkDir, 'a.txt'), 'a1\na2\na3\n');
  fs.writeFileSync(path.join(trunkDir, 'need-lock.txt'), 'lock me\n');
  fs.mkdirSync(path.join(trunkDir, '中文 目录'), { recursive: true });
  fs.writeFileSync(path.join(trunkDir, '中文 目录', 'n.txt'), 'nested\n');
  fs.writeFileSync(path.join(trunkDir, 'b@3.txt'), 'at sign\n');
  fs.writeFileSync(path.join(trunkDir, 'keep.txt'), 'keep\n');
  fs.writeFileSync(path.join(trunkDir, 'del.txt'), 'delete me\n');
  for (const name of ['branches', 'tags', 'releases']) {
    const dir = path.join(importDir, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.keep'), '');
  }
  assertOk(svn(['import', '--quiet', '-m', 'acceptance fixture layout', '--', importDir, repoUrl]), 'import 基本布局失败');

  // r2：删除三个 .keep，branches/tags/releases 目录保留在仓库里。
  assertOk(svn([
    'rm', '-m', 'drop keep files',
    '--', `${repoUrl}/branches/.keep`, `${repoUrl}/tags/.keep`, `${repoUrl}/releases/.keep`,
  ]), '删除 .keep 失败');

  // r3：trunk 的开关属性基线（svn:needs-lock 带属性；a.txt 预置 eol-style）。
  const trunkWorking = path.join(scratch, 'wc-trunk');
  assertOk(svn(['checkout', '--quiet', '--', `${repoUrl}/trunk`, trunkWorking]), '检出 trunk 失败');
  assertOk(svn(['propset', 'svn:needs-lock', '*', '--', 'need-lock.txt'], { cwd: trunkWorking }), '设置 svn:needs-lock 失败');
  assertOk(svn(['propset', 'svn:eol-style', 'native', '--', 'a.txt'], { cwd: trunkWorking }), '设置 svn:eol-style 失败');
  assertOk(svn(['commit', '--quiet', '-m', 'seed properties', '--', trunkWorking]), '提交属性基线失败');
  const headAfterProps = svn(['info', '--show-item', 'revision', '--', repoUrl]);
  assertOk(headAfterProps, '读取仓库修订失败');
  const trunkRevision = Number(headAfterProps.stdout.trim());
  assertOk({ rc: Number.isInteger(trunkRevision) && trunkRevision > 0 ? 0 : 1, stderr: 'revision 不是正整数' }, '仓库修订不是正整数');
  ctx.fixture.trunkRevision = trunkRevision;

  // r4：从 trunk 当前修订复制出分支。
  assertOk(svn([
    'cp', '-m', 'create dev branch',
    '--', `${repoUrl}/trunk@${trunkRevision}`, `${repoUrl}/branches/${ctx.fixture.branchName}`,
  ]), '复制分支失败');

  // 其余两份工作副本（wc-trunk-2 干净基线；wc-branch 指向分支）。
  ctx.fixture.trunkB = path.join(scratch, 'wc-trunk-2');
  assertOk(svn(['checkout', '--quiet', '--', `${repoUrl}/trunk`, ctx.fixture.trunkB]), '检出第二份 trunk 失败');
  ctx.fixture.branch = path.join(scratch, 'wc-branch');
  assertOk(svn(['checkout', '--quiet', '--', `${repoUrl}/branches/${ctx.fixture.branchName}`, ctx.fixture.branch]), '检出分支失败');
  ctx.fixture.trunkA = trunkWorking;

  // wc-trunk 的本地现场：一处内容修改 + 一个未纳管文件。
  fs.appendFileSync(path.join(trunkWorking, 'a.txt'), 'local edit\n');
  fs.writeFileSync(path.join(trunkWorking, 'untracked.txt'), 'unversioned\n');

  ctx.step('本地仓库与三份工作副本夹具就绪', `仓库=${repoPath} trunk@r${trunkRevision} 分支=${ctx.fixture.branchName}`);
}

function assertOk(outcome, message) {
  if (!outcome || outcome.rc !== 0) {
    throw new Error(`${message}：rc=${outcome ? outcome.rc : '?'} stderr=${outcome ? outcome.stderr.trim() : ''}`);
  }
}

/** 配置生效自检：隔离 HOME 下的 auto-props 探针必须出现在 svn add 的结果里。 */
function verifyIsolatedConfig(ctx) {
  const version = execFileSync(ctx.svnRawBin, ['--version', '--quiet'], {
    encoding: 'utf8', env: process.env, timeout: 30_000,
  }).trim();
  ctx.check(version.length > 0, 'svn --version --quiet 没有输出版本号');
  ctx.step('svn 子进程可用（继承本进程环境）', version);

  // 探针特意不带 --config-dir：该选项会完全替代 HOME 配置目录，而这里要
  // 验证的正是扩展 spawn 的 svn 子进程（仅凭继承的隔离 HOME）读到的配置。
  const runRaw = (args, cwd) => {
    try {
      return {
        stdout: execFileSync(ctx.svnRawBin, args, { encoding: 'utf8', cwd, env: process.env, timeout: 30_000 }),
        stderr: '',
        rc: 0,
      };
    } catch (err) {
      return {
        stdout: typeof err.stdout === 'string' ? err.stdout : '',
        stderr: typeof err.stderr === 'string' ? err.stderr : '',
        rc: typeof err.status === 'number' ? err.status : -1,
      };
    }
  };

  const trunk = ctx.fixture.trunkA;
  const probe = path.join(trunk, PROBE_FILE);
  fs.writeFileSync(probe, 'probe\n');
  try {
    const added = runRaw(['add', '--', PROBE_FILE], trunk);
    ctx.check(added.rc === 0, `svn add 探针文件失败：${added.stderr.trim()}`);
    const listed = runRaw(['proplist', '--', PROBE_FILE], trunk);
    ctx.check(
      listed.rc === 0 && listed.stdout.includes('svn:mime-type'),
      `隔离 HOME 的 svn 配置未生效：auto-props 探针属性没有出现（${listed.stdout.trim()}）`,
    );
    ctx.step('svn 子进程读取的是隔离 HOME 的配置（auto-props 探针生效）', listed.stdout.trim().replace(/\n/g, '、'));
  } finally {
    runRaw(['revert', '--', PROBE_FILE], trunk);
    fs.rmSync(probe, { force: true });
  }
}

/* ------------------------------ 面板编程驱动封装 ------------------------------ */

function makePanelDriver(ctx) {
  const seq = { request: 0, input: 0 };
  const summarize = (insp) => {
    if (!insp) return '面板不存在';
    const s = insp.state;
    if (!s) return '尚无状态';
    return preview({
      sessionId: insp.sessionId,
      busy: s.busy,
      writeLocked: s.writeLocked,
      targetLabel: s.targetLabel,
      banners: (s.banners ?? []).map((banner) => banner.id),
      tableRows: s.table ? s.table.rows.map((row) => row.id) : undefined,
    }, 1);
  };
  return {
    /** 轮询面板状态直到 predicate(state) 成立。 */
    async wait(panelId, predicate, message, timeoutMs = 18000) {
      // 超时消息带上轮询期间最后一次看到的面板实况（等待结束后再拼，才不是空的）。
      let lastSummary = '';
      try {
        await ctx.until(() => {
          const insp = ctx.api.inspectPanel(panelId);
          lastSummary = summarize(insp);
          return insp !== undefined && predicate(insp.state);
        }, message, timeoutMs);
      } catch (err) {
        throw new Error(`${(err && err.message) || err}（panelId=${panelId}，最后状态=${lastSummary}）`);
      }
    },
    /**
     * 取当前 sessionId 构造合法意图消息并注入（协议版本、requestId 自动补齐；
     * syncInput 未带 inputRevision 时自动补单调递增序号，领域模块只描述意图）。
     */
    send(panelId, intent) {
      const insp = ctx.api.inspectPanel(panelId);
      if (!insp) {
        throw new Error(`面板不存在或已销毁，无法发送意图：${panelId}`);
      }
      seq.request += 1;
      const payload = intent && intent.kind === 'syncInput' && typeof intent.inputRevision !== 'number'
        ? { ...intent, inputRevision: (seq.input += 1) }
        : intent;
      return ctx.api.injectViewMessage(panelId, {
        type: 'intent',
        protocolVersion: PROTOCOL_VERSION,
        sessionId: insp.sessionId,
        requestId: `acceptance-req-${seq.request}`,
        intent: payload,
      });
    },
    /** 当前 PanelState（面板不存在时为 undefined）。 */
    state(panelId) {
      const insp = ctx.api.inspectPanel(panelId);
      return insp ? insp.state : undefined;
    },
    /** 面板最近投递给视图的瞬时提示（面板内 toast 不进渲染状态；按发生顺序，最多保留末尾 32 条）。 */
    toasts(panelId) {
      const insp = ctx.api.inspectPanel(panelId);
      return insp ? insp.toasts : [];
    },
  };
}

/* ------------------------------ 面板清理 ------------------------------ */

async function closeOurPanels() {
  const targets = [];
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      if (String(tab.input && tab.input.viewType ? tab.input.viewType : '').includes('svn-anywhere-')) {
        targets.push(tab);
      }
    }
  }
  for (const tab of targets) {
    try {
      await vscode.window.tabGroups.close(tab);
    } catch {
      // 标签可能已被关闭；清理失败不影响测试结论。
    }
  }
}

/* ------------------------------ 主流程 ------------------------------ */

exports.run = async function run() {
  const startedAt = Date.now();
  const { ctx, checks, skipped, state } = createContext();
  const result = {
    runId: RUN_ID,
    vscodeVersion: vscode.version,
    checks,
    skipped,
    ok: false,
    // 无错误时显式为 null（undefined 不会出现在 JSON 里，字段必须存在）。
    error: null,
    elapsedMs: undefined,
  };
  let originals;
  try {
    ctx.check(typeof OUT_DIR === 'string' && OUT_DIR.length > 0, '环境变量 M4_EXT_HOST_OUT 未设置');
    // 1. HOME 隔离（先于扩展激活：启动探测的 svn 也继承隔离环境）。
    setupIsolatedHome(ctx);
    ctx.step('HOME 已隔离并预置 .subversion/config', ctx.isolatedHome);

    // 2. 激活扩展并取验收 API。
    const extension = vscode.extensions.getExtension(EXTENSION_ID);
    ctx.check(extension !== undefined, `未找到待验证的扩展 ${EXTENSION_ID}`);
    await extension.activate();
    // 入口从 globalThis 取，不用 require 再读一遍打包产物：那会得到另一个
    // 模块实例（路径经符号链接解析后文件名不同），其面板注册表不是运行中的那份。
    const packed = globalThis.__svnAnywhereAcceptance;
    ctx.api = packed;
    ctx.check(
      ctx.api !== undefined
        && typeof ctx.api.inspectPanel === 'function'
        && typeof ctx.api.panelIds === 'function'
        && typeof ctx.api.injectViewMessage === 'function',
      '扩展没有暴露面板验收入口（globalThis.__svnAnywhereAcceptance）',
    );
    ctx.check(
      packed !== undefined && typeof packed.getOperationRegistry === 'function',
      '扩展没有暴露操作登记表入口（globalThis.__svnAnywhereAcceptance）',
    );
    ctx.registry = packed.getOperationRegistry();
    ctx.extensionWindow = packed.window;
    // 领域模块经 ctx.vscode 访问 API：window 一律是扩展实际使用的对象，
    // 模块内对窗口方法的替换（凭据自动补录等）才作用于扩展。
    ctx.vscode = new Proxy(vscode, {
      get(target, property) {
        return property === 'window' ? ctx.extensionWindow : target[property];
      },
    });
    ctx.panel = makePanelDriver(ctx);
    /** 关闭本扩展当前打开的全部面板标签（领域模块核对「关闭后重开从现状读取」用）。 */
    ctx.closePanels = closeOurPanels;
    /**
     * 清空扩展宿主的会话内存凭据缓存（阶段 1 的 `svnAnywhere.clearSessionCredentials`）。
     * 命令完成后的轻提示由窗口桩取消；再等一小段并清空记录，避免这条与场景无关的
     * 交互进入后续断言。磁盘 `~/.subversion/auth` 不受影响。
     */
    ctx.clearSessionCredentials = async () => {
      ctx.window.enqueue(undefined);
      await ctx.vscode.commands.executeCommand('svnAnywhere.clearSessionCredentials');
      await ctx.delay(50);
      ctx.window.clear();
    };
    ctx.step('扩展在真实宿主激活并暴露验收 API', `vscode ${vscode.version}`);

    // 3. svn 可用性自检 + 夹具 + 配置生效自检。
    buildFixture(ctx);
    verifyIsolatedConfig(ctx);

    // 4. 窗口桩（领域模块运行期间接管全部人机交互）。
    originals = installWindowStub(ctx);

    // 5. 顺序执行领域检查模块；缺文件登记 skipped，单模块失败继续后续模块。
    for (const area of AREAS) {
      const file = path.join(__dirname, 'm6-acceptance', `${area}.cjs`);
      if (!fs.existsSync(file)) {
        result.skipped.push({ area, name: '模块文件不存在', detail: `${area}.cjs` });
        continue;
      }
      state.area = area;
      try {
        const module = require(file);
        await module(ctx);
      } catch (err) {
        checks.push({
          name: `${area} 领域模块执行失败`,
          area,
          ok: false,
          detail: String((err && err.stack) || err),
        });
      }
    }
    state.area = 'setup';
    result.ok = checks.every((item) => item.ok !== false);
  } catch (err) {
    result.error = String((err && err.stack) || err);
    result.ok = false;
  } finally {
    // 6. 收尾：关闭本验收打开的面板标签、恢复窗口桩，然后写结果。
    try {
      await closeOurPanels();
    } catch (err) {
      checks.push({ name: '关闭面板标签', area: 'setup', ok: false, detail: String(err) });
    }
    if (originals) {
      restoreWindowStub(originals, ctx.extensionWindow);
    }
    result.elapsedMs = Date.now() - startedAt;
    if (result.error === null && !checks.every((item) => item.ok !== false)) {
      result.error = checks.filter((item) => item.ok === false)
        .map((item) => `${item.area}/${item.name}${item.detail ? `：${item.detail}` : ''}`)
        .join('\n');
    }
    result.ok = result.error === null && checks.every((item) => item.ok !== false);
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, 'result.json'), JSON.stringify(result, null, 2));
  }
  if (!result.ok) {
    throw new Error(result.error || '验收入口存在失败检查项');
  }
};
