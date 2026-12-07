'use strict';

/**
 * 跨宿主操作锁继承验收（真实 Extension Host，角色化入口）。
 *
 * 两个隔离宿主（owner / observer）共享同一份文件态操作登记表与文件锁：
 * - owner 以真实命令入口发起一次会长时间停留在运行中的写入（仓库键场景 =
 *   浏览面板确认后的远端复制；路径键场景 = 导出目录命令），写入被夹具
 *   挂住后登记自身进程号等待观察方处置；
 * - observer 验证同键拒绝（busy）、异键放行、owner 宿主被终止后在途子进程
 *   仍继承锁、子进程退出后遗留记录折算为结果未知、回读结算后恢复写入。
 *
 * 夹具布局由包装脚本（scripts/m6-ext-host-lock.mjs）搭建：
 * - <夹具>/repo        本地版本库（仓库键场景；pre-commit 钩子挂住 svnmucc）
 * - <夹具>/wc          版本库的工作副本（浏览面板入口；导出场景的导出源在其内）
 * - <夹具>/other-repo  另一个空版本库（验证仓库键互不串扰）
 * - <夹具>/export-parent  导出目的的上级目录
 * - <夹具>/svn-wrapper svn 包装脚本（导出场景：export 子命令先等待释放标志）
 * - <夹具>/svn-config  svn --config-dir 隔离目录
 * 标志文件：hook-reached / release-hook（仓库键场景）与
 * hook-reached-export / release-export（导出场景）、owner-pid /
 * owner-export-pid（owner 宿主进程号登记）。
 */

const vscode = require('vscode');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { setTimeout: delay } = require('node:timers/promises');

const BRANCH_NAME = 'lock-probe';

async function until(predicate, message, attempts = 600) {
  for (let i = 0; i < attempts; i++) {
    if (await predicate()) return;
    await delay(100);
  }
  throw new Error(message);
}

const check = (condition, message) => { if (!condition) throw new Error(message); };

/** 把宿主 HOME 指向产物目录内的隔离 home 并预置关闭凭据存储的 svn 配置：任何子进程都不得读写真实 ~/.subversion。 */
function isolateHome(output) {
  const home = join(output, 'home');
  fs.mkdirSync(join(home, '.subversion'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(join(home, '.subversion', 'config'), [
    '[auth]',
    'store-auth-creds = no',
    'store-passwords = no',
    'password-stores =',
    'store-plaintext-passwords = no',
    '',
  ].join('\n'), { mode: 0o600 });
  process.env.HOME = home;
  return home;
}

function svnFlags(configDir) {
  return ['--non-interactive', '--no-auth-cache', '--config-dir', configDir];
}

function svnOut(configDir, args) {
  return execFileSync('svn', [...svnFlags(configDir), ...args], { encoding: 'utf8' });
}

/** 版本库 UUID（仓库互斥键的第二段）与当前 HEAD revision。 */
function repoUuid(configDir, repoUrl) {
  const xml = svnOut(configDir, ['info', '--xml', '--', repoUrl]);
  return /<uuid>([^<]+)<\/uuid>/.exec(xml)?.[1];
}

function headRevision(configDir, repoUrl) {
  const xml = svnOut(configDir, ['info', '--xml', '--', repoUrl]);
  return Number(/<entry[^>]*revision="(\d+)"/.exec(xml)?.[1]);
}

/* ---------------------------------------------------------------------------------
 * 仓库键场景：远端复制经浏览面板的完整路径派发（表单 → 确认 → svnmucc），提交被
 * 版本库 pre-commit 钩子挂住。
 * --------------------------------------------------------------------------------- */

async function runRepoOwner(push, context) {
  const { fixture, acceptance, backend } = context;
  const wcRoot = join(fixture, 'wc');
  const extension = vscode.extensions.getExtension('yulaiz.svn-anywhere');
  check(extension, '未找到待验证的 SVN Anywhere 扩展');

  check(acceptance && typeof acceptance.inspectPanel === 'function' && typeof acceptance.injectViewMessage === 'function',
    '扩展产物没有导出面板编程接口');
  push('面板编程接口已就绪');

  const commands = await vscode.commands.getCommands();
  check(commands.includes('svnAnywhere.browseRepository'), '浏览仓库命令未注册');

  await vscode.commands.executeCommand('svnAnywhere.browseRepository', vscode.Uri.file(wcRoot));
  push('浏览面板从正式命令入口打开');

  const panelId = 'browse';
  const snapshot = () => acceptance.inspectPanel(panelId);
  await until(() => (snapshot()?.state?.lazyTree?.rows?.length ?? 0) > 0, '浏览面板没有展示根节点');
  const rootRow = snapshot().state.lazyTree.rows.find((row) => row.depth === 0 && row.kind === 'dir');
  check(rootRow, '浏览面板根节点不是目录');

  let requestSeq = 0;
  const send = (intent) => {
    const view = snapshot();
    check(view, '面板已不可用');
    acceptance.injectViewMessage(panelId, {
      type: 'intent',
      protocolVersion: 1,
      sessionId: view.sessionId,
      requestId: `cross-host-${++requestSeq}`,
      intent,
    });
  };

  // 选中根节点让详情区渲染出仓库写入口，再经表单意图进入创建草稿。
  send({ kind: 'selectBrowserNode', nodeId: rootRow.id });
  await until(() => snapshot()?.state?.detail !== undefined, '选中根节点后详情区没有渲染');
  send({ kind: 'openBrowserBranchForm', nodeId: rootRow.id });
  await until(
    () => snapshot()?.state?.detail?.sections?.some((section) => section.kind === 'form' && section.form?.id === 'browse-branch-form'),
    '创建分支表单没有在面板打开',
  );
  push('创建分支表单经面板意图打开');

  const state = snapshot().state;
  const form = state.detail.sections.find((section) => section.kind === 'form');
  const parentField = form.form.fields.find((field) => field.id === 'browse-branch-parent');
  check(parentField && parentField.value === 'branches', '创建表单默认目标父目录不是 branches');

  let inputRevision = Number(state.formRevision) || 0;
  send({ kind: 'syncInput', fieldId: 'browse-branch-name', value: BRANCH_NAME, inputRevision: ++inputRevision });
  send({ kind: 'syncInput', fieldId: 'browse-branch-message', value: 'lock inheritance probe', inputRevision: ++inputRevision });
  send({ kind: 'submitBrowserBranch' });
  await until(
    () => (snapshot()?.state?.confirmDialog?.id ?? '').startsWith('browser-create-confirm-'),
    '提交表单后没有弹出面板内确认框',
  );
  push('创建分支经面板确认框等待确认');

  send({ kind: 'confirmBrowserCreate' });
  await until(() => fs.existsSync(join(fixture, 'hook-reached')), '版本库钩子没有收到提交', 300);
  push('远端复制已派发并被版本库钩子挂住');
  fs.writeFileSync(join(fixture, 'owner-pid'), String(process.pid));

  // 观察方会终止本宿主；写入仍在子进程内运行，宿主不再返回。
  await new Promise(() => { /* 保持存活：锁必须由在途子进程继续持有 */ });
  throw new Error('宿主没有在写入执行期间被终止');
}

/* ---------------------------------------------------------------------------------
 * 路径键（导出）场景：导出目录命令真实入口 + 原生对话框桩；svn 包装脚本把
 * export 子命令停在释放标志上（导出主体文件先写出、进程停留在运行中）。
 * --------------------------------------------------------------------------------- */

async function runExportOwner(push, context) {
  const { fixture } = context;
  const sourcePath = join(fixture, 'wc', 'data');
  const parentDir = join(fixture, 'export-parent');

  // 把扩展配置的 svn 指到夹具内的包装脚本：仅 export 子命令在释放标志上等待，
  // 其余子命令原样透传给真实 svn（激活探测等不受影响）。配置写入本宿主隔离的
  // user-data，不触碰本机设置。
  const wrapper = join(fixture, 'svn-wrapper');
  check(fs.existsSync(wrapper), '夹具缺少 svn 包装脚本');
  await vscode.workspace.getConfiguration().update('svnAnywhere.svnPath', wrapper, vscode.ConfigurationTarget.Global);

  const commands = await vscode.commands.getCommands();
  check(commands.includes('svnAnywhere.exportDirectory'), '导出目录命令未注册');

  const dialogLog = [];
  const record = (kind, detail) => dialogLog.push({ kind, detail });
  // 窗口方法替换在扩展实际使用的对象上（本入口不在被测扩展目录内时，
  // require('vscode') 拿到的是另一份 API）。
  const extensionWindow = context.backend.window;
  check(extensionWindow !== undefined, '扩展没有暴露它使用的 window 对象');
  extensionWindow.showOpenDialog = async (options) => {
    record('showOpenDialog', { canSelectFolders: options?.canSelectFolders });
    return [vscode.Uri.file(parentDir)];
  };
  extensionWindow.showInputBox = async (options) => {
    record('showInputBox', { value: options?.value });
    return 'out';
  };
  extensionWindow.showWarningMessage = async (...items) => { record('showWarningMessage', items); return undefined; };
  extensionWindow.showInformationMessage = async (...items) => { record('showInformationMessage', items); return undefined; };

  // 命令入口在导出完成后才返回；挂住期间保持 promise 在途。
  const running = vscode.commands.executeCommand('svnAnywhere.exportDirectory', vscode.Uri.file(sourcePath));
  running.catch(() => { /* 结算错误由输出频道呈现，宿主将被观察方终止 */ });
  push('导出目录命令从正式入口发起');

  await until(() => fs.existsSync(join(fixture, 'hook-reached-export')), '导出子进程没有进入挂住点', 300);
  push('导出子进程已停留在运行中');
  fs.writeFileSync(join(fixture, 'owner-export-pid'), String(process.pid));
  fs.writeFileSync(join(fixture, 'owner-dialogs.json'), JSON.stringify(dialogLog, null, 2));

  await new Promise(() => { /* 保持存活：锁必须由在途导出子进程继续持有 */ });
  throw new Error('宿主没有在导出执行期间被终止');
}

/* ---------------------------------------------------------------------------------
 * 观察方检查（两个场景共用骨架，键与回读细节按场景分支）。
 * --------------------------------------------------------------------------------- */

async function runRepoObserver(push, context) {
  const { fixture, registry } = context;
  const configDir = join(fixture, 'svn-config');
  const repoUrl = pathToFileURL(join(fixture, 'repo')).href;
  const otherRepoUrl = pathToFileURL(join(fixture, 'other-repo')).href;
  const branchUrl = `${repoUrl}/branches/${BRANCH_NAME}`;

  await until(() => fs.existsSync(join(fixture, 'owner-pid')), '写入方宿主没有登记进程', 300);
  const uuid = repoUuid(configDir, repoUrl);
  const otherUuid = repoUuid(configDir, otherRepoUrl);
  const repoKey = `repo:${uuid}`;
  const otherKey = `repo:${otherUuid}`;
  check(Boolean(uuid), '版本库 UUID 读取失败');

  const beginArgs = {
    wcRoot: repoKey,
    lockKey: repoKey,
    lockKeyKind: 'repo',
    targetRelPath: '.',
    nodeKind: 'dir',
    kind: 'repo-write',
    writeAction: 'cross-host-observer',
    repoWriteIntent: { repositoryRootUrl: repoUrl, action: 'cp', sourceUrl: repoUrl, sourceRevision: 0, targetUrl: branchUrl, baseRevision: 0 },
  };

  await registry.refreshWorkspace(repoKey);
  const denied = await registry.begin(beginArgs);
  check(!denied.ok && denied.reason === 'busy', `同仓库键未在写入在途时拒绝：${JSON.stringify(denied)}`);
  push('同仓库键在写入在途时拒绝（busy）');

  const otherAllowed = await registry.begin({ ...beginArgs, wcRoot: otherKey, lockKey: otherKey, repoWriteIntent: { ...beginArgs.repoWriteIntent, targetUrl: `${otherRepoUrl}/copy` } });
  check(otherAllowed.ok, '另一仓库的键被错误阻断');
  await registry.finish(otherAllowed.operationId);
  push('另一仓库的键可同时取得（互不串扰）');

  const headDuringWrite = headRevision(configDir, repoUrl);

  process.kill(Number(fs.readFileSync(join(fixture, 'owner-pid'), 'utf8')), 'SIGKILL');
  await delay(200);
  const afterKill = await registry.begin(beginArgs);
  check(!afterKill.ok && afterKill.reason === 'busy', '写入方宿主被终止后，在途子进程失去写锁');
  push('宿主终止后在途子进程仍持锁');

  const record = (await registry.loadAllRecords()).find((item) => item.kind === 'repo-write');
  check(record && record.lockKey === repoKey, `登记表缺少仓库键记录：${JSON.stringify((await registry.loadAllRecords()).map((item) => ({ kind: item.kind, lockKey: item.lockKey, phase: item.phase })))}`);
  const earlyRecovery = await registry.withRecoveryLease(record.operationId, async () => true);
  check(earlyRecovery === undefined, '子进程仍在运行时允许了回扫恢复');
  push('子进程在途时回扫恢复不可进入');

  const headAfterKill = headRevision(configDir, repoUrl);
  check(headAfterKill === headDuringWrite, `挂住期间仓库 HEAD 变化：${headDuringWrite} -> ${headAfterKill}`);
  push('挂住期间仓库 HEAD 不变');

  fs.writeFileSync(join(fixture, 'release-hook'), '');
  await until(async () => {
    await registry.refreshWorkspace(repoKey);
    return registry.writeRestriction(repoKey)?.phase === 'unknown';
  }, '子进程退出后遗留记录未被识别为结果未知');
  const unknown = registry.writeRestriction(repoKey);
  check(unknown && !(await registry.begin(beginArgs)).ok, '结果未知期间失去写入限制');
  push('子进程退出后遗留记录折算为结果未知，写入仍受限');

  let finalizeOk = false;
  await registry.withRecoveryLease(unknown.operationId, async (recovered) => {
    const info = svnOut(configDir, ['info', '--xml', '--', branchUrl]);
    check(/<entry[\s\S]*?kind="dir"/.test(info), `回读没有找到新建分支：${info.slice(0, 200)}`);
    await registry.finalizeOperation(recovered.operationId, 'done');
    finalizeOk = true;
  });
  check(finalizeOk, '回扫恢复没能进入或没有完成结算');
  push('回读确认分支已创建并按完成结算');

  const headAfterRelease = headRevision(configDir, repoUrl);
  check(headAfterRelease === headDuringWrite + 1, `释放后 HEAD 应前进一格：${headDuringWrite} -> ${headAfterRelease}`);
  const logXml = svnOut(configDir, ['log', '--xml', '-v', '-r', 'HEAD', '--', repoUrl]);
  check(logXml.includes(`/branches/${BRANCH_NAME}`), 'HEAD 提交日志里没有新建分支路径');
  push('释放后 HEAD 前进一格且日志含新建分支');

  const recovered = await registry.begin(beginArgs);
  check(recovered.ok, '结算后同仓库键仍不可写');
  await registry.finish(recovered.operationId);
  push('结算后同仓库键恢复可写');
}

async function runExportObserver(push, context) {
  const { fixture, registry } = context;
  const configDir = join(fixture, 'svn-config');
  const destination = join(fixture, 'export-parent', 'out');

  await until(() => fs.existsSync(join(fixture, 'owner-export-pid')), '写入方宿主没有登记进程', 300);
  const record = (await registry.loadAllRecords()).find((item) => item.kind === 'export');
  check(record, `登记表缺少导出记录：${JSON.stringify((await registry.loadAllRecords()).map((item) => ({ kind: item.kind, wcRoot: item.wcRoot, phase: item.phase })))}`);
  // 导出入口不传显式锁键：记录按「wcRoot 即锁键」约定落盘，读取时同口径兜底。
  const exportLockKey = record.lockKey ?? record.wcRoot;
  check(exportLockKey === destination, `导出锁键不是目的路径：${exportLockKey}`);
  push('导出操作以目的路径为锁键登记');

  const beginArgs = {
    wcRoot: destination,
    lockKey: destination,
    targetRelPath: '.',
    nodeKind: 'dir',
    kind: 'export',
    writeAction: 'cross-host-observer',
    exportIntent: { sourcePath: record.exportIntent?.sourcePath ?? join(fixture, 'wc', 'data'), destinationPath: destination, overwrite: false },
  };

  await registry.refreshWorkspace(destination);
  const denied = await registry.begin(beginArgs);
  check(!denied.ok && denied.reason === 'busy', '同目的路径未在导出在途时拒绝');
  push('同目的路径在导出在途时拒绝（busy）');

  const sibling = join(fixture, 'export-parent', 'sibling');
  const otherAllowed = await registry.begin({ ...beginArgs, wcRoot: sibling, lockKey: sibling, exportIntent: { ...beginArgs.exportIntent, destinationPath: sibling } });
  check(otherAllowed.ok, '另一目的路径被错误阻断');
  await registry.finish(otherAllowed.operationId);
  push('另一目的路径可同时取得');

  process.kill(Number(fs.readFileSync(join(fixture, 'owner-export-pid'), 'utf8')), 'SIGKILL');
  await delay(200);
  const afterKill = await registry.begin(beginArgs);
  check(!afterKill.ok && afterKill.reason === 'busy', '写入方宿主被终止后，在途导出子进程失去写锁');
  push('宿主终止后在途导出子进程仍持锁');

  const earlyRecovery = await registry.withRecoveryLease(record.operationId, async () => true);
  check(earlyRecovery === undefined, '导出子进程仍在运行时允许了回扫恢复');
  push('导出子进程在途时回扫恢复不可进入');

  fs.writeFileSync(join(fixture, 'release-export'), '');
  await until(async () => {
    await registry.refreshWorkspace(destination);
    return registry.writeRestriction(destination)?.phase === 'unknown';
  }, '导出子进程退出后遗留记录未被识别为结果未知');
  const unknown = registry.writeRestriction(destination);
  check(unknown && !(await registry.begin(beginArgs)).ok, '结果未知期间失去写入限制');
  push('导出退出后遗留记录折算为结果未知，写入仍受限');

  let finalizeOk = false;
  await registry.withRecoveryLease(unknown.operationId, async (recovered) => {
    const entries = fs.readdirSync(destination);
    check(entries.length > 0, `目的目录没有写出内容：${destination}`);
    await registry.finalizeOperation(recovered.operationId, 'done');
    finalizeOk = true;
  });
  check(finalizeOk, '导出回扫恢复没能进入或没有完成结算');
  push('回读确认目的目录已有内容并按完成结算（部分生效现场）');

  const recovered = await registry.begin(beginArgs);
  check(recovered.ok, '结算后同目的路径仍不可写');
  await registry.finish(recovered.operationId);
  push('结算后同目的路径恢复可写');
}

exports.run = async function () {
  const output = process.env.M4_EXT_HOST_OUT;
  const result = { runId: process.env.M4_EXT_HOST_RUN_ID, checks: [], vscodeVersion: vscode.version };
  try {
    isolateHome(output);
    const fixture = process.env.SVN_ANYWHERE_CROSS_HOST_FIXTURE;
    const role = process.env.SVN_ANYWHERE_CROSS_HOST_ROLE;
    const scenario = process.env.SVN_ANYWHERE_CROSS_HOST_SCENARIO;
    check(fixture && (role === 'owner' || role === 'observer') && (scenario === 'repo' || scenario === 'export'),
      `验收环境变量不完整：fixture=${fixture ?? '(缺失)'} role=${role ?? '(缺失)'} scenario=${scenario ?? '(缺失)'}`);
    // 写入方宿主最终会被观察方终止（挂住路径不写出 result.json）：检查项
    // 逐条落盘到夹具，供包装脚本与人工回读写入侧证据。
    const evidenceFile = role === 'owner' ? join(fixture, 'owner-checks.json') : undefined;
    const flushEvidence = () => {
      if (!evidenceFile) return;
      try {
        fs.writeFileSync(evidenceFile, JSON.stringify({ role, scenario, checks: result.checks, error: result.error }, null, 2));
      } catch { /* 证据落盘失败不影响检查本身 */ }
    };
    const push = (name) => { result.checks.push({ name, ok: true }); flushEvidence(); };

    const extension = vscode.extensions.getExtension('yulaiz.svn-anywhere');
    check(extension, '未找到待验证的 SVN Anywhere 扩展');
    await extension.activate();
    push('扩展在真实宿主激活');

    // 从 globalThis 取运行中实例的入口（require 打包产物可能得到另一个模块实例）。
    const backend = globalThis.__svnAnywhereAcceptance;
    const context = {
      fixture,
      backend,
      acceptance: backend,
      registry: backend?.getOperationRegistry?.(),
    };
    check(context.registry, '扩展没有暴露操作登记表入口');

    if (role === 'owner') {
      if (scenario === 'repo') await runRepoOwner(push, context);
      else await runExportOwner(push, context);
    } else {
      if (scenario === 'repo') await runRepoObserver(push, context);
      else await runExportObserver(push, context);
    }
    result.ok = true;
  } catch (error) {
    result.ok = false;
    result.error = String(error?.stack ?? error);
  } finally {
    fs.writeFileSync(join(output, 'result.json'), JSON.stringify(result, null, 2));
  }
  if (!result.ok) throw new Error(result.error);
};
