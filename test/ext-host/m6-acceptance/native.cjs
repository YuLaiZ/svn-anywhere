'use strict';
/**
 * 领域检查：切换工作副本与导出目录两个原生命令在真实宿主中的完整交互。
 *
 * 命令经 vscode.commands.executeCommand 触发，原生对话框与提示由入口安装的
 * 窗口桩按队列应答（应答与实际交互序列不符时桩会抛错）；结论以 svn 回读
 * 的副本 URL、revision、冲突状态与磁盘上的导出内容为准。文案写死自
 * src/host/i18n.ts 的 switchCommand / exportDirCommand。
 *
 * 附加夹具（本模块自建，目录在产物目录的 fixture/native 下）：
 * - 一条新分支（含改同一行的修订与外部定义）与另一个仓库；
 * - 切换用的三份 trunk 副本（目录名含 @ 的一份）与一份会冲突的副本；
 * - 导出用的目的上级目录、各种已存在的目的现场，以及源副本里两个未纳管的
 *   目录（普通的一个、被 svn:ignore 忽略的一个）；
 * - 测试凭据的手写明文缓存（写在隔离 HOME 下，按认证域字符串命名）、
 *   模块自带的自签证书回环 HTTPS 服务，以及探活前后的缓存指纹；
 *   「工作副本当前 URL」的探活借用受限仓库 trunk 的一份临时副本；
 * - 无凭据缓存场景借用 HTTPv2 受限仓库：测试侧以可写账号从其 trunk 复制出
 *   临时分支（收尾删除），受限仓库的 trunk 副本切换到该分支。
 * HTTP/SVN 夹具地址与账号经环境变量传入，未提供时该部分登记为跳过。
 */
module.exports = async function (ctx) {
  const fs = require('node:fs');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const { pathToFileURL } = require('node:url');
  const { vscode, fixture, window } = ctx;
  const CONFIRM_SWITCH = '切换';
  const RESOLVE_CONFLICTS = '处理冲突';
  const CONFIRM_OVERWRITE = '覆盖导出';
  const trunk = fixture.trunkA;
  const trunkB = fixture.trunkB;
  const trunkUrl = `${fixture.repoUrl}/trunk`;
  const branchUrl = `${fixture.repoUrl}/branches/native-dev`;

  const methods = () => window.calls.map((call) => call.method);
  const messages = (method) => window.calls.filter((call) => call.method === method).map((call) => String(call.args[0]));
  const assertNoRecords = async (where) => {
    const records = await ctx.registry.loadAllRecords();
    ctx.check(
      Array.isArray(records) && records.length === 0,
      `${where}操作记录有残留：${JSON.stringify((records || []).map((record) => ({ kind: record.kind, phase: record.phase, wcRoot: record.wcRoot })))}`,
    );
  };

  /* ------------------------------ svn 回读封装 ------------------------------ */

  const head = () => Number(ctx.svn(['info', '--show-item', 'revision', '--', fixture.repoUrl]).stdout.trim());
  /**
   * 提交并返回新修订。默认先更新副本（混合修订的工作副本再次提交会被
   * 服务器以目录过期拒绝）；副本带着尚未提交的外部定义时不能更新——svn
   * 在更新时会按工作副本里的外部定义去取外部目录并失败。
   */
  const commit = (wc, targets, message, { update = true } = {}) => {
    if (update) {
      const refreshed = ctx.svn(['update', '--quiet', '--accept', 'postpone', '--', '.'], { cwd: wc });
      ctx.check(refreshed.rc === 0, `${wc} 提交前更新失败：${refreshed.stderr.trim()}`);
    }
    const out = ctx.svn(['commit', '--quiet', '-m', message, '--', ...targets], { cwd: wc });
    ctx.check(out.rc === 0, `提交「${message}」失败：rc=${out.rc} stderr=${out.stderr.trim()}`);
    return head();
  };
  const checkout = (url, dir) => {
    const out = ctx.svn(['checkout', '--quiet', '--', url, dir]);
    ctx.check(out.rc === 0, `检出 ${dir} 失败：rc=${out.rc} stderr=${out.stderr.trim()}`);
  };
  const localInfo = (wc) => {
    const out = ctx.svn(['info', '--xml', '--', '.'], { cwd: wc });
    return {
      url: (/\<url\>([^<]*)\<\/url\>/.exec(out.stdout) || [])[1],
      revision: Number((/\<entry\s+[^>]*revision="(\d+)"/.exec(out.stdout) || [])[1]),
    };
  };
  /** 副本根下各节点的 revision 集合（整棵子树应统一为固定值）。 */
  const nodeRevisions = (wc) => {
    const xml = ctx.svn(['info', '--xml', '-R', '--', '.'], { cwd: wc }).stdout;
    return [...new Set([...xml.matchAll(/\<entry\s+[^>]*revision="(\d+)"/g)].map((match) => Number(match[1])))].sort((left, right) => left - right);
  };
  const conflictedPaths = (wc) => {
    const xml = ctx.svn(['status', '--xml', '--', '.'], { cwd: wc }).stdout;
    return [...xml.matchAll(/<entry\s+path="([^"]*)">\s*<wc-status[^>]*item="conflicted"/g)].map((match) => match[1]);
  };
  const listFiles = (dir) => {
    const out = [];
    const walk = (current, rel) => {
      for (const name of fs.readdirSync(current).sort()) {
        if (name === '.svn') {
          continue;
        }
        const full = path.join(current, name);
        const childRel = rel === '' ? name : `${rel}/${name}`;
        if (fs.statSync(full).isDirectory()) {
          out.push(`${childRel}/`);
          walk(full, childRel);
        } else {
          out.push(childRel);
        }
      }
    };
    if (fs.existsSync(dir)) {
      walk(dir, '');
    }
    return out;
  };

  /* ------------------------------ 附加夹具 ------------------------------ */

  const root = path.join(ctx.scratch, 'native');
  fs.mkdirSync(root, { recursive: true });

  // 新分支：从 trunk 当前修订复制，分支上改 keep.txt 的第一行并设外部定义。
  const headBefore = head();
  const copied = ctx.svn([
    'cp', '-m', 'create native-dev branch', '--', `${trunkUrl}@${headBefore}`, branchUrl,
  ]);
  ctx.check(copied.rc === 0, `创建 native-dev 分支失败：${copied.stderr}`);
  const branchWc = path.join(root, 'wc-native-dev');
  checkout(branchUrl, branchWc);
  const baseKeep = fs.readFileSync(path.join(branchWc, 'keep.txt'), 'utf8');
  fs.writeFileSync(path.join(branchWc, 'keep.txt'), 'branch line\n');
  // 外部定义指向同仓库的 trunk。以 ^/ 开头的 URL 必须写成「URL 空格 目录名」
  // （写成「目录名 空格 ^/…」会被 svn 当成 URL 在前，目录名被当作相对 URL）。
  const externalsSet = ctx.svn(['propset', 'svn:externals', '^/trunk ext', '--', '.'], { cwd: branchWc });
  ctx.check(externalsSet.rc === 0, `分支上设置外部定义失败：${externalsSet.stderr.trim()}`);
  const branchEditRevision = commit(branchWc, ['.'], 'native-dev: edit keep.txt and declare externals', { update: false });
  ctx.step('切换夹具就绪（新分支改同一行并声明外部定义）', `r${branchEditRevision}`);

  // 另一个仓库：UUID 与主仓库不同。
  const otherRepo = path.join(root, 'other-repo');
  execFileSync('svnadmin', ['create', otherRepo]);
  const otherUrl = pathToFileURL(otherRepo).href;
  const otherImport = path.join(root, 'other-import');
  fs.mkdirSync(path.join(otherImport, 'trunk'), { recursive: true });
  fs.writeFileSync(path.join(otherImport, 'trunk', 'o.txt'), 'other\n');
  const imported = ctx.svn(['import', '--quiet', '-m', 'other repository', '--', otherImport, otherUrl]);
  ctx.check(imported.rc === 0, `导入另一个仓库失败：${imported.stderr}`);

  /* ================================ A5 切换 ================================ */

  const runSwitch = (target) => vscode.commands.executeCommand('svnAnywhere.switchWorkingCopy', vscode.Uri.file(target));

  /* ---- 仓库相对路径：副本路径不变，URL 与 revision 对应选定分支 ---- */
  const switchWc = path.join(root, 'wc-switch');
  checkout(trunkUrl, switchWc);
  ctx.check(localInfo(switchWc).url === trunkUrl, `切换前副本 URL 不是 trunk：${JSON.stringify(localInfo(switchWc))}`);
  window.clear();
  window.enqueue('^/branches/native-dev');
  window.enqueue({ item: CONFIRM_SWITCH });
  window.enqueue(undefined);
  await runSwitch(switchWc);
  ctx.check(
    JSON.stringify(methods()) === JSON.stringify(['showInputBox', 'showWarningMessage', 'showInformationMessage']),
    `切换（相对路径）的交互序列不符：${window.describe().join('；')}`,
  );
  const switchPrompt = window.calls[0].args[0];
  ctx.check(String(switchPrompt.prompt).includes(trunkUrl) && switchPrompt.ignoreFocusOut === true, `切换输入框的说明没有带出当前 URL：${JSON.stringify(switchPrompt.prompt)}`);
  const switchConfirm = messages('showWarningMessage')[0];
  ctx.check(switchConfirm.includes(`目标 URL：${branchUrl}`) && switchConfirm.includes(`将以固定 r${branchEditRevision} 执行切换`), `切换确认框的正文不符：${JSON.stringify(switchConfirm)}`);
  ctx.check(window.calls[1].args[1] && window.calls[1].args[1].modal === true, '切换确认不是模态框');
  const afterRelative = localInfo(switchWc);
  ctx.check(fs.existsSync(path.join(switchWc, '.svn')), '切换后副本路径变了（找不到管理目录）');
  ctx.check(afterRelative.url === branchUrl, `切换后副本 URL 不是选定分支：${JSON.stringify(afterRelative)}`);
  ctx.check(afterRelative.revision === branchEditRevision, `切换后 revision 不是确认时显示的数字：${JSON.stringify(afterRelative)}`);
  ctx.check(JSON.stringify(nodeRevisions(switchWc)) === JSON.stringify([branchEditRevision]), `切换后整棵子树的 revision 没有统一为固定值：${JSON.stringify(nodeRevisions(switchWc))}`);
  ctx.check(!fs.existsSync(path.join(switchWc, 'ext')), '外部定义随切换被更新了（声明了不更新外部定义）');
  ctx.check(messages('showInformationMessage')[0].includes('外部定义未随切换更新'), `切换完成的提示没有说明外部定义未更新：${messages('showInformationMessage')[0]}`);
  await assertNoRecords('切换（相对路径）后');
  ctx.step('以仓库相对路径切换：副本路径不变，URL 与 revision 对应选定分支，外部定义未更新', `${afterRelative.url} r${afterRelative.revision}`);

  /* ---- 完整 URL ---- */
  window.clear();
  window.enqueue(trunkUrl);
  window.enqueue({ item: CONFIRM_SWITCH });
  window.enqueue(undefined);
  await runSwitch(switchWc);
  const afterFull = localInfo(switchWc);
  ctx.check(afterFull.url === trunkUrl && afterFull.revision === branchEditRevision, `以完整 URL 切回 trunk 的结果不符：${JSON.stringify(afterFull)}`);
  await assertNoRecords('切换（完整 URL）后');
  ctx.step('以同仓库完整 URL 切换：URL 与 revision 对应目标', `${afterFull.url} r${afterFull.revision}`);

  /* ---- 确认对话框停留期间仓库出现新修订：结果仍是确认时显示的数字 ---- */
  const bumpWc = path.join(root, 'wc-bump');
  checkout(branchUrl, bumpWc);
  window.clear();
  window.enqueue(branchUrl);
  window.enqueue((call) => {
    ctx.check(String(call.args[0]).includes(`将以固定 r${branchEditRevision} 执行切换`), `确认框显示的 revision 不是确认时的数字：${String(call.args[0])}`);
    fs.appendFileSync(path.join(bumpWc, 'keep.txt'), 'committed while confirming\n');
    commit(bumpWc, ['.'], 'native-dev: new revision while the switch confirm is open');
    return { item: CONFIRM_SWITCH };
  });
  window.enqueue(undefined);
  await runSwitch(switchWc);
  const afterBump = localInfo(switchWc);
  const branchHead = Number(ctx.svn(['info', '--show-item', 'last-changed-revision', '--', branchUrl]).stdout.trim());
  ctx.check(branchHead > branchEditRevision, `夹具没有在分支上产生新修订：r${branchHead}`);
  ctx.check(afterBump.url === branchUrl && afterBump.revision === branchEditRevision, `确认期间出现新修订后切换结果不是确认时的数字：${JSON.stringify(afterBump)}（分支已到 r${branchHead}）`);
  ctx.check(nodeRevisions(switchWc).every((revision) => revision === branchEditRevision), `切换后子树 revision 不统一：${JSON.stringify(nodeRevisions(switchWc))}`);
  await assertNoRecords('确认期间出现新修订的切换后');
  ctx.step('确认对话框停留期间仓库出现新修订，切换结果仍是确认时显示的数字', `确认 r${branchEditRevision}，分支已到 r${branchHead}，副本 r${afterBump.revision}`);

  /* ---- 不同 UUID 的目标在切换前被拒绝 ---- */
  window.clear();
  window.enqueue(`${otherUrl}/trunk`);
  window.enqueue(undefined);
  await runSwitch(switchWc);
  ctx.check(
    JSON.stringify(methods()) === JSON.stringify(['showInputBox', 'showWarningMessage']),
    `UUID 不同的切换不应进入确认：${window.describe().join('；')}`,
  );
  ctx.check(messages('showWarningMessage')[0].includes('不是同一仓库（UUID 不同）'), `UUID 不同的拒绝提示不符：${messages('showWarningMessage')[0]}`);
  ctx.check(localInfo(switchWc).url === branchUrl, 'UUID 不同时副本仍被切换了');
  await assertNoRecords('UUID 不同的切换后');
  ctx.step('不同 UUID 的目标在确认前被拒绝，副本不变', messages('showWarningMessage')[0]);

  /* ---- 文件目标：提示仅支持目录 ---- */
  window.clear();
  window.enqueue(undefined);
  await runSwitch(path.join(switchWc, 'keep.txt'));
  ctx.check(
    methods().length === 1 && methods()[0] === 'showInformationMessage' && messages('showInformationMessage')[0] === '切换仅支持目录。',
    `文件目标的切换提示不符：${window.describe().join('；')} ${JSON.stringify(messages('showInformationMessage'))}`,
  );
  ctx.check(localInfo(switchWc).url === branchUrl, '文件目标的切换改变了副本');
  ctx.step('目标是文件时提示仅支持目录，不发生切换');

  /* ---- 目录名含 @ ---- */
  const atWc = path.join(root, 'sw@1');
  checkout(trunkUrl, atWc);
  window.clear();
  window.enqueue('^/branches/native-dev');
  window.enqueue({ item: CONFIRM_SWITCH });
  window.enqueue(undefined);
  await runSwitch(atWc);
  const afterAt = localInfo(atWc);
  ctx.check(fs.existsSync(atWc) && !fs.existsSync(path.join(root, 'sw')), `目录名含 @ 的副本在切换后路径变了`);
  ctx.check(afterAt.url === branchUrl && afterAt.revision === branchHead, `目录名含 @ 的副本切换结果不符：${JSON.stringify(afterAt)}`);
  await assertNoRecords('目录名含 @ 的切换后');
  ctx.step('目标目录名含 @ 时切换成功，副本路径与 URL 与输入一致', `${atWc} → ${afterAt.url}`);

  /* ---- 本地与目标修改同一行：实际冲突并交给冲突面板 ---- */
  const conflictWc = path.join(root, 'wc-switch-conflict');
  checkout(trunkUrl, conflictWc);
  fs.writeFileSync(path.join(conflictWc, 'keep.txt'), 'local line\n');
  const beforeConflictUrl = localInfo(conflictWc).url;
  window.clear();
  window.enqueue('^/branches/native-dev');
  window.enqueue({ item: CONFIRM_SWITCH });
  window.enqueue({ item: RESOLVE_CONFLICTS });
  await runSwitch(conflictWc);
  ctx.check(
    JSON.stringify(methods()) === JSON.stringify(['showInputBox', 'showWarningMessage', 'showWarningMessage']),
    `冲突切换的交互序列不符：${window.describe().join('；')}`,
  );
  const conflictHint = messages('showWarningMessage')[1];
  ctx.check(conflictHint.includes('切换产生 1 个冲突') && conflictHint.includes('外部定义未随切换更新'), `冲突提示不符：${JSON.stringify(conflictHint)}`);
  const conflictState = localInfo(conflictWc);
  ctx.check(conflictState.url === branchUrl, `冲突切换后副本 URL 不符：${JSON.stringify(conflictState)}`);
  ctx.check(JSON.stringify(conflictedPaths(conflictWc)) === JSON.stringify(['keep.txt']), `回读的冲突集合不符：${JSON.stringify(conflictedPaths(conflictWc))}`);
  const conflictArtifacts = fs.readdirSync(conflictWc).filter((name) => name.startsWith('keep.txt.') && name !== 'keep.txt');
  ctx.check(conflictArtifacts.length >= 3, `冲突辅助文件不足（实际：${conflictArtifacts.join('、')}）`);
  ctx.check(fs.readFileSync(path.join(conflictWc, 'keep.txt'), 'utf8').includes('local line'), '切换冲突没有保留本地修改');
  await ctx.panel.wait('conflicts', (state) => !!state && state.busy === false && state.conflictList && state.conflictList.rows.length > 0, '冲突切换后冲突面板没有列出冲突');
  const conflictPanel = ctx.panel.state('conflicts');
  const badges = (conflictPanel.headerBadges || []).map((badge) => badge.text);
  for (const expected of [`切换固定 r${branchHead}`, `切换原地址 ${beforeConflictUrl}`, `切换目标 ${branchUrl}`]) {
    ctx.check(badges.includes(expected), `冲突面板顶部缺少「${expected}」（实际：${badges.join('、')}）`);
  }
  ctx.check(
    conflictPanel.conflictList.rows.length === 1 && conflictPanel.conflictList.rows[0].path.endsWith('keep.txt') && conflictPanel.conflictList.rows[0].kinds.includes('text'),
    `冲突面板的冲突集合不符：${JSON.stringify(conflictPanel.conflictList.rows.map((row) => ({ path: row.path, kinds: row.kinds })))}`,
  );
  await assertNoRecords('冲突切换后');
  ctx.step('本地与目标修改同一行时切换产生文本冲突，冲突面板顶部显示原地址、目标地址与 revision', badges.join(' / '));
  ctx.check(
    (await vscode.commands.getCommands()).includes('svnAnywhere.switchWorkingCopy'),
    '切换命令未注册',
  );

  /* ================================ A6 导出 ================================ */

  const runExport = (source) => vscode.commands.executeCommand('svnAnywhere.exportDirectory', vscode.Uri.file(source));
  const exportParent = path.join(root, 'export-parent');
  fs.mkdirSync(exportParent, { recursive: true });
  // 导出源：trunk 副本带本地修改与未纳管文件（入口夹具已备）；保证本地修改存在。
  if (!fs.readFileSync(path.join(trunk, 'a.txt'), 'utf8').includes('local edit')) {
    fs.appendFileSync(path.join(trunk, 'a.txt'), 'local edit\n');
  }
  const versionedContent = (name) => fs.readFileSync(path.join(trunk, name), 'utf8');

  /* ---- 导出到新路径：含本地修改，跳过未纳管文件与管理目录 ---- */
  window.clear();
  window.enqueue({ uris: [vscode.Uri.file(exportParent)] });
  window.enqueue('out-new');
  window.enqueue(undefined);
  await runExport(trunk);
  ctx.check(
    JSON.stringify(methods()) === JSON.stringify(['showOpenDialog', 'showInputBox', 'showInformationMessage']),
    `导出到新路径的交互序列不符（新目的不应出现覆盖确认）：${window.describe().join('；')}`,
  );
  ctx.check(window.calls[0].args[0].canSelectFolders === true && window.calls[0].args[0].canSelectFiles === false, '目的上级的选择框没有限定只能选目录');
  ctx.check(window.calls[1].args[0].value === 'wc-trunk', `目录名的默认值不是源目录名：${JSON.stringify(window.calls[1].args[0])}`);
  const outNew = path.join(exportParent, 'out-new');
  const newFiles = listFiles(outNew);
  ctx.check(fs.readFileSync(path.join(outNew, 'a.txt'), 'utf8') === versionedContent('a.txt'), '导出的 a.txt 不是工作内容');
  ctx.check(!newFiles.includes('untracked.txt'), '导出包含了未纳管文件');
  ctx.check(!newFiles.includes('.svn/') && !fs.existsSync(path.join(outNew, '.svn')), '导出包含了管理目录');
  ctx.check(newFiles.includes('中文 目录/') && newFiles.includes('中文 目录/n.txt'), `导出缺少子目录内容：${newFiles.join('、')}`);
  ctx.check(messages('showInformationMessage')[0] === `导出完成：${outNew}`, `导出完成的提示不符：${messages('showInformationMessage')[0]}`);
  await assertNoRecords('导出到新路径后');
  ctx.step('导出包含已纳管文件的工作内容，跳过未纳管文件与管理目录', `${newFiles.length} 项：${newFiles.join('、')}`);

  /* ---- 目的已存在且含同名文件：先出现覆盖确认；取消保持原值，确认后覆盖 ---- */
  const outExisting = path.join(exportParent, 'out-existing');
  fs.mkdirSync(path.join(outExisting, 'keep.txt'), { recursive: true });
  fs.writeFileSync(path.join(outExisting, 'a.txt'), 'old content\n');
  fs.writeFileSync(path.join(outExisting, 'other.txt'), 'untouched\n');
  window.clear();
  window.enqueue({ uris: [vscode.Uri.file(exportParent)] });
  window.enqueue('out-existing');
  window.enqueue(undefined);
  await runExport(trunk);
  ctx.check(
    JSON.stringify(methods()) === JSON.stringify(['showOpenDialog', 'showInputBox', 'showWarningMessage']),
    `目的已存在时的交互序列不符（应先出现覆盖确认）：${window.describe().join('；')}`,
  );
  const overwriteConfirm = messages('showWarningMessage')[0];
  ctx.check(overwriteConfirm.includes(`目的目录已存在：${outExisting}`) && overwriteConfirm.includes('同名文件会被覆盖，其余文件保留'), `覆盖确认的正文不符：${JSON.stringify(overwriteConfirm)}`);
  ctx.check(window.calls[2].args[1] && window.calls[2].args[1].modal === true, '覆盖确认不是模态框');
  ctx.check(fs.readFileSync(path.join(outExisting, 'a.txt'), 'utf8') === 'old content\n', '取消覆盖后同名文件被改写');
  ctx.check(!fs.existsSync(path.join(outExisting, 'b@3.txt')), '取消覆盖后仍然导出了其他文件');
  await assertNoRecords('取消覆盖后');
  ctx.step('目的含同名文件时先出现覆盖确认，取消后同名文件保持原值', `取消；${overwriteConfirm.split('\n')[0]}`);

  // keep.txt 在目的里是目录而源里是文件：为「中途失败」现场准备，先换成普通文件再做覆盖确认通过的场景。
  fs.rmSync(path.join(outExisting, 'keep.txt'), { recursive: true, force: true });
  fs.writeFileSync(path.join(outExisting, 'keep.txt'), 'old keep\n');
  window.clear();
  window.enqueue({ uris: [vscode.Uri.file(exportParent)] });
  window.enqueue('out-existing');
  window.enqueue({ item: CONFIRM_OVERWRITE });
  window.enqueue(undefined);
  await runExport(trunk);
  ctx.check(
    JSON.stringify(methods()) === JSON.stringify(['showOpenDialog', 'showInputBox', 'showWarningMessage', 'showInformationMessage']),
    `确认覆盖的交互序列不符：${window.describe().join('；')}`,
  );
  ctx.check(fs.readFileSync(path.join(outExisting, 'a.txt'), 'utf8') === versionedContent('a.txt'), '确认覆盖后同名文件没有被工作内容替换');
  ctx.check(fs.readFileSync(path.join(outExisting, 'other.txt'), 'utf8') === 'untouched\n', '覆盖导出改动了目的里的其他文件');
  ctx.check(fs.readFileSync(path.join(outExisting, 'keep.txt'), 'utf8') === versionedContent('keep.txt'), '覆盖导出没有覆盖同名文件');
  await assertNoRecords('确认覆盖后');
  ctx.step('确认覆盖后同名文件被工作内容替换，目的里的其他文件保留');

  /* ---- 目的已存在但为空：同样先出现覆盖确认 ---- */
  const outEmpty = path.join(exportParent, 'out-empty');
  fs.mkdirSync(outEmpty, { recursive: true });
  window.clear();
  window.enqueue({ uris: [vscode.Uri.file(exportParent)] });
  window.enqueue('out-empty');
  window.enqueue(undefined);
  await runExport(trunk);
  ctx.check(
    JSON.stringify(methods()) === JSON.stringify(['showOpenDialog', 'showInputBox', 'showWarningMessage']),
    `空目的目录也应先出现覆盖确认，取消后不再有其他交互：${window.describe().join('；')}`,
  );
  ctx.check(messages('showWarningMessage')[0].includes(`目的目录已存在：${outEmpty}`), `空目的目录的覆盖确认正文不符：${JSON.stringify(messages('showWarningMessage')[0])}`);
  ctx.check(listFiles(outEmpty).length === 0, '取消后空目的目录被写入了内容');
  await assertNoRecords('空目的取消覆盖后');
  ctx.step('目的已存在但为空时同样先出现覆盖确认，取消后仍为空');

  /* ---- 路径拦截：源副本内部、源的上级、另一份工作副本内 ---- */
  const nestedSource = path.join(trunk, '中文 目录');
  // 三种目的都由「选上级目录 + 输入目录名」拼出，路径键的规则下必然命中拦截。
  const blocked = [
    { name: '源副本内部', parent: path.join(trunk, '中文 目录'), dir: 'blocked-inside', source: trunk },
    { name: '源的上级', parent: ctx.scratch, dir: path.basename(trunk), source: nestedSource },
    { name: '另一份工作副本内', parent: trunkB, dir: 'blocked-other-wc', source: trunk },
  ];
  const blockedReasons = ['目的路径与源目录重叠', '目的路径落在工作副本内'];
  for (const item of blocked) {
    item.destination = path.join(item.parent, item.dir);
    ctx.check(fs.existsSync(item.parent), `${item.name}：夹具的上级目录不存在 ${item.parent}`);
    const existedBefore = fs.existsSync(item.destination);
    window.clear();
    window.enqueue({ uris: [vscode.Uri.file(item.parent)] });
    window.enqueue(item.dir);
    await runExport(item.source);
    ctx.check(
      JSON.stringify(methods()) === JSON.stringify(['showOpenDialog', 'showInputBox', 'showInformationMessage']),
      `${item.name}：拦截应停在信息提示、不进入覆盖确认（交互：${window.describe().join('；')}）`,
    );
    ctx.check(
      blockedReasons.some((reason) => messages('showInformationMessage')[0].includes(reason)),
      `${item.name}：拦截原因不符：${messages('showInformationMessage')[0]}`,
    );
    ctx.check(fs.existsSync(item.destination) === existedBefore, `${item.name}：被拦截仍然改变了目的路径`);
    await assertNoRecords(`${item.name}的拦截后`);
  }
  ctx.check(!fs.existsSync(path.join(trunk, '中文 目录', 'blocked-inside')) && !fs.existsSync(path.join(trunkB, 'blocked-other-wc')), '被拦截的目的路径产生了目录');
  ctx.step('目的在源副本内部、源的上级或另一份工作副本内时被拦截并说明原因', blocked.map((item) => `${item.name}→「${item.reason}…」`).join('；'));

  /* ---- 源子树有本地缺失的版本化文件：开始前拦截 ---- */
  const missingSource = path.join(root, 'wc-missing');
  checkout(trunkUrl, missingSource);
  fs.rmSync(path.join(missingSource, 'del.txt'));
  window.clear();
  window.enqueue({ uris: [vscode.Uri.file(exportParent)] });
  window.enqueue('out-missing');
  window.enqueue(undefined);
  await runExport(missingSource);
  ctx.check(
    JSON.stringify(methods()) === JSON.stringify(['showOpenDialog', 'showInputBox', 'showWarningMessage']),
    `源有缺失文件时的交互序列不符（应在开始前拦截）：${window.describe().join('；')}`,
  );
  const missingMessage = messages('showWarningMessage')[0];
  ctx.check(missingMessage.includes('1 个本地缺失的版本化文件') && missingMessage.includes('del.txt'), `缺失文件的拦截提示不符：${JSON.stringify(missingMessage)}`);
  ctx.check(!fs.existsSync(path.join(exportParent, 'out-missing')), '源有缺失文件时仍然创建了目的目录');
  await assertNoRecords('源有缺失文件的拦截后');
  ctx.step('源目录子树里有本地缺失的版本化文件时在开始前拦截并说明原因', missingMessage);

  /* ---- 同名类型冲突：目的中是目录而源中是文件 → 中途失败，给出已创建内容的位置 ---- */
  const outClashDir = path.join(exportParent, 'out-clash-dir');
  fs.mkdirSync(path.join(outClashDir, 'a.txt'), { recursive: true });
  window.clear();
  window.enqueue({ uris: [vscode.Uri.file(exportParent)] });
  window.enqueue('out-clash-dir');
  window.enqueue({ item: CONFIRM_OVERWRITE });
  window.enqueue(undefined);
  await runExport(trunk);
  ctx.check(
    JSON.stringify(methods()) === JSON.stringify(['showOpenDialog', 'showInputBox', 'showWarningMessage', 'showErrorMessage']),
    `类型冲突（目的中是目录）的交互序列不符：${window.describe().join('；')}`,
  );
  const clashDirError = messages('showErrorMessage')[0];
  ctx.check(clashDirError.includes('导出中途失败') && clashDirError.includes('已写出的内容保留在目的位置') && clashDirError.includes(outClashDir), `中途失败的提示没有给出已创建内容的位置：${JSON.stringify(clashDirError)}`);
  ctx.check(fs.existsSync(path.join(outClashDir, 'a.txt')) && fs.statSync(path.join(outClashDir, 'a.txt')).isDirectory(), '中途失败后目的里原有的同名目录被动了');
  // 失败现场：除原有目录外，凡已写出的文件都是源的工作内容（不出现残缺文件）。
  const partialFiles = listFiles(outClashDir).filter((name) => name !== 'a.txt/' && !name.endsWith('/'));
  for (const name of partialFiles) {
    ctx.check(fs.existsSync(path.join(trunk, name)) && fs.readFileSync(path.join(outClashDir, name), 'utf8') === versionedContent(name), `失败现场出现了不是源工作内容的文件：${name}`);
  }
  let partialRecords = (await ctx.registry.loadAllRecords()).filter((record) => record.kind === 'export');
  ctx.check(partialRecords.length === 1 && partialRecords[0].phase === 'unknown', `中途失败且目的已有内容时记录应转入待核对：${JSON.stringify(partialRecords.map((record) => ({ kind: record.kind, phase: record.phase })))}`);
  ctx.step('目的中是目录而源中是同名文件时导出中途失败，界面给出已创建内容的位置，记录转入待核对', `${JSON.stringify(clashDirError)}；现场=${listFiles(outClashDir).join('、') || '（仅原有目录）'}`);

  /* ---- 同名类型冲突：目的中是文件而源中是同名目录 ---- */
  const outClashFile = path.join(exportParent, 'out-clash-file');
  fs.mkdirSync(outClashFile, { recursive: true });
  fs.writeFileSync(path.join(outClashFile, '中文 目录'), 'a file named like a directory\n');
  window.clear();
  window.enqueue({ uris: [vscode.Uri.file(exportParent)] });
  window.enqueue('out-clash-file');
  window.enqueue({ item: CONFIRM_OVERWRITE });
  window.enqueue(undefined);
  await runExport(trunk);
  const clashFileError = messages('showErrorMessage')[0];
  ctx.check(
    JSON.stringify(methods()) === JSON.stringify(['showOpenDialog', 'showInputBox', 'showWarningMessage', 'showErrorMessage'])
      && clashFileError.includes('导出中途失败') && clashFileError.includes(outClashFile),
    `类型冲突（目的中是文件）的交互序列或提示不符：${window.describe().join('；')}`,
  );
  ctx.check(fs.statSync(path.join(outClashFile, '中文 目录')).isFile(), '中途失败后目的里原有的同名文件被动了');
  partialRecords = (await ctx.registry.loadAllRecords()).filter((record) => record.kind === 'export');
  ctx.check(partialRecords.length === 2, `两次中途失败应各留下一条待核对记录：${JSON.stringify(partialRecords.map((record) => ({ phase: record.phase })))}`);
  ctx.step('目的中是文件而源中是同名目录时同样中途失败并保留现场', `${JSON.stringify(clashFileError)}；现场=${listFiles(outClashFile).join('、')}`);

  /* ---- 恢复入口能列出导出记录并按「保留现状」结束恢复 ---- */
  const settled = [];
  for (const record of partialRecords) {
    let done = false;
    await ctx.registry.withRecoveryLease(record.operationId, async (recovered) => {
      await ctx.registry.finalizeOperation(recovered.operationId, 'done');
      done = true;
    });
    settled.push(done);
  }
  ctx.check(settled.every(Boolean), `导出记录的回扫结算没有完成：${JSON.stringify(settled)}`);
  await assertNoRecords('导出记录结算后');
  ctx.step('两次中途失败的导出记录都能经回扫按保留现状结束恢复', `${settled.length} 条`);

  /* ---- 源目录名与目的目录名含 @ ---- */
  const atSource = path.join(trunkB, 'sr@c');
  fs.mkdirSync(atSource, { recursive: true });
  fs.writeFileSync(path.join(atSource, 'x.txt'), 'at source\n');
  // 测试侧调用 svn 时本地路径里的 @ 要按 peg 指示符转义（产品导出命令同样转义）。
  const addedAt = ctx.svn(['add', '--', 'sr@c@'], { cwd: trunkB });
  ctx.check(addedAt.rc === 0, `新增含 @ 的源目录失败：${addedAt.stderr.trim()}`);
  window.clear();
  window.enqueue({ uris: [vscode.Uri.file(exportParent)] });
  window.enqueue('ou@t');
  window.enqueue(undefined);
  await runExport(atSource);
  ctx.check(
    JSON.stringify(methods()) === JSON.stringify(['showOpenDialog', 'showInputBox', 'showInformationMessage']),
    `含 @ 目录名的导出交互序列不符：${window.describe().join('；')}`,
  );
  ctx.check(window.calls[1].args[0].value === 'sr@c', `目录名的默认值没有保留 @：${JSON.stringify(window.calls[1].args[0])}`);
  ctx.check(fs.existsSync(path.join(exportParent, 'ou@t', 'x.txt')), '导出没有落到名字与输入一致的目录');
  ctx.check(!fs.existsSync(path.join(exportParent, 'ou@t@')) && !fs.existsSync(path.join(exportParent, 'out')), '导出落到了带转义符或少了 @ 的目录');
  await assertNoRecords('含 @ 目录名的导出后');
  ctx.step('源目录名与目的目录名含 @ 时导出落到名字与输入一致的目录', `${path.join(exportParent, 'ou@t', 'x.txt')}`);
  ctx.check(ctx.svn(['revert', '--recursive', '--', 'sr@c@'], { cwd: trunkB }).rc === 0, '还原含 @ 的源目录失败');
  fs.rmSync(atSource, { recursive: true, force: true });

  /* ---- 文件目标：提示仅支持目录 ---- */
  window.clear();
  window.enqueue(undefined);
  await runExport(path.join(trunk, 'a.txt'));
  ctx.check(
    methods().length === 1 && messages('showInformationMessage')[0] === '导出仅支持目录。',
    `文件目标的导出提示不符：${window.describe().join('；')}`,
  );
  ctx.step('导出的目标是文件时提示仅支持目录');

  /* ---- 源目录未纳管：普通的一个与被 svn:ignore 忽略的一个，预检拦截，不登记 ---- */
  const unversionedSources = [];
  try {
    const plainSource = path.join(trunk, 'build-out');
    const ignoredSource = path.join(trunk, 'dist');
    for (const [source, file] of [[plainSource, 'out.txt'], [ignoredSource, 'bundle.js']]) {
      fs.mkdirSync(source, { recursive: true });
      fs.writeFileSync(path.join(source, file), 'build output\n');
      unversionedSources.push(source);
    }
    const ignoreSet = ctx.svn(['propset', 'svn:ignore', 'dist', '--', '.'], { cwd: trunk });
    ctx.check(ignoreSet.rc === 0, `测试侧给源副本设置 svn:ignore 失败：${ignoreSet.stderr.trim()}`);
    for (const [label, source] of [['未纳管', plainSource], ['被忽略', ignoredSource]]) {
      window.clear();
      window.enqueue({ uris: [vscode.Uri.file(exportParent)] });
      window.enqueue('should-not-export');
      await runExport(source);
      // 拦截发生在覆盖确认与登记之前：选完目的只有一条信息提示，目的目录没有被创建。
      ctx.check(
        JSON.stringify(methods()) === JSON.stringify(['showOpenDialog', 'showInputBox', 'showInformationMessage']),
        `${label}的源目录没有被预检拦截：${window.describe().join('；')}`,
      );
      const blockedMessage = messages('showInformationMessage')[0];
      ctx.check(
        typeof blockedMessage === 'string' && blockedMessage.includes('只能导出工作副本里已纳管的目录') && blockedMessage.includes(path.basename(source)),
        `${label}的源目录被拦截时的提示不符：${JSON.stringify(blockedMessage)}`,
      );
      ctx.check(!fs.existsSync(path.join(exportParent, 'should-not-export')), `${label}的源目录被拦截后仍创建了目的目录`);
    }
    await assertNoRecords('未纳管源目录的导出后');
    ctx.step('源目录是工作副本里的未纳管目录（含被 svn:ignore 忽略的）时被拦截：只有一条提示，不创建目的目录，不登记操作', unversionedSources.map((source) => path.basename(source)).join('、'));
  } finally {
    // 夹具回到原状：清掉 svn:ignore 的属性修改与两个目录，不影响后续场景。
    ctx.svn(['propdel', 'svn:ignore', '--', '.'], { cwd: trunk });
    for (const source of unversionedSources) {
      fs.rmSync(source, { recursive: true, force: true });
    }
  }


  /* ================================ A7 测试凭据 ================================ */

  const { urls, accounts } = ctx;
  const probeTargets = [urls.open, urls.openHttp, urls.restricted, urls.restrictedSvn].filter((url) => typeof url === 'string' && url !== '');
  if (probeTargets.length === 0 || !accounts.rw.user || !accounts.rw.pass || !accounts.ro.user || !accounts.ro.pass) {
    ctx.skip('测试凭据的 HTTP/SVN 场景', '未提供 SVN_ANYWHERE_ACCEPTANCE_OPEN / _OPEN_HTTP / _RESTRICTED / _RESTRICTED_SVN 地址或测试账号环境变量');
  } else {
    const { createHash } = require('node:crypto');
    const https = require('node:https');
    const net = require('node:net');
    const authDir = path.join(ctx.isolatedHome, '.subversion', 'auth', 'svn.simple');
    const PROBE_OK = '当前凭据环境下目标可读';
    const realmOf = (url) => {
      const match = /^(https?|svn):\/\/([^:/]+):(\d+)\//.exec(url);
      return match === null ? '' : `<${match[1]}://${match[2]}:${match[3]}> ${match[1] === 'svn' ? 'SVN Test Matrix' : 'SVN Test'}`;
    };
    /** 手写一条 svn.simple 明文凭据（文件名是认证域字符串的 md5，内容是 svn 的键值落盘格式）。 */
    const writeCredential = (url, user, pass) => {
      fs.mkdirSync(authDir, { recursive: true });
      const realm = realmOf(url);
      const fields = [['svn:realmstring', realm], ['username', user], ['passtype', 'simple'], ['password', pass]];
      const body = fields.map(([key, value]) => `K ${Buffer.byteLength(key)}\n${key}\nV ${Buffer.byteLength(value)}\n${value}\n`).join('') + 'END\n';
      fs.writeFileSync(path.join(authDir, createHash('md5').update(realm).digest('hex')), body);
    };
    /**
     * 认证缓存指纹：认证目录树下全部文件的相对路径与内容摘要，用来核对探活
     * 前后缓存没有被改写。svn 在认证尝试时会创建空的条目目录，空目录与不
     * 存在目录等价，只对文件做摘要。
     */
    const authRoot = path.join(ctx.isolatedHome, '.subversion', 'auth');
    const authFingerprint = () => {
      const files = [];
      const walk = (dir, rel) => {
        for (const name of fs.readdirSync(dir).sort()) {
          const full = path.join(dir, name);
          const childRel = rel === '' ? name : `${rel}/${name}`;
          if (fs.statSync(full).isDirectory()) {
            walk(full, childRel);
          } else {
            files.push(`${childRel}:${createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`);
          }
        }
      };
      if (fs.existsSync(authRoot)) {
        walk(authRoot, '');
      }
      return files.join('|') || '(无认证缓存)';
    };
    /** 跑一次探活并返回结果提示（方法与文案）。输入框按队列应答，结果提示一律取消/关闭。 */
    // pick：右键已纳管节点（targetDir）时在选择框里选中的项；选「工作副本当前
    // URL」且其协议受支持时不再询问 URL，直接探活。
    const probe = async (url, pick, targetDir = trunk) => {
      const asksUrl = pick === undefined || pick === '输入其他 URL';
      window.clear();
      if (pick !== undefined) {
        window.enqueue(pick);
      }
      if (asksUrl) {
        window.enqueue(url);
      }
      window.enqueue(undefined);
      await vscode.commands.executeCommand('svnAnywhere.testCredentials', pick === undefined ? undefined : vscode.Uri.file(targetDir));
      const input = window.calls.find((call) => call.method === 'showInputBox');
      if (asksUrl) {
        ctx.check(input !== undefined && input.args[0].password !== true, `探活没有先询问目标 URL：${window.describe().join('；')}`);
        ctx.check(String(input.args[0].prompt).includes('http/https/svn'), `目标 URL 输入框的说明不符：${JSON.stringify(input.args[0].prompt)}`);
      } else {
        ctx.check(input === undefined, `选「工作副本当前 URL」后不应再询问 URL：${window.describe().join('；')}`);
      }
      const result = window.calls.find((call) => call.method !== 'showInputBox' && call.method !== 'showQuickPick');
      return { method: result ? result.method : '(无提示)', message: result ? String(result.args[0]) : '', sequence: methods() };
    };
    const expectResult = (outcome, method, text, where) => {
      ctx.check(
        outcome.method === method && outcome.message.includes(text),
        `${where}的结果提示不符：期望 ${method} 含「${text}」，实际 ${outcome.method}「${outcome.message}」（交互：${outcome.sequence.join('；')}）`,
      );
    };

    // 先确认夹具可达（只读账号也能读到受限仓库根；不可达时登记跳过）。
    const reachable = ctx.svn(['info', '--show-item', 'kind', '--username', accounts.rw.user, '--password', accounts.rw.pass, '--', urls.restricted]);
    if (reachable.rc !== 0) {
      ctx.skip('测试凭据的 HTTP/SVN 场景', `HTTP 夹具不可达：${reachable.stderr.trim()}`);
    } else {
      // 确保从「无缓存」开始；之后每个场景按需手写缓存，并比较前后指纹。
      fs.rmSync(authDir, { recursive: true, force: true });
      const privatePath = `${urls.restricted.replace(/\/$/, '')}/private`;
      const missingPath = `${urls.restricted.replace(/\/$/, '')}/no-such-path-acceptance`;

      /* ---- 无缓存：开放仓库可读，受限仓库认证失败 ---- */
      const noCacheFingerprint = authFingerprint();
      expectResult(await probe(urls.open), 'showInformationMessage', PROBE_OK, '无缓存访问开放仓库（svn://）');
      expectResult(await probe(urls.openHttp), 'showInformationMessage', PROBE_OK, '无缓存访问开放仓库（HTTP）');
      expectResult(await probe(urls.restricted), 'showWarningMessage', '凭据被拒绝或未提供', '无缓存访问受限仓库（HTTP）');
      expectResult(await probe(urls.restrictedSvn), 'showWarningMessage', '凭据被拒绝或未提供', '无缓存访问受限仓库（svn://）');
      ctx.check(authFingerprint() === noCacheFingerprint, `无缓存的失败探活改写了认证缓存：${noCacheFingerprint} → ${authFingerprint()}（${authDir}）`);
      ctx.step('无缓存时开放仓库可读，受限仓库在 HTTP 与 svn:// 下都判为凭据被拒绝或未提供', `${urls.open} · ${urls.restricted}`);

      /* ---- 有效缓存：受限仓库可读；目标路径不存在按失败呈现 ---- */
      writeCredential(urls.restricted, accounts.rw.user, accounts.rw.pass);
      writeCredential(urls.restrictedSvn, accounts.rw.user, accounts.rw.pass);
      const validFingerprint = authFingerprint();
      expectResult(await probe(urls.restricted), 'showInformationMessage', PROBE_OK, '有效缓存访问受限仓库（HTTP）');
      expectResult(await probe(urls.restrictedSvn), 'showInformationMessage', PROBE_OK, '有效缓存访问受限仓库（svn://）');
      const missing = await probe(missingPath);
      ctx.check(
        missing.method === 'showErrorMessage' && /W170000/.test(missing.message),
        `目标路径不存在应按失败呈现并保留原始错误：实际 ${missing.method}「${missing.message}」`,
      );
      ctx.check(authFingerprint() === validFingerprint, '有效缓存的探活改写了认证缓存');
      ctx.step('有效缓存下受限仓库可读；目标路径不存在按失败呈现（不因输出里有 XML 头而判为成功）', missing.message.split('\n')[0]);

      /* ---- 失效缓存：认证被拒；缓存不被删除或改写 ---- */
      writeCredential(urls.restricted, accounts.rw.user, 'wrong-pass-acceptance');
      const staleFingerprint = authFingerprint();
      expectResult(await probe(urls.restricted), 'showWarningMessage', '凭据被拒绝或未提供', '失效缓存访问受限仓库');
      ctx.check(authFingerprint() === staleFingerprint, '失效缓存的失败探活删除或改写了认证缓存');
      ctx.step('失效缓存判为凭据被拒绝，失败不改写缓存条目');

      /* ---- 拒绝访问的账号：有凭据但无权读该路径 ---- */
      writeCredential(urls.restricted, accounts.ro.user, accounts.ro.pass);
      writeCredential(urls.restrictedSvn, accounts.ro.user, accounts.ro.pass);
      const roFingerprint = authFingerprint();
      expectResult(await probe(privatePath), 'showWarningMessage', '无权读取该路径', '只读账号访问受限目录（HTTP）');
      expectResult(await probe(`${urls.restrictedSvn.replace(/\/$/, '')}/private`), 'showWarningMessage', '无权读取该路径', '只读账号访问受限目录（svn://）');
      ctx.check(authFingerprint() === roFingerprint, '只读账号的探活改写了认证缓存');
      ctx.step('拒绝访问的账号判为无权读取该路径', `${privatePath}`);

      /* ---- 证书：自签 HTTPS ---- */
      const certDir = path.join(root, 'certs');
      fs.mkdirSync(certDir, { recursive: true });
      const keyFile = path.join(certDir, 'key.pem');
      const certFile = path.join(certDir, 'cert.pem');
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile,
        '-subj', '/CN=127.0.0.1', '-days', '2', '-addext', 'subjectAltName=IP:127.0.0.1']);
      const tlsServer = https.createServer({ key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) }, (request, response) => {
        response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="acceptance-tls"' });
        response.end();
      });
      await new Promise((resolve) => tlsServer.listen(0, '127.0.0.1', resolve));
      const tlsPort = tlsServer.address().port;
      try {
        const certFingerprint = authFingerprint();
        const certificate = await probe(`https://127.0.0.1:${tlsPort}/svn/test`);
        ctx.check(
          certificate.method === 'showWarningMessage' && certificate.message.includes('服务器证书校验失败') && certificate.message.length > '服务器证书校验失败：'.length,
          `自签证书应归入证书失败并附原因：实际 ${certificate.method}「${certificate.message}」`,
        );
        ctx.check(authFingerprint() === certFingerprint, '证书失败的探活改写了认证缓存');
        ctx.step('自签证书的 HTTPS 地址归入证书失败并附 SVN 给出的原因', certificate.message);
      } finally {
        await new Promise((resolve) => tlsServer.close(resolve));
      }

      /* ---- 连接：未监听端口 ---- */
      const reserved = net.createServer();
      await new Promise((resolve) => reserved.listen(0, '127.0.0.1', resolve));
      const closedPort = reserved.address().port;
      await new Promise((resolve) => reserved.close(resolve));
      const refused = await probe(`http://127.0.0.1:${closedPort}/svn/test`);
      ctx.check(
        refused.method === 'showWarningMessage' && refused.message.includes('无法连接或响应超时'),
        `未监听端口应归入连接失败：实际 ${refused.method}「${refused.message}」（交互：${refused.sequence.join('；')}）`,
      );
      ctx.step('未监听的端口归入连接失败', `http://127.0.0.1:${closedPort}/svn/test`);

      /* ---- 右键已纳管节点：先选「工作副本当前 URL」或「输入其他 URL」 ---- */
      const viaPick = await probe(urls.openHttp, '输入其他 URL');
      ctx.check(viaPick.sequence[0] === 'showQuickPick' && viaPick.sequence[1] === 'showInputBox', `已纳管节点的探活入口应先弹选择框再输入 URL：${viaPick.sequence.join('；')}`);
      expectResult(viaPick, 'showInformationMessage', PROBE_OK, '选择「输入其他 URL」后探活开放仓库');
      ctx.step('右键已纳管节点时先选「工作副本当前 URL」或「输入其他 URL」，取消任一步静默结束', viaPick.sequence.join(' → '));

      /* ---- 「工作副本当前 URL」与手动输入走同一道协议校验 ---- */
      // 协议受支持：右键受限仓库的副本，选中后直接探活，不再询问 URL
      // （此时缓存里是只读账号，可读 trunk）。
      const restrictedOrigin = urls.restricted.replace(/\/$/, '');
      const currentUrlWc = path.join(ctx.scratch, 'cred-current-url-wc');
      fs.rmSync(currentUrlWc, { recursive: true, force: true });
      const currentUrlCheckout = ctx.svn([
        'checkout', '--quiet', '--username', accounts.rw.user, '--password', accounts.rw.pass,
        '--', `${restrictedOrigin}/trunk`, currentUrlWc,
      ]);
      ctx.check(currentUrlCheckout.rc === 0, `受限仓库 trunk 副本检出失败：rc=${currentUrlCheckout.rc} stderr=${currentUrlCheckout.stderr.trim()}`);
      try {
        const viaCurrent = await probe(undefined, '工作副本当前 URL', currentUrlWc);
        ctx.check(
          viaCurrent.sequence[0] === 'showQuickPick' && !viaCurrent.sequence.includes('showInputBox'),
          `当前 URL 的协议受支持时不应再询问 URL：${viaCurrent.sequence.join('；')}`,
        );
        expectResult(viaCurrent, 'showInformationMessage', PROBE_OK, '选择「工作副本当前 URL」后探活');
      } finally {
        fs.rmSync(currentUrlWc, { recursive: true, force: true });
      }
      // 协议不受支持：右键本地 file:// 夹具副本的 trunk。不探活，预填该 URL
      // 回到目标 URL 输入框，由实时校验说明原因；取消后静默结束。
      const pickFingerprint = authFingerprint();
      window.clear();
      window.enqueue('工作副本当前 URL');
      window.enqueue(undefined);
      await vscode.commands.executeCommand('svnAnywhere.testCredentials', vscode.Uri.file(trunk));
      const localUrlInfo = ctx.svn(['info', '--show-item', 'url', '--', trunk]);
      ctx.check(localUrlInfo.rc === 0, `读取本地夹具 trunk 的 URL 失败：rc=${localUrlInfo.rc}`);
      const unsupportedInput = window.calls.find((call) => call.method === 'showInputBox');
      ctx.check(
        window.calls.length === 2 && window.calls[0].method === 'showQuickPick' && !!unsupportedInput,
        `当前 URL 的协议不受支持时应回到目标 URL 输入框：${window.describe().join('；')}`,
      );
      const inputOptions = unsupportedInput ? unsupportedInput.args[0] : {};
      ctx.check(
        inputOptions.value === localUrlInfo.stdout.trim() && inputOptions.password !== true,
        `目标 URL 输入框没有预填工作副本当前 URL：${JSON.stringify(inputOptions.value)}`,
      );
      const validate = inputOptions.validateInput;
      ctx.check(
        typeof validate === 'function' && validate(localUrlInfo.stdout.trim()) === '仅支持 http、https、svn 协议的仓库 URL',
        `目标 URL 输入框的实时校验没有说明协议不受支持：${typeof validate === 'function' ? JSON.stringify(validate(localUrlInfo.stdout.trim())) : '没有 validateInput'}`,
      );
      ctx.check(
        authFingerprint() === pickFingerprint,
        `协议不受支持的当前 URL 触发了探活或改写了认证缓存：${window.describe().join('；')}`,
      );
      ctx.step('选择「工作副本当前 URL」：协议受支持时直接探活；不受支持（file://）时预填该 URL 回到输入框并说明原因，不探活', `${restrictedOrigin}/trunk · ${localUrlInfo.stdout.trim()}`);

      /* ---- 测试失败后普通操作仍可走原有认证流程 ---- */
      fs.rmSync(authDir, { recursive: true, force: true });
      expectResult(await probe(urls.restricted), 'showWarningMessage', '凭据被拒绝或未提供', '清理缓存后再次探活');
      // 阶段 1 会话缓存可能保留前序领域的同源凭据；先显式清空，再核对普通浏览
      // 的首次认证补录与后续同源命令的缓存命中。
      await ctx.clearSessionCredentials();
      let credentialPrompts = 0;
      const stubbedInputBox = vscode.window.showInputBox;
      vscode.window.showInputBox = (options) => {
        if (options && options.password === true) {
          credentialPrompts += 1;
          return Promise.resolve(accounts.rw.pass);
        }
        if (options && typeof options.prompt === 'string' && options.prompt.includes('用户名')) {
          credentialPrompts += 1;
          return Promise.resolve(accounts.rw.user);
        }
        return stubbedInputBox(options);
      };
      try {
        window.clear();
        window.enqueue(urls.restricted);
        await vscode.commands.executeCommand('svnAnywhere.browseRepository');
        await ctx.panel.wait('browse', (state) => !!state && state.busy === false && (state.lazyTree || {}).rows !== undefined && state.lazyTree.rows.length > 0, '凭据检查失败后浏览仓库没有打开');
        ctx.check(credentialPrompts === 2, `浏览受限仓库应恰好弹出一次首次凭据补录（用户名与密码两个输入框），后续同源读取命中会话缓存（实际输入框 ${credentialPrompts} 次）`);
        ctx.step('凭据检查失败后普通操作仍可走首次认证补录；同会话同作用域的后续读取命中会话缓存', `首次补录输入框 ${credentialPrompts} 次，仓库浏览正常打开`);
      } finally {
        vscode.window.showInputBox = stubbedInputBox;
      }
      fs.rmSync(authDir, { recursive: true, force: true });
      // 这段打开的仓库浏览面板在这里关掉：凭据缓存已关，它后台的补全请求会陆续
      // 认证失败并弹出补录，与后面场景排队的窗口应答交错（补录框抢在下一个
      // 命令的输入框之前，把应答消费错位）。等在途请求收尾后清空窗口记录。
      await ctx.closePanels();
      await ctx.delay(500);
      window.clear();
    }
  }

  /* ================= A8 无会话缓存下的切换（首次补录 + 缓存命中） ================= */

  // 受限仓库（HTTPv2）下隔离 HOME 没有凭据缓存；先清空阶段 1 的会话内存缓存：
  // 确认前读取目标节点首次认证并弹一次补录，派发 svn switch 同源命中缓存。
  if (typeof urls.restricted !== 'string' || urls.restricted === '' || !accounts.rw.user || !accounts.rw.pass) {
    ctx.skip('无凭据缓存下的切换', '未提供 SVN_ANYWHERE_ACCEPTANCE_RESTRICTED 地址或可写账号环境变量');
  } else {
    /** 测试侧的远端调用显式带可写账号（ctx.svn 一律 --no-auth-cache，不写凭据缓存）。 */
    const asRW = (args) => [args[0], '--username', accounts.rw.user, '--password', accounts.rw.pass, ...args.slice(1)];
    const origin = urls.restricted.replace(/\/$/, '');
    const restrictedTrunkUrl = `${origin}/trunk`;
    const reachable = ctx.svn(asRW(['info', '--show-item', 'kind', '--', restrictedTrunkUrl]));
    if (reachable.rc !== 0) {
      ctx.skip('无凭据缓存下的切换', `HTTP 夹具不可达：${reachable.stderr.trim()}`);
    } else {
      const SWITCH_BRANCH = 'acc-switch-nocache';
      const nocacheBranchUrl = `${origin}/branches/${SWITCH_BRANCH}`;
      /** 一次补录先弹的用户名输入框说明（strings.auth.usernamePrompt）。 */
      const USERNAME_PROMPT = 'SVN 认证失败，请输入用户名';
      /** 测试侧删除临时分支（上一轮中断留下的残留与本次创建的都用它清掉）。 */
      const removeBranch = () => ctx.svn(asRW(['delete', '-m', 'cleanup acceptance branch', '--', nocacheBranchUrl]));
      // 夹具回到原状：上一轮验收中断时可能留下临时分支，按名字幂等清掉。
      if (ctx.svn(asRW(['info', '--show-item', 'kind', '--', nocacheBranchUrl])).rc === 0) {
        const leftover = removeBranch();
        ctx.check(leftover.rc === 0, `清理上一轮留下的临时分支 ${SWITCH_BRANCH} 失败：${leftover.stderr.trim()}`);
      }
      const nocacheWc = path.join(root, 'wc-switch-nocache');
      fs.rmSync(nocacheWc, { recursive: true, force: true });
      const created = ctx.svn(asRW(['cp', '-m', `create ${SWITCH_BRANCH}`, '--', restrictedTrunkUrl, nocacheBranchUrl]));
      ctx.check(created.rc === 0, `创建临时分支 ${SWITCH_BRANCH} 失败：rc=${created.rc} stderr=${created.stderr.trim()}`);
      try {
        // 确认前读取目标节点得到的是仓库当前修订，切换以它为固定 revision。
        const headOut = ctx.svn(asRW(['info', '--show-item', 'revision', '--', nocacheBranchUrl]));
        ctx.check(headOut.rc === 0, `读取临时分支 ${SWITCH_BRANCH} 的修订失败：rc=${headOut.rc} stderr=${headOut.stderr.trim()}`);
        const branchRevision = Number(headOut.stdout.trim());
        const checkedOut = ctx.svn(asRW(['checkout', '--quiet', '--', restrictedTrunkUrl, nocacheWc]));
        ctx.check(checkedOut.rc === 0, `无凭据缓存下切换：以可写账号检出受限仓库 trunk 失败：rc=${checkedOut.rc} stderr=${checkedOut.stderr.trim()}`);
        const beforeUrl = localInfo(nocacheWc).url;
        ctx.check(typeof beforeUrl === 'string' && beforeUrl.endsWith('/trunk'), `无凭据缓存下切换：切换前副本 URL 不是受限仓库的 trunk：${JSON.stringify(localInfo(nocacheWc))}`);
        const filesBefore = listFiles(nocacheWc);
        // 目标 URL 的期望值按副本读到的仓库根展开：面板把 `^/…` 展开到仓库
        // 报告的仓库根上，其写法可以与环境变量传入的地址不同。
        const rootOut = ctx.svn(['info', '--show-item', 'repos-root-url', '--', '.'], { cwd: nocacheWc });
        ctx.check(rootOut.rc === 0 && rootOut.stdout.trim() !== '', `无凭据缓存下切换：读取副本的仓库根失败：rc=${rootOut.rc} stderr=${rootOut.stderr.trim()}`);
        const expectedBranchUrl = `${rootOut.stdout.trim().replace(/\/$/, '')}/branches/${SWITCH_BRANCH}`;
        // 隔离 HOME 里不预置凭据：受限仓库 HTTP 认证域的明文缓存兜底删掉（认证域
        // 取自矩阵夹具的配置，缓存文件名是认证域字符串的 md5）。
        const realmMatch = /^(https?|svn):\/\/([^:/]+):(\d+)\//.exec(origin);
        ctx.check(!!realmMatch, `无凭据缓存下切换的地址无法解析出协议、主机与端口：${origin}`);
        fs.rmSync(path.join(ctx.isolatedHome, '.subversion', 'auth', 'svn.simple',
          require('node:crypto').createHash('md5').update(`<${realmMatch[1]}://${realmMatch[2]}:${realmMatch[3]}> SVN Test`).digest('hex')), { force: true });
        await ctx.clearSessionCredentials();

        // 交互按实际先后排队：输入目标 → 读取目标节点时补录 → 模态确认 →
        // 派发 svn switch 命中会话缓存 → 完成提示。
        window.clear();
        window.enqueue(`^/branches/${SWITCH_BRANCH}`);
        window.enqueue({ text: accounts.rw.user }, { text: accounts.rw.pass });
        window.enqueue({ item: CONFIRM_SWITCH });
        window.enqueue(undefined);
        await runSwitch(nocacheWc);
        ctx.check(
          JSON.stringify(methods()) === JSON.stringify([
            'showInputBox', 'showInputBox', 'showInputBox', 'showWarningMessage', 'showInformationMessage',
          ]),
          `无凭据缓存下切换的交互序列不符（读取目标节点补录一次，派发 svn switch 命中会话缓存）：${window.describe().join('；')}；副本=${JSON.stringify(localInfo(nocacheWc))}`,
        );
        const inputBoxAt = (index) => window.calls[index].args[0];
        ctx.check(
          String(inputBoxAt(0).prompt).includes(beforeUrl) && inputBoxAt(0).password !== true,
          `无凭据缓存下切换：目标输入框的说明没有带出当前 URL ${beforeUrl}：${JSON.stringify(inputBoxAt(0).prompt)}`,
        );
        // 第 2、3 个窗口调用是读取目标节点前的唯一一次补录。
        for (const [index, where] of [[1, '读取目标节点']]) {
          ctx.check(
            !!inputBoxAt(index) && inputBoxAt(index).prompt === USERNAME_PROMPT && inputBoxAt(index).password !== true,
            `无凭据缓存下切换：${where}前应先弹用户名输入框（第 ${index + 1} 次窗口调用）：${JSON.stringify(inputBoxAt(index))}`,
          );
          ctx.check(
            !!inputBoxAt(index + 1) && inputBoxAt(index + 1).password === true,
            `无凭据缓存下切换：${where}前弹出的第二个输入框不是密码框（第 ${index + 2} 次窗口调用）：${JSON.stringify(inputBoxAt(index + 1))}`,
          );
        }
        const nocacheConfirm = window.calls[3];
        const nocacheConfirmMessage = String(nocacheConfirm.args[0]);
        ctx.check(
          nocacheConfirmMessage.includes(`目标 URL：${expectedBranchUrl}`) && nocacheConfirmMessage.includes(`将以固定 r${branchRevision} 执行切换`),
          `无凭据缓存下切换的确认框正文不符：${JSON.stringify(nocacheConfirmMessage)}`,
        );
        ctx.check(!!nocacheConfirm.args[1] && nocacheConfirm.args[1].modal === true, '无凭据缓存下切换的确认不是模态框');
        ctx.check(
          inputBoxAt(1).value === accounts.rw.user,
          `无凭据缓存下切换：首次补录的用户名输入框应预填上次输入的可写账号：${JSON.stringify(inputBoxAt(1).value)}`,
        );
        ctx.check(
          messages('showInformationMessage')[0] === `已切换到 ${expectedBranchUrl}（r${branchRevision}）。外部定义未随切换更新。`,
          `无凭据缓存下切换完成的提示不符：${messages('showInformationMessage')[0]}`,
        );
        const afterNocache = localInfo(nocacheWc);
        ctx.check(fs.existsSync(path.join(nocacheWc, '.svn')), '无凭据缓存下切换后副本路径变了（找不到管理目录）');
        ctx.check(afterNocache.url === expectedBranchUrl, `无凭据缓存下切换后副本 URL 不是目标分支：${JSON.stringify(afterNocache)}`);
        ctx.check(afterNocache.revision === branchRevision, `无凭据缓存下切换后 revision 不是确认时固定下来的数字：${JSON.stringify(afterNocache)}（期望 r${branchRevision}）`);
        ctx.check(
          JSON.stringify(nodeRevisions(nocacheWc)) === JSON.stringify([branchRevision]),
          `无凭据缓存下切换后整棵子树的 revision 没有统一为固定值：${JSON.stringify(nodeRevisions(nocacheWc))}`,
        );
        ctx.check(conflictedPaths(nocacheWc).length === 0, `无凭据缓存下切换产生了冲突：${JSON.stringify(conflictedPaths(nocacheWc))}`);
        ctx.check(
          JSON.stringify(listFiles(nocacheWc)) === JSON.stringify(filesBefore),
          `无凭据缓存下切换前后副本的文件清单不一致（目标分支是 trunk 的复制）：${JSON.stringify(listFiles(nocacheWc))}`,
        );
        await assertNoRecords('无凭据缓存下的切换后');
        ctx.step('无凭据缓存下切换：读取目标节点弹出一次补录，派发 svn switch 命中会话缓存，副本 URL 与 revision 对应目标分支', `${afterNocache.url} r${afterNocache.revision}；交互=${methods().join(' → ')}`);
      } finally {
        const removed = removeBranch();
        ctx.check(removed.rc === 0, `收尾删除临时分支 ${SWITCH_BRANCH} 失败：${removed.stderr.trim()}`);
      }
    }
  }

  await assertNoRecords('原生命令检查结束时');
  ctx.step('切换与导出的操作记录无残留', 'loadAllRecords 为空');
};
