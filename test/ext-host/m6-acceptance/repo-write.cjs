'use strict';
/**
 * 领域检查：仓库浏览器在真实宿主中创建、删除分支与标签，以及被服务器
 * 拒绝时的结果（文件锁之外的另一个仓库写入口）。
 *
 * 面板意图经编程驱动钩子注入，走与真实视图完全相同的入站处理；结论以
 * `svn log --xml -v` 读到的修订、路径、动作与复制来源为准。意图、字段与
 * 文案都来自源码：
 * - 意图：toggleBrowserNode / selectBrowserNode / openBrowserBranchForm /
 *   submitBrowserBranch / confirmBrowserCreate / openBrowserDelete /
 *   confirmBrowserDelete / cancelBrowserWrite（src/host/panel/protocol.ts）；
 * - 字段：browse-branch-action / browse-branch-name / browse-branch-parent /
 *   browse-branch-custom-parent / browse-branch-message
 *   （src/host/panel/panels/browse.ts 的字段常量；目标父目录下拉的
 *   「手动输入」哨兵值是 `__custom__`）；
 * - 面板内提示不进渲染状态，经验收钩子的瞬时提示快照核对，文案写死自
 *   src/host/i18n.ts 的 browsePanel（「目标已存在。」「目标在确认后被修改，
 *   请刷新后重试。」「未找到与 svn 配套的 svnmucc，无法执行仓库写入；浏览
 *   不受影响。」）。
 *
 * 浏览面板以入口节点的 URL 为根，所以这里另外检出一份仓库根作为入口。
 * 竞争场景需要「确认之后、派发之前」的外部改动：确认框弹出时 BASE 与
 * 来源快照已经定格，此时用测试侧的 svn 改仓库即可。同名竞争放在最后：
 * 它一旦被拒后仍留下未决记录，同仓库的后续写入都会被拒绝。
 *
 * HTTP/SVN 部分（夹具地址与账号经环境变量传入，未提供时登记为跳过）：
 * 扩展不缓存补录结果，每次认证失败都弹用户名与密码两个输入框，这里按
 * 输入框类型自动应答并计数；密码框传 undefined 即取消补录。
 */
module.exports = async function (ctx) {
  const fs = require('node:fs');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const { vscode, fixture, window } = ctx;
  const PANEL = 'browse';
  const FORM_ID = 'browse-branch-form';
  const ACTION_FIELD = 'browse-branch-action';
  const NAME_FIELD = 'browse-branch-name';
  const PARENT_FIELD = 'browse-branch-parent';
  const CUSTOM_PARENT_FIELD = 'browse-branch-custom-parent';
  const MESSAGE_FIELD = 'browse-branch-message';
  const PARENT_CUSTOM = '__custom__';
  const CREATE_ACTION = 'openBrowserBranchForm';
  const DELETE_ACTION = 'openBrowserDelete';

  const send = (intent) => ctx.panel.send(PANEL, intent);
  const state = () => ctx.panel.state(PANEL);
  const allRows = () => {
    const out = [];
    const walk = (rows) => {
      for (const row of rows || []) {
        out.push(row);
        walk(row.children);
      }
    };
    walk((state().lazyTree || {}).rows);
    return out;
  };
  const rowById = (id) => allRows().find((row) => row.id === id);
  const rowByRepoPath = (repoPath) => allRows().find((row) => row.repoPath === repoPath);
  const detailSections = () => (state().detail && state().detail.sections) || [];
  const detailActions = () => detailSections().filter((section) => section.kind === 'actions')
    .flatMap((section) => section.actions.map((action) => action.id));
  const detailKv = () => {
    const map = {};
    for (const section of detailSections()) {
      if (section.kind === 'kv') {
        for (const entry of section.entries || []) {
          map[entry.label] = entry.value;
        }
      }
    }
    return map;
  };
  const branchForm = () => {
    const section = detailSections().find((item) => item.kind === 'form' && item.form.id === FORM_ID);
    return section ? section.form : undefined;
  };
  const fieldOf = (form, id) => form.fields.find((field) => field.id === id);
  const browseRevision = () => {
    const badge = (state().headerBadges || []).map((item) => item.text).find((text) => text.startsWith('浏览 revision r'));
    return badge === undefined ? NaN : Number(badge.slice('浏览 revision r'.length));
  };
  const toastCount = () => ctx.panel.toasts(PANEL).length;
  /** 自 from 之后新出现的瞬时提示（文案数组）。 */
  const toastsSince = (from) => ctx.panel.toasts(PANEL).slice(from).map((toast) => toast.message);
  const confirmDialog = () => state().confirmDialog;
  const assertNoErrorBanner = (where) => {
    const errors = (state().banners || []).filter((banner) => banner.level === 'error').map((banner) => `${banner.title}：${banner.detail ?? ''}`);
    ctx.check(errors.length === 0, `${where}出现错误横幅：${errors.join('；')}`);
  };

  /* ------------------------------ svn 回读封装 ------------------------------ */

  const head = () => {
    const out = ctx.svn(['info', '--show-item', 'revision', '--', fixture.repoUrl]);
    ctx.check(out.rc === 0, `读取仓库修订失败：${out.stderr.trim()}`);
    return Number(out.stdout.trim());
  };
  /** 某修订里对指定仓库路径的动作记录（svn log --xml -v 的 path 行）。 */
  const logEntry = (revision) => {
    const xml = ctx.svn(['log', '--xml', '-v', '-r', String(revision), '--', fixture.repoUrl]).stdout;
    const paths = [...xml.matchAll(/<path\s+([^>]*)>([^<]*)<\/path>/g)].map((match) => ({
      action: (/action="([^"]*)"/.exec(match[1]) || [])[1],
      copyFromPath: (/copyfrom-path="([^"]*)"/.exec(match[1]) || [])[1],
      copyFromRev: (/copyfrom-rev="([^"]*)"/.exec(match[1]) || [])[1],
      path: match[2],
    }));
    const message = (/\<msg\>([\s\S]*?)\<\/msg\>/.exec(xml) || [])[1];
    const decode = (text) => text === undefined ? text
      : text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
    return { paths, message: message === undefined ? undefined : decode(message).replace(/\n$/, '') };
  };
  const records = async () => (await ctx.registry.loadAllRecords()).map((record) => ({ kind: record.kind, phase: record.phase }));

  /* ------------------------------ 树操作 ------------------------------ */

  const expand = async (repoPath, message) => {
    const row = rowByRepoPath(repoPath);
    ctx.check(row !== undefined, `${message || '展开目录'}：树里没有 ${repoPath}（现有：${allRows().map((item) => item.repoPath).join('、')}）`);
    if (!row.expanded) {
      await send({ kind: 'toggleBrowserNode', nodeId: row.id });
    }
    await ctx.until(() => {
      const current = rowById(row.id);
      return current !== undefined && current.expanded === true && current.phase === 'ready'
        && ((current.children || []).length > 0 || current.total === 0);
    }, `目录 ${repoPath} 没有加载出子节点`, 18000);
    return rowById(row.id);
  };
  /** 每次仓库写入成功后面板整树刷新（读新 HEAD），展开状态不保留：逐级展开祖先再定位。 */
  const ensureVisible = async (repoPath) => {
    const segments = repoPath === '^/' ? [] : repoPath.slice(2).split('/');
    await expand('^/');
    let current = '^/';
    for (const segment of segments) {
      current = current === '^/' ? `^/${segment}` : `${current}/${segment}`;
      const row = rowByRepoPath(current);
      if (row === undefined || row.kind !== 'dir') {
        return;
      }
      await expand(current);
    }
  };
  const select = async (repoPath) => {
    await ensureVisible(repoPath);
    const row = rowByRepoPath(repoPath);
    ctx.check(row !== undefined, `树里没有可选中的 ${repoPath}（现有：${allRows().map((item) => item.repoPath).join('、')}）`);
    await send({ kind: 'selectBrowserNode', nodeId: row.id });
    await ctx.until(() => detailKv()['仓库相对路径'] === repoPath && detailActions().length > 0, `选中 ${repoPath} 后详情没有加载完成`, 18000);
    return row;
  };
  /** 填写创建表单并提交，返回弹出的确认框（提交被拒时为 undefined，提示进瞬时提示）。 */
  const submitCreate = async ({ name, parent, customParent, action, message }) => {
    const before = toastCount();
    await send({ kind: 'syncInput', fieldId: ACTION_FIELD, value: action });
    await send({ kind: 'syncInput', fieldId: NAME_FIELD, value: name });
    await send({ kind: 'syncInput', fieldId: PARENT_FIELD, value: parent });
    if (customParent !== undefined) {
      await send({ kind: 'syncInput', fieldId: CUSTOM_PARENT_FIELD, value: customParent });
    }
    if (message !== undefined) {
      await send({ kind: 'syncInput', fieldId: MESSAGE_FIELD, value: message });
    }
    await send({ kind: 'submitBrowserBranch' });
    return { dialog: confirmDialog(), toasts: toastsSince(before) };
  };
  const openForm = async (sourceRepoPath) => {
    const row = await select(sourceRepoPath);
    const before = toastCount();
    await send({ kind: 'openBrowserBranchForm', nodeId: row.id });
    return { form: branchForm(), toasts: toastsSince(before) };
  };
  /** 等一次仓库写入收尾：面板不忙碌、确认框与草稿表单撤去、浏览 revision 前进到仓库 HEAD。 */
  const waitWriteSettled = async (where, current = head()) => {
    await ctx.until(() => {
      const snapshot = state();
      return snapshot !== undefined && snapshot.busy === false && confirmDialog() === undefined
        && browseRevision() === current;
    }, `${where}后面板没有收尾到仓库当前修订 r${current}（浏览 revision r${browseRevision()}，busy=${state() && state().busy}，确认框=${confirmDialog() ? '仍在' : '无'}）`, 24000);
  };

  /* ------------------------------ 入口 ------------------------------ */

  const root = path.join(ctx.scratch, 'repo-write');
  fs.mkdirSync(root, { recursive: true });
  const rootWc = path.join(root, 'wc-root');
  const checkedOut = ctx.svn(['checkout', '--quiet', '--', fixture.repoUrl, rootWc]);
  ctx.check(checkedOut.rc === 0, `检出仓库根失败：${checkedOut.stderr.trim()}`);

  await vscode.commands.executeCommand('svnAnywhere.browseRepository', vscode.Uri.file(rootWc));
  await ctx.panel.wait(PANEL, (snapshot) => !!snapshot && snapshot.busy === false && (snapshot.lazyTree || {}).rows !== undefined && snapshot.lazyTree.rows.length > 0, '仓库浏览面板没有展示根节点');
  const headBefore = head();
  ctx.check(browseRevision() === headBefore, `浏览 revision 不是仓库当前修订：面板 r${browseRevision()}，仓库 r${headBefore}`);
  const rootRow = state().lazyTree.rows[0];
  ctx.check(rootRow.depth === 0 && rootRow.kind === 'dir', `根节点形态不符：${JSON.stringify({ depth: rootRow.depth, kind: rootRow.kind, label: rootRow.label })}`);
  ctx.step('仓库浏览面板从工作副本入口打开，浏览 revision 取仓库当前修订', `r${headBefore}，根节点「${rootRow.label}」`);

  /* ---- 删除入口只出现在允许的节点上 ---- */
  await expand('^/');
  const topLevel = (rowById(rootRow.id).children || []).map((row) => row.label).sort();
  ctx.check(JSON.stringify(topLevel) === JSON.stringify(['branches', 'releases', 'tags', 'trunk']), `仓库根的一级子目录不符：${topLevel.join('、')}`);
  await expand('^/trunk');
  await expand('^/branches');
  await expand('^/branches/dev');

  const expectedEntries = [
    { repoPath: '^/', create: true, del: false, why: '仓库根' },
    { repoPath: '^/trunk', create: true, del: false, why: 'trunk' },
    { repoPath: '^/trunk/中文 目录', create: true, del: false, why: 'trunk 的子树' },
    { repoPath: '^/branches', create: true, del: false, why: '一级目录自身' },
    { repoPath: '^/tags', create: true, del: false, why: '一级目录自身' },
    { repoPath: '^/releases', create: true, del: false, why: '一级目录自身' },
    { repoPath: '^/branches/dev', create: true, del: true, why: '一级目录的直接子节点' },
    { repoPath: '^/branches/dev/中文 目录', create: true, del: false, why: '更深层节点' },
    { repoPath: '^/trunk/a.txt', create: false, del: false, why: '文件' },
  ];
  for (const expected of expectedEntries) {
    await select(expected.repoPath);
    const actions = detailActions();
    ctx.check(
      actions.includes(CREATE_ACTION) === expected.create && actions.includes(DELETE_ACTION) === expected.del,
      `${expected.why} ${expected.repoPath} 的写入口不符（期望 创建=${expected.create} 删除=${expected.del}，实际 ${actions.join('、') || '无'}）`,
    );
  }
  // 删除入口只随选择出现：不在详情里对未选中的节点渲染。
  ctx.step('创建入口只对目录出现，删除入口只对一级目录的直接子节点出现（trunk 子树除外）', expectedEntries.map((item) => `${item.repoPath}:${item.del ? '可删' : '不可删'}`).join(' '));

  /* ---- 创建分支到 branches：来源快照、目标父目录与新节点 ---- */
  let opened = await openForm('^/trunk');
  ctx.check(opened.form !== undefined, '从 trunk 打开创建表单没有出现表单段');
  ctx.check(opened.form.fields.find((field) => field.id === PARENT_FIELD).value === 'branches', `目标父目录的默认值不是 branches：${JSON.stringify(opened.form.fields.find((field) => field.id === PARENT_FIELD))}`);
  ctx.check(fieldOf(opened.form, ACTION_FIELD).value === 'branch', `操作的默认值不是分支：${fieldOf(opened.form, ACTION_FIELD).value}`);
  const parentOptions = fieldOf(opened.form, PARENT_FIELD).options.map((option) => option.value);
  ctx.check(parentOptions.includes('releases') && parentOptions.includes(PARENT_CUSTOM), `目标父目录候选缺少非默认目录或手动输入：${parentOptions.join('、')}`);

  // 名称与父目录的校验：斜杠名称被拒，不进入确认。
  const invalid = await submitCreate({ name: 'bad/name', parent: 'branches', action: 'branch', message: 'x' });
  ctx.check(invalid.dialog === undefined && (fieldOf(branchForm(), NAME_FIELD).error || '') !== '', `带斜杠的名称没有被表单拒绝：${JSON.stringify(invalid)}`);
  await send({ kind: 'cancelBrowserWrite' });

  opened = await openForm('^/trunk');
  const branchMessage = '创建验收分支\n第二行说明';
  const branchSourceRevision = browseRevision();
  const submitted = await submitCreate({ name: 'acc-branch', parent: 'branches', action: 'branch', message: branchMessage });
  const dialog = submitted.dialog;
  ctx.check(dialog !== undefined && dialog.id.startsWith('browser-create-confirm-'), `提交表单后没有弹出确认框：${JSON.stringify(submitted)}`);
  const dialogLines = (dialog.detail || '').split('\n');
  const trunkUrl = `${fixture.repoUrl}/trunk`;
  ctx.check(dialogLines.some((line) => line === `来源 URL：${trunkUrl}`), `确认框的来源 URL 不符：${dialog.detail}`);
  ctx.check(dialogLines.some((line) => line === `来源 revision：r${branchSourceRevision}`), `确认框的来源 revision 不是浏览快照：${dialog.detail}`);
  ctx.check(dialogLines.some((line) => line === '目标父目录：^/branches'), `确认框的目标父目录不符：${dialog.detail}`);
  ctx.check(dialogLines.some((line) => line === `完整新路径：${fixture.repoUrl}/branches/acc-branch`), `确认框的完整新路径不符：${dialog.detail}`);
  ctx.step('创建分支的确认框列出来源快照、目标父目录与完整新路径', dialog.detail.replace(/\n/g, ' / '));

  const toastBeforeCreate = toastCount();
  await send({ kind: 'confirmBrowserCreate' });
  await waitWriteSettled('创建分支');
  assertNoErrorBanner('创建分支');
  const branchHead = head();
  ctx.check(branchHead === headBefore + 1, `创建分支应产生一个修订：r${headBefore} → r${branchHead}`);
  const branchLog = logEntry(branchHead);
  const branchPath = branchLog.paths.find((item) => item.path === '/branches/acc-branch');
  ctx.check(branchPath !== undefined && branchPath.action === 'A' && branchPath.copyFromPath === '/trunk' && branchPath.copyFromRev === String(branchSourceRevision), `修订 r${branchHead} 的目标路径或复制来源不符（来源快照应为 r${branchSourceRevision}）：${JSON.stringify(branchLog)}`);
  ctx.check(branchLog.message === branchMessage, `多行提交说明与输入不一致：${JSON.stringify(branchLog.message)}`);
  const createToasts = toastsSince(toastBeforeCreate);
  ctx.check(createToasts.includes(`已创建：^/branches/acc-branch（r${branchHead}）`), `创建成功的提示不符：${createToasts.join('；')}`);
  ctx.check(branchForm() === undefined && confirmDialog() === undefined, '创建成功后草稿表单或确认框没有撤去');
  ctx.check(browseRevision() === branchHead, `创建后浏览 revision 没有更新：r${browseRevision()}`);
  await ctx.until(async () => {
    await ensureVisible('^/branches/acc-branch');
    return rowByRepoPath('^/branches/acc-branch') !== undefined;
  }, '创建后树里没有出现新节点', 24000);
  ctx.check(rowByRepoPath('^/branches/acc-branch').selected === true, '创建后没有选中新节点');
  ctx.check((await records()).length === 0, `创建分支后操作记录有残留：${JSON.stringify(await records())}`);
  ctx.step('创建分支后新节点入树并被选中，浏览 revision 前进，日志的路径与复制来源一致', `r${branchHead} ${JSON.stringify(branchPath)}`);

  /* ---- 创建标签到非默认的 releases ---- */
  opened = await openForm('^/trunk');
  const tagSubmitted = await submitCreate({ name: 'acc-tag', parent: 'releases', action: 'tag', message: 'tag it' });
  ctx.check(tagSubmitted.dialog !== undefined && (tagSubmitted.dialog.detail || '').includes('目标父目录：^/releases') && (tagSubmitted.dialog.detail || '').includes('/releases/acc-tag'), `标签的确认框不符：${JSON.stringify(tagSubmitted)}`);
  const tagToastFrom = toastCount();
  await send({ kind: 'confirmBrowserCreate' });
  await waitWriteSettled('创建标签');
  assertNoErrorBanner('创建标签');
  const tagHead = head();
  const tagLog = logEntry(tagHead);
  ctx.check(tagHead === branchHead + 1, `创建标签应产生一个修订：r${branchHead} → r${tagHead}`);
  const tagPath = tagLog.paths.find((item) => item.path === '/releases/acc-tag');
  ctx.check(tagPath !== undefined && tagPath.action === 'A' && tagPath.copyFromPath === '/trunk', `修订 r${tagHead} 的标签路径或复制来源不符：${JSON.stringify(tagLog)}`);
  ctx.check(toastsSince(tagToastFrom).includes(`已创建：^/releases/acc-tag（r${tagHead}）`), `标签创建成功的提示不符：${toastsSince(tagToastFrom).join('；')}`);
  ctx.step('标签可以创建到非默认的父目录 releases', `r${tagHead} ${JSON.stringify(tagPath)}`);

  /* ---- 手选父目录（非一级目录候选）与空说明 ---- */
  opened = await openForm('^/trunk');
  const custom = await submitCreate({ name: 'acc-custom', parent: PARENT_CUSTOM, customParent: '^/tags', action: 'branch', message: '' });
  ctx.check(custom.dialog !== undefined && (custom.dialog.detail || '').includes('目标父目录：^/tags'), `手选父目录的确认框不符：${JSON.stringify(custom)}`);
  const customToastFrom = toastCount();
  await send({ kind: 'confirmBrowserCreate' });
  await waitWriteSettled('手选父目录创建');
  assertNoErrorBanner('手选父目录创建');
  const customHead = head();
  const customLog = logEntry(customHead);
  ctx.check(customLog.paths.some((item) => item.path === '/tags/acc-custom' && item.action === 'A'), `修订 r${customHead} 没有手选父目录下的新节点：${JSON.stringify(customLog)}`);
  ctx.check((customLog.message || '') === '', `空说明没有按空内容提交：${JSON.stringify(customLog.message)}`);
  ctx.check(toastsSince(customToastFrom).includes(`已创建：^/tags/acc-custom（r${customHead}）`), `手选父目录创建成功的提示不符：${toastsSince(customToastFrom).join('；')}`);
  ctx.step('手选父目录与空提交说明的创建', `r${customHead} 说明=${JSON.stringify(customLog.message)}`);

  /* ---- 删除：确认框显示完整 URL，每次一个删除修订，页面回到父节点 ---- */
  const deleteOne = async (repoPath, where) => {
    await select(repoPath);
    const before = toastCount();
    await send({ kind: 'openBrowserDelete', nodeId: rowByRepoPath(repoPath).id });
    const deleteDialog = confirmDialog();
    ctx.check(deleteDialog !== undefined && deleteDialog.id.startsWith('browser-delete-confirm-'), `${where}：请求删除后没有弹出确认框（提示：${toastsSince(before).join('；')}）`);
    ctx.check((deleteDialog.detail || '').includes(`完整 URL：${fixture.repoUrl}${repoPath.slice(1)}`), `${where}：删除确认框没有显示完整 URL：${deleteDialog.detail}`);
    const parentPath = repoPath.slice(0, repoPath.lastIndexOf('/'));
    const deleteFrom = toastCount();
    await send({ kind: 'confirmBrowserDelete' });
    await waitWriteSettled(where);
    assertNoErrorBanner(where);
    const deleteHead = head();
    const entry = logEntry(deleteHead);
    ctx.check(entry.paths.length === 1 && entry.paths[0].path === repoPath.slice(1) && entry.paths[0].action === 'D', `${where}：修订 r${deleteHead} 应只含这一条删除：${JSON.stringify(entry)}`);
    ctx.check(toastsSince(deleteFrom).includes(`已删除：${repoPath}（r${deleteHead}）`), `${where}：删除成功的提示不符：${toastsSince(deleteFrom).join('；')}`);
    await ctx.until(() => rowByRepoPath(repoPath) === undefined && rowByRepoPath(parentPath) !== undefined && rowByRepoPath(parentPath).selected === true, `${where}：页面没有回到父节点 ${parentPath}`, 24000);
    ctx.check((await records()).length === 0, `${where}：操作记录有残留：${JSON.stringify(await records())}`);
    return deleteHead;
  };
  const branchDeleteHead = await deleteOne('^/branches/acc-branch', '删除分支');
  ctx.check(branchDeleteHead === customHead + 1, `删除分支应产生一个修订：r${customHead} → r${branchDeleteHead}`);
  const tagDeleteHead = await deleteOne('^/releases/acc-tag', '删除标签');
  ctx.check(tagDeleteHead === branchDeleteHead + 1, `删除标签应产生一个修订：r${branchDeleteHead} → r${tagDeleteHead}`);
  ctx.step('删除的确认框显示完整 URL，每次删除对应一个只含该路径的修订，页面回到父节点', `分支 r${branchDeleteHead}，标签 r${tagDeleteHead}`);
  // 手选父目录创建的节点同样在可删范围内：清掉它，并留作后续竞争场景的基线。
  await deleteOne('^/tags/acc-custom', '删除手选父目录下的节点');

  /* ---- 删除时目标在确认后被修改 ---- */
  const deleteRaceHeadBefore = head();
  opened = await openForm('^/trunk');
  const seeded = await submitCreate({ name: 'acc-del', parent: 'branches', action: 'branch', message: 'to be deleted' });
  ctx.check(seeded.dialog !== undefined, `删除竞争场景的准备分支创建表单没有进入确认：${JSON.stringify(seeded)}`);
  await send({ kind: 'confirmBrowserCreate' });
  await waitWriteSettled('创建待删分支');
  const seededHead = head();
  ctx.check(logEntry(seededHead).paths.some((item) => item.path === '/branches/acc-del' && item.action === 'A'), `准备分支没有创建：${JSON.stringify(logEntry(seededHead))}`);
  await select('^/branches/acc-del');
  await send({ kind: 'openBrowserDelete', nodeId: rowByRepoPath('^/branches/acc-del').id });
  ctx.check(confirmDialog() !== undefined, '删除待删分支的确认框没有弹出');
  const bumped = ctx.svn(['mkdir', '-m', 'modified after confirm', '--', `${fixture.repoUrl}/branches/acc-del/sub`]);
  ctx.check(bumped.rc === 0, `测试侧修改待删子树失败：${bumped.stderr.trim()}`);
  const deleteRaceFrom = toastCount();
  await send({ kind: 'confirmBrowserDelete' });
  // 被服务器明确拒绝后确认框撤回：请求的前提已不成立，留着它再按一次只会
  // 拿同一个过期基线反复失败。提示以瞬时提示给出；重新请求删除会重新定格。
  await ctx.until(() => state().busy === false && toastsSince(deleteRaceFrom).length > 0, '删除被拒后面板没有收尾（未出现提示）', 24000);
  const deleteRaceToasts = toastsSince(deleteRaceFrom);
  ctx.check(confirmDialog() === undefined, `删除被服务器明确拒绝后确认框应撤回：${JSON.stringify({ dialog: confirmDialog(), busy: state() && state().busy })}`);
  ctx.check(deleteRaceToasts.includes('目标在确认后被修改，请刷新后重试。'), `删除被拒时的提示不符：${deleteRaceToasts.join('；')}`);
  ctx.check(head() === deleteRaceHeadBefore + 2, `删除被拒后不应再有仓库提交：r${deleteRaceHeadBefore} → r${head()}（测试侧只提交了创建与子树修改共 2 次）`);
  ctx.check(logEntry(head()).paths.some((item) => item.path === '/branches/acc-del/sub' && item.action === 'A'), `待删分支仍应存在且含测试侧的修改：${JSON.stringify(logEntry(head()))}`);
  const deleteRaceRecords = await records();
  ctx.check(deleteRaceRecords.length === 0, `删除被服务器明确拒绝后记录应按未生效结算：${JSON.stringify(deleteRaceRecords)}`);
  ctx.step('确认后待删子树被修改：命令被拒绝、提示目标在确认后被修改、确认框撤回、无额外仓库提交', `${deleteRaceToasts.join('；')}；记录=${JSON.stringify(deleteRaceRecords)}`);
  // 撤回之后重新请求删除：重新定格基线并换出确认框（这里不确认，仓库保持原样）。
  await send({ kind: 'openBrowserDelete', nodeId: rowByRepoPath('^/branches/acc-del').id });
  const deleteRetriedDialog = confirmDialog();
  ctx.check(
    deleteRetriedDialog !== undefined && deleteRetriedDialog.id.startsWith('browser-delete-confirm-'),
    `被拒后重新请求删除没有换出确认框（提示：${toastsSince(deleteRaceFrom).join('；')}）：${JSON.stringify(deleteRetriedDialog)}`,
  );
  await send({ kind: 'cancelBrowserWrite' });
  ctx.check(confirmDialog() === undefined, `取消草稿后删除确认框没有撤回：${JSON.stringify({ dialog: confirmDialog(), busy: state() && state().busy })}`);
  ctx.step('被服务器拒绝的删除撤回确认框；重新请求会换出新的确认框，取消草稿后撤去');

  /* ---- 确认框取消后可以再次发起；取消草稿清掉全部写会话 ---- */
  // 确认框的「取消」只是视图瞬时关闭、不发意图：宿主必须在用户再次发起时
  // 重新定格基线并换新的确认框 id，不能被上一轮的待确认请求挡住。
  opened = await openForm('^/trunk');
  const againSubmitted = await submitCreate({ name: 'acc-reopen', parent: 'branches', action: 'branch', message: 'reopen' });
  ctx.check(againSubmitted.dialog !== undefined, `准备分支的确认框没有弹出：${JSON.stringify(againSubmitted)}`);
  await send({ kind: 'confirmBrowserCreate' });
  await waitWriteSettled('创建准备分支');

  await select('^/branches/acc-reopen');
  await send({ kind: 'openBrowserDelete', nodeId: rowByRepoPath('^/branches/acc-reopen').id });
  const firstDeleteDialog = confirmDialog();
  ctx.check(firstDeleteDialog !== undefined, '第一次请求删除没有弹出确认框');
  await send({ kind: 'openBrowserDelete', nodeId: rowByRepoPath('^/branches/acc-reopen').id });
  const secondDeleteDialog = confirmDialog();
  ctx.check(
    secondDeleteDialog !== undefined && secondDeleteDialog.id !== firstDeleteDialog.id,
    `取消删除确认后再次请求删除没有换出新的确认框（视图记住已取消的 id，不会再显示同一个）：${JSON.stringify({ first: firstDeleteDialog.id, second: secondDeleteDialog && secondDeleteDialog.id })}`,
  );
  ctx.step('取消删除确认后再次请求删除会重新定格基线并换出新的确认框', `${firstDeleteDialog.id} → ${secondDeleteDialog.id}`);

  // 删除确认被取消后，创建表单仍可发起并换出新的创建确认框。
  opened = await openForm('^/trunk');
  const firstCreate = await submitCreate({ name: 'acc-reopen2', parent: 'branches', action: 'branch', message: 'first' });
  ctx.check(firstCreate.dialog !== undefined, '创建确认框没有弹出');
  const createToastBefore = toastCount();
  await send({ kind: 'syncInput', fieldId: NAME_FIELD, value: 'acc-reopen3' });
  const secondCreate = { dialog: confirmDialog(), toasts: [] };
  await send({ kind: 'submitBrowserBranch' });
  secondCreate.dialog = confirmDialog();
  secondCreate.toasts = toastsSince(createToastBefore);
  ctx.check(
    secondCreate.dialog !== undefined && secondCreate.dialog.id !== firstCreate.dialog.id
      && (secondCreate.dialog.detail || '').includes('/branches/acc-reopen3'),
    `取消创建确认后修改名称再次发起没有换出新的确认框：${JSON.stringify({ first: firstCreate.dialog.id, second: secondCreate.dialog && secondCreate.dialog.id, detail: secondCreate.dialog && secondCreate.dialog.detail, toasts: secondCreate.toasts })}`,
  );
  ctx.step('取消创建确认后修改名称再次发起会换出新的确认框', `${firstCreate.dialog.id} → ${secondCreate.dialog.id}`);

  // 「取消草稿」清掉全部写会话：创建草稿与遗留的删除确认一并撤去。
  await send({ kind: 'cancelBrowserWrite' });
  ctx.check(confirmDialog() === undefined && branchForm() === undefined, `取消草稿后仍有确认框或表单：${JSON.stringify({ dialog: confirmDialog(), form: branchForm() !== undefined })}`);
  ctx.step('取消草稿撤去创建表单与遗留的删除确认框');
  // 准备分支不再需要：按正常删除流程清掉。
  await deleteOne('^/branches/acc-reopen', '删除准备分支');

  /* ---- 配置的 svn 所在目录没有 svnmucc：不改用 PATH 上的版本 ---- */
  // 用包装脚本顶替 svn：它的真实路径目录与配置路径目录里都没有 svnmucc。
  const wrapperDir = path.join(root, 'svn-without-svnmucc');
  fs.mkdirSync(wrapperDir, { recursive: true });
  const wrapper = path.join(wrapperDir, 'svn');
  fs.writeFileSync(wrapper, ['#!/bin/sh', 'exec /opt/homebrew/bin/svn "$@"', ''].join('\n'), { mode: 0o755 });
  const configuration = vscode.workspace.getConfiguration();
  const previousSvnPath = configuration.get('svnPath', '');
  await configuration.update('svnAnywhere.svnPath', wrapper, vscode.ConfigurationTarget.Global);
  try {
    const withoutMucc = await openForm('^/trunk');
    ctx.check(withoutMucc.form === undefined, '找不到配套 svnmucc 时仍然打开了创建表单');
    ctx.check(withoutMucc.toasts.includes('未找到与 svn 配套的 svnmucc，无法执行仓库写入；浏览不受影响。'), `找不到配套 svnmucc 时的提示不符：${withoutMucc.toasts.join('；')}`);
    ctx.check((state().lazyTree || {}).rows.length > 0 && rowByRepoPath('^/trunk') !== undefined, '找不到配套 svnmucc 影响了浏览');
  } finally {
    await configuration.update('svnAnywhere.svnPath', previousSvnPath, vscode.ConfigurationTarget.Global);
  }
  ctx.step('配置的 svn 所在目录没有 svnmucc 时不改用 PATH 上的版本，给出提示且浏览不受影响');

  /* ============ HTTP/SVN 夹具：凭据补录、权限拒绝与旧服务端 ============ */
  const { urls, accounts } = ctx;
  /** 被服务器明确拒绝后仍留在登记表里的记录（同名竞争、补录取消），延后到末尾统一断言。 */
  const rejectedButUnsettled = [];
  /**
   * 场景结束后收集并结算遗留记录：被服务器明确拒绝的提交本应按未生效
   * 结算；若它转入未知，会锁住同一仓库键、挡住后续场景，所以这里按
   * 「保留现状并结束恢复」结算掉，事实留到末尾统一断言。
   */
  const settleLeftovers = async (where) => {
    const leftover = await ctx.registry.loadAllRecords();
    rejectedButUnsettled.push(...leftover.map((record) => ({ where, record })));
    for (const record of leftover) {
      await ctx.registry.withRecoveryLease(record.operationId, async (recovered) => {
        await ctx.registry.finalizeOperation(recovered.operationId, 'done');
      });
    }
    return leftover;
  };
  const httpReady = [urls.restricted, urls.restrictedV1, urls.restrictedSvn]
    .every((url) => typeof url === 'string' && url !== '')
    && !!accounts.rw.user && !!accounts.rw.pass && !!accounts.ro.user && !!accounts.ro.pass;
  if (!httpReady) {
    ctx.skip('分支与标签的 HTTP/SVN 场景', '未提供 SVN_ANYWHERE_ACCEPTANCE_RESTRICTED / _RESTRICTED_V1 / _RESTRICTED_SVN 地址或测试账号环境变量');
  } else {
    /** 测试侧的远端调用带上账号（ctx.svn 一律附带 --no-auth-cache，不写任何凭据缓存）。 */
    const withAuth = (args, account = accounts.rw) => [args[0], '--username', account.user, '--password', account.pass, ...args.slice(1)];
    const remoteHead = (url, account = accounts.rw) => Number(ctx.svn(withAuth(['info', '--show-item', 'revision', '--', url], account)).stdout.trim());
    const remoteLog = (url, revision, account = accounts.rw) => {
      const xml = ctx.svn(withAuth(['log', '--xml', '-v', '-r', String(revision), '--', url], account)).stdout;
      return [...xml.matchAll(/<path\s+([^>]*)>([^<]*)<\/path>/g)].map((match) => ({
        action: (/action="([^"]*)"/.exec(match[1]) || [])[1],
        copyFromPath: (/copyfrom-path="([^"]*)"/.exec(match[1]) || [])[1],
        copyFromRev: (/copyfrom-rev="([^"]*)"/.exec(match[1]) || [])[1],
        path: match[2],
      }));
    };
    const probe = ctx.svn(withAuth(['log', '-l', '1', '--quiet', '--', urls.restricted], accounts.rw));
    if (probe.rc !== 0) {
      ctx.skip('分支与标签的 HTTP/SVN 场景', `HTTP 夹具不可达：${probe.stderr.trim()}`);
    } else {
      /**
       * 凭据自动补录：扩展每次认证失败都会弹用户名与密码两个输入框（不缓存
       * 补录结果），按输入框类型直接应答并计数；密码传 undefined 表示在密码
       * 框取消补录。其余输入框仍交给窗口桩的应答队列。
       */
      const installAutoFill = (user, pass) => {
        const stubbed = vscode.window.showInputBox;
        const counter = { username: 0, password: 0 };
        vscode.window.showInputBox = (options) => {
          if (options && options.password === true) {
            counter.password += 1;
            return Promise.resolve(pass);
          }
          if (options && typeof options.prompt === 'string' && options.prompt.includes('用户名')) {
            counter.username += 1;
            return Promise.resolve(user);
          }
          return stubbed(options);
        };
        return { counter, restore: () => { vscode.window.showInputBox = stubbed; } };
      };
      /** 经命令面板入口（输入 URL）打开远端仓库根，等到树就绪且提示区指向该仓库。 */
      const openRemote = async (url, where) => {
        window.clear();
        window.enqueue(url);
        await vscode.commands.executeCommand('svnAnywhere.browseRepository');
        const expected = url.replace(/\/$/, '');
        await ctx.panel.wait(PANEL, (snapshot) => snapshot.busy === false
          && String(snapshot.hint || '').includes(expected)
          && (snapshot.lazyTree || {}).rows !== undefined && snapshot.lazyTree.rows.length > 0, `${where}：浏览面板没有打开 ${url}`, 40000);
      };
      /** 创建一个分支并确认，返回新修订号。 */
      const createOverHttp = async (url, where, name, parent, message) => {
        const sourceRevision = browseRevision();
        const form = await openForm('^/trunk');
        ctx.check(form.form !== undefined, `${where}：创建表单没有打开（提示：${form.toasts.join('；')}）`);
        const submitted = await submitCreate({ name, parent, action: 'branch', message });
        ctx.check(submitted.dialog !== undefined, `${where}：确认框没有弹出：${JSON.stringify(submitted)}`);
        const toastFrom = toastCount();
        const promptsAtConfirm = autoFill.counter.username;
        await send({ kind: 'confirmBrowserCreate' });
        await waitWriteSettled(where, remoteHead(url));
        return { revision: browseRevision(), sourceRevision, toastFrom, promptsAtConfirm, toasts: toastsSince(toastFrom) };
      };
      /** 请求删除并确认，返回提示与确认前后的补录次数。 */
      const deleteOverHttp = async (where, repoPath) => {
        await select(repoPath);
        await send({ kind: 'openBrowserDelete', nodeId: rowByRepoPath(repoPath).id });
        ctx.check(confirmDialog() !== undefined && (confirmDialog().detail || '').includes(`${repoPath.slice(1)}`), `${where}：删除确认框不符：${JSON.stringify(confirmDialog())}`);
        const toastFrom = toastCount();
        const promptsAtConfirm = autoFill.counter.username;
        await send({ kind: 'confirmBrowserDelete' });
        await ctx.until(() => state().busy === false && toastsSince(toastFrom).length > 0, `${where}：删除没有收尾`, 40000);
        return { toasts: toastsSince(toastFrom), promptsAtConfirm };
      };
      let autoFill;
      // 夹具回到原状：上一轮验收中断时可能留下测试分支，按名字幂等清掉。
      const leftoverNames = ['acc-http', 'acc-http1', 'acc-http-race'];
      for (const [url, names] of [[urls.restricted, leftoverNames], [urls.restrictedV1, ['acc-http1']]]) {
        for (const name of names) {
          const targetUrl = `${url.replace(/\/$/, '')}/branches/${name}`;
          if (ctx.svn(withAuth(['info', '--show-item', 'kind', '--', targetUrl])).rc === 0) {
            const removed = ctx.svn(withAuth(['delete', '-m', 'cleanup leftover acceptance branch', '--', targetUrl]));
            ctx.check(removed.rc === 0, `清理上一轮留下的测试分支 ${name} 失败：${removed.stderr.trim()}`);
          }
        }
      }

      /* ---- HTTPv2：首次远端访问补录一次；同会话后续提交命中会话缓存 ---- */
      autoFill = installAutoFill(accounts.rw.user, accounts.rw.pass);
      try {
        const headBefore = remoteHead(urls.restricted);
        // 阶段 1 会话缓存可能保留前序领域的同源凭据；显式清空后核对首次补录。
        await ctx.clearSessionCredentials();
        await openRemote(urls.restricted, 'HTTPv2');
        ctx.check(
          autoFill.counter.username === 1 && autoFill.counter.password === 1,
          `HTTPv2 首次打开远端仓库应恰好弹出一次凭据补录（实际用户名框 ${autoFill.counter.username} 次、密码框 ${autoFill.counter.password} 次）`,
        );
        const httpMessage = 'HTTP 创建\n第二行说明';
        const created = await createOverHttp(urls.restricted, 'HTTPv2 创建分支', 'acc-http', 'branches', httpMessage);
        ctx.check(created.revision === headBefore + 1, `HTTPv2 创建分支应产生一个修订：r${headBefore} → r${created.revision}`);
        ctx.check(created.toasts.includes(`已创建：^/branches/acc-http（r${created.revision}）`), `HTTPv2 创建成功的提示不符：${created.toasts.join('；')}`);
        ctx.check(autoFill.counter.username === created.promptsAtConfirm && autoFill.counter.password === created.promptsAtConfirm, `HTTPv2 提交不应再弹出凭据补录，首次打开写入的会话缓存应直接命中（确认时用户名框 ${created.promptsAtConfirm} 次，之后 ${autoFill.counter.username} 次）`);
        const httpPaths = remoteLog(urls.restricted, created.revision);
        const httpBranch = httpPaths.find((item) => item.path === '/branches/acc-http');
        ctx.check(httpBranch !== undefined && httpBranch.action === 'A' && httpBranch.copyFromPath === '/trunk' && httpBranch.copyFromRev === String(created.sourceRevision), `HTTPv2 修订 r${created.revision} 的路径或复制来源不符：${JSON.stringify(httpPaths)}`);
        const httpMsgXml = ctx.svn(withAuth(['log', '--xml', '-r', String(created.revision), '--', urls.restricted])).stdout;
        ctx.check(httpMsgXml.includes('HTTP 创建\n第二行说明'), 'HTTPv2 的多行提交说明与输入不一致');
        ctx.check((await records()).length === 0, `HTTPv2 创建后操作记录有残留：${JSON.stringify(await records())}`);
        ctx.step('HTTPv2 上创建分支：首次打开已补录，提交命中会话缓存后成功，日志的路径、复制来源与多行说明一致', `r${created.revision}；打开补录 ${autoFill.counter.username} 次`);

        const deleted = await deleteOverHttp('HTTPv2 删除分支', '^/branches/acc-http');
        const deleteRevision = remoteHead(urls.restricted);
        ctx.check(deleteRevision === created.revision + 1, `HTTPv2 删除分支应产生一个修订：r${created.revision} → r${deleteRevision}`);
        ctx.check(deleted.toasts.includes(`已删除：^/branches/acc-http（r${deleteRevision}）`), `HTTPv2 删除成功的提示不符：${deleted.toasts.join('；')}`);
        ctx.check(autoFill.counter.username === deleted.promptsAtConfirm && autoFill.counter.password === deleted.promptsAtConfirm, 'HTTPv2 删除提交不应再次弹出凭据补录，同会话同作用域应命中会话缓存');
        ctx.check(remoteLog(urls.restricted, deleteRevision).length === 1 && remoteLog(urls.restricted, deleteRevision)[0].action === 'D', `HTTPv2 修订 r${deleteRevision} 应只含一条删除：${JSON.stringify(remoteLog(urls.restricted, deleteRevision))}`);
        ctx.check((await records()).length === 0, `HTTPv2 删除后操作记录有残留：${JSON.stringify(await records())}`);
        ctx.step('HTTPv2 上删除分支：命中会话缓存后成功，修订只含该路径的删除', `r${deleteRevision}；打开补录 ${autoFill.counter.username} 次`);
      } finally {
        autoFill.restore();
      }

      /* ---- 补录取消：命令以认证失败结束，没有修订 ---- */
      autoFill = installAutoFill(accounts.rw.user, accounts.rw.pass);
      let cancelFill;
      try {
        await openRemote(urls.restricted, '补录取消');
        const headBeforeCancel = remoteHead(urls.restricted);
        const form = await openForm('^/trunk');
        ctx.check(form.form !== undefined, `补录取消：创建表单没有打开：${form.toasts.join('；')}`);
        const submitted = await submitCreate({ name: 'acc-http-cancel', parent: 'branches', action: 'branch', message: 'cancel me' });
        ctx.check(submitted.dialog !== undefined, `补录取消：确认框没有弹出：${JSON.stringify(submitted)}`);
        // 确认之后把补录改成「在密码框取消」。
        autoFill.restore();
        cancelFill = installAutoFill(accounts.rw.user, undefined);
        // 取消场景必须从无会话缓存开始，否则预注入凭据会直接成功而不再弹窗。
        await ctx.clearSessionCredentials();
        const toastFrom = toastCount();
        await send({ kind: 'confirmBrowserCreate' });
        await ctx.until(() => state().busy === false && toastsSince(toastFrom).length > 0, '补录取消后创建没有收尾', 40000);
        const cancelToasts = toastsSince(toastFrom);
        ctx.check(cancelToasts.some((toast) => /E215004|E170001/.test(toast)), `补录取消时应以认证失败结束并呈现原始错误：${cancelToasts.join('；')}`);
        ctx.check(remoteHead(urls.restricted) === headBeforeCancel, '补录取消后仓库出现了新修订');
        const cancelRecords = await settleLeftovers('补录取消');
        ctx.step('补录框取消时命令以认证失败结束，没有修订', `${cancelToasts.join('；')}；记录=${JSON.stringify(cancelRecords)}`);
      } finally {
        (cancelFill || autoFill).restore();
      }

      /* ---- 只读账号：服务器以权限拒绝时不再弹补录框 ---- */
      // 无缓存环境下扩展在拿到凭据之前无法知道账号没有写权限（首次认证失败
      // 必然先补录一次），所以这里预置只读账号的明文缓存，让每条命令都直接
      // 通过认证：权限拒绝应以单行错误呈现，全程不弹补录框。
      const { createHash } = require('node:crypto');
      const writeCredential = (url, user, pass) => {
        const simpleDir = path.join(ctx.isolatedHome, '.subversion', 'auth', 'svn.simple');
        fs.mkdirSync(simpleDir, { recursive: true });
        const match = /^(https?|svn):\/\/([^:/]+):(\d+)\//.exec(url);
        const realm = `<${match[1]}://${match[2]}:${match[3]}> ${match[1] === 'svn' ? 'SVN Test Matrix' : 'SVN Test'}`;
        const fields = [['svn:realmstring', realm], ['username', user], ['passtype', 'simple'], ['password', pass]];
        const body = fields.map(([key, value]) => `K ${Buffer.byteLength(key)}\n${key}\nV ${Buffer.byteLength(value)}\n${value}\n`).join('') + 'END\n';
        const entry = path.join(simpleDir, createHash('md5').update(realm).digest('hex'));
        fs.writeFileSync(entry, body);
        return entry;
      };
      for (const [label, url] of [['HTTPv2', urls.restricted], ['svn://', urls.restrictedSvn]]) {
        const cacheEntry = writeCredential(url, accounts.ro.user, accounts.ro.pass);
        autoFill = installAutoFill(accounts.ro.user, accounts.ro.pass);
        try {
          await openRemote(url, `只读账号 ${label}`);
          const headBeforeRo = remoteHead(url);
          const form = await openForm('^/trunk');
          ctx.check(form.form !== undefined, `只读账号 ${label}：创建表单没有打开：${form.toasts.join('；')}`);
          const submitted = await submitCreate({ name: 'acc-http-ro', parent: 'branches', action: 'branch', message: 'ro' });
          ctx.check(submitted.dialog !== undefined, `只读账号 ${label}：确认框没有弹出：${JSON.stringify(submitted)}`);
          const toastFrom = toastCount();
          const promptsAtConfirm = autoFill.counter.username;
          await send({ kind: 'confirmBrowserCreate' });
          await ctx.until(() => state().busy === false && toastsSince(toastFrom).length > 0, `只读账号 ${label}：创建没有收尾`, 40000);
          const roToasts = toastsSince(toastFrom);
          ctx.check(roToasts.includes('没有执行该操作的权限。'), `只读账号 ${label}：权限拒绝的提示不符：${roToasts.join('；')}`);
          ctx.check(
            autoFill.counter.username === 0 && autoFill.counter.password === 0,
            `只读账号 ${label}：凭据可用时权限拒绝不应弹补录框（实际用户名框 ${autoFill.counter.username} 次、密码框 ${autoFill.counter.password} 次）`,
          );
          ctx.check(remoteHead(url) === headBeforeRo, `只读账号 ${label}：仓库出现了新修订`);
          ctx.check((await records()).length === 0, `只读账号 ${label}：操作记录有残留：${JSON.stringify(await records())}`);
          ctx.step(`只读账号在 ${label} 下创建被拒绝：提示没有权限、不弹补录框、无修订`, roToasts.join('；'));
        } finally {
          autoFill.restore();
          // 撤掉只读缓存，后续场景回到无缓存环境。
          fs.rmSync(cacheEntry, { force: true });
        }
      }

      /* ---- HTTPv1（旧服务端）：创建与删除一致；基线过期一律归入目标在确认后被修改 ---- */
      autoFill = installAutoFill(accounts.rw.user, accounts.rw.pass);
      try {
        await openRemote(urls.restrictedV1, 'HTTPv1');
        const headBeforeV1 = remoteHead(urls.restrictedV1);
        const createdV1 = await createOverHttp(urls.restrictedV1, 'HTTPv1 创建分支', 'acc-http1', 'branches', 'via http v1');
        ctx.check(createdV1.revision === headBeforeV1 + 1 && createdV1.toasts.includes(`已创建：^/branches/acc-http1（r${createdV1.revision}）`), `HTTPv1 创建分支的结果不符：r${headBeforeV1} → r${createdV1.revision}；${createdV1.toasts.join('；')}`);
        const v1Paths = remoteLog(urls.restrictedV1, createdV1.revision);
        ctx.check(v1Paths.some((item) => item.path === '/branches/acc-http1' && item.action === 'A' && item.copyFromPath === '/trunk'), `HTTPv1 修订 r${createdV1.revision} 的路径或复制来源不符：${JSON.stringify(v1Paths)}`);
        ctx.step('HTTPv1 旧服务端上创建分支的回执与日志一致', `r${createdV1.revision} ${JSON.stringify(v1Paths[0])}`);

        // 删除时子树在确认后被修改：HTTPv1 下只要基线过期就一律 E160024。
        await select('^/branches/acc-http1');
        await send({ kind: 'openBrowserDelete', nodeId: rowByRepoPath('^/branches/acc-http1').id });
        ctx.check(confirmDialog() !== undefined, 'HTTPv1：删除确认框没有弹出');
        const bumpedV1 = ctx.svn(withAuth(['mkdir', '-m', 'modified after confirm (v1)', '--', `${urls.restrictedV1.replace(/\/$/, '')}/branches/acc-http1/sub`]));
        ctx.check(bumpedV1.rc === 0, `HTTPv1：测试侧修改待删子树失败：${bumpedV1.stderr.trim()}`);
        const raceToastFrom = toastCount();
        await send({ kind: 'confirmBrowserDelete' });
        await ctx.until(() => state().busy === false && toastsSince(raceToastFrom).length > 0, 'HTTPv1：被拒的删除没有收尾', 40000);
        const v1RaceToasts = toastsSince(raceToastFrom);
        ctx.check(v1RaceToasts.includes('目标在确认后被修改，请刷新后重试。'), `HTTPv1：基线过期的删除被拒时应归入目标在确认后被修改：${v1RaceToasts.join('；')}`);
        ctx.check(remoteHead(urls.restrictedV1) === createdV1.revision + 1, `HTTPv1：被拒的删除不应再有仓库提交（r${createdV1.revision} 之后只应有测试侧的 1 次 mkdir，实际 r${remoteHead(urls.restrictedV1)}）`);
        ctx.check((await records()).length === 0, `HTTPv1：被拒的删除留下未决记录：${JSON.stringify(await records())}`);
        ctx.step('HTTPv1 下删除时子树在确认后被修改：归入目标在确认后被修改，无额外提交', v1RaceToasts.join('；'));
        await send({ kind: 'cancelBrowserWrite' });
        // 基线过期后重新发起：这一次以新的基线确认，正常删除。
        const deletedV1 = await deleteOverHttp('HTTPv1 删除分支', '^/branches/acc-http1');
        const deleteRevisionV1 = remoteHead(urls.restrictedV1);
        ctx.check(deletedV1.toasts.includes(`已删除：^/branches/acc-http1（r${deleteRevisionV1}）`), `HTTPv1 删除成功的提示不符：${deletedV1.toasts.join('；')}`);
        ctx.step('HTTPv1 旧服务端上删除分支成功，重新发起后以新的基线确认', `r${deleteRevisionV1}`);
      } finally {
        autoFill.restore();
      }

      /* ---- HTTPv2 同名竞争：拒绝码随协议不同，都归入对应提示 ---- */
      autoFill = installAutoFill(accounts.rw.user, accounts.rw.pass);
      try {
        await openRemote(urls.restricted, 'HTTPv2 同名竞争');
        const raceBefore = remoteHead(urls.restricted);
        const form = await openForm('^/trunk');
        const submitted = await submitCreate({ name: 'acc-http-race', parent: 'branches', action: 'branch', message: 'race' });
        ctx.check(submitted.dialog !== undefined, `HTTPv2 同名竞争：确认框没有弹出：${JSON.stringify(submitted)}`);
        const raced = ctx.svn(withAuth(['cp', '-m', 'created by another client', '--', `${urls.restricted.replace(/\/$/, '')}/trunk`, `${urls.restricted.replace(/\/$/, '')}/branches/acc-http-race`]));
        ctx.check(raced.rc === 0, `HTTPv2：测试侧创建同名分支失败：${raced.stderr.trim()}`);
        const toastFrom = toastCount();
        await send({ kind: 'confirmBrowserCreate' });
        await ctx.until(() => state().busy === false && toastsSince(toastFrom).length > 0, 'HTTPv2 同名竞争被拒后没有收尾', 40000);
        const httpRaceToasts = toastsSince(toastFrom);
        const accepted = ['目标已存在。', '目标在确认后被修改，请刷新后重试。', '目标状态已变化，请刷新后重试。'];
        ctx.check(httpRaceToasts.some((toast) => accepted.includes(toast)), `HTTPv2 同名竞争被拒时的提示不符：${httpRaceToasts.join('；')}`);
        ctx.check(remoteHead(urls.restricted) === raceBefore + 1, `HTTPv2 同名竞争被拒后不应再有仓库提交：r${raceBefore} → r${remoteHead(urls.restricted)}`);
        const httpRaceRecords = await settleLeftovers('HTTPv2 同名竞争');
        ctx.step('HTTPv2 上同名竞争被拒：提示归入约定文案、无额外仓库提交', `${httpRaceToasts.join('；')}；记录=${JSON.stringify(httpRaceRecords)}`);
      } finally {
        autoFill.restore();
      }
      // 测试侧创建的同名分支由测试侧清掉，夹具回到原状。
      const cleanup = ctx.svn(withAuth(['delete', '-m', 'cleanup acceptance branch', '--', `${urls.restricted.replace(/\/$/, '')}/branches/acc-http-race`]));
      ctx.check(cleanup.rc === 0, `清理测试侧创建的分支失败：${cleanup.stderr.trim()}`);
    }
  }

  /* ---- 同名竞争：确认后目标被其他客户端创建 ---- */
  // 上面的 HTTP/SVN 场景把面板切到了远端仓库，这里先回到本地夹具仓库。
  await vscode.commands.executeCommand('svnAnywhere.browseRepository', vscode.Uri.file(rootWc));
  await ctx.panel.wait(PANEL, (snapshot) => snapshot.busy === false
    && String(snapshot.hint || '').includes(fixture.repoUrl.replace(/\/$/, ''))
    && (snapshot.lazyTree || {}).rows !== undefined && snapshot.lazyTree.rows.length > 0,
  `浏览面板没有回到本地夹具仓库（提示区：${String((state() || {}).hint || '')}）`, 24000);
  const raceHeadBefore = head();
  opened = await openForm('^/trunk');
  const race = await submitCreate({ name: 'acc-race', parent: 'branches', action: 'branch', message: 'race' });
  ctx.check(race.dialog !== undefined, `同名竞争场景的确认框没有弹出：${JSON.stringify(race)}`);
  const raced = ctx.svn(['cp', '-m', 'created by another client', '--', `${fixture.repoUrl}/trunk`, `${fixture.repoUrl}/branches/acc-race`]);
  ctx.check(raced.rc === 0, `测试侧创建同名分支失败：${raced.stderr.trim()}`);
  const raceFrom = toastCount();
  await send({ kind: 'confirmBrowserCreate' });
  await ctx.until(() => state().busy === false && toastsSince(raceFrom).length > 0, '同名竞争被拒后面板没有收尾（未出现提示）', 24000);
  const raceToasts = toastsSince(raceFrom);
  // file:// 访问下同名竞争以基线过期（E160028）被拒，归入「目标在确认后被修改」；
  // HTTP 下目标已存在是 E160020，归入「目标已存在」。两种都算正确提示。
  const raceAccepted = ['目标已存在。', '目标在确认后被修改，请刷新后重试。'];
  ctx.check(raceToasts.some((toast) => raceAccepted.includes(toast)), `同名竞争被拒时的提示不符：${raceToasts.join('；')}`);
  ctx.check(head() === raceHeadBefore + 1, `同名竞争被拒后不应再有仓库提交：r${raceHeadBefore} → r${head()}（测试侧只提交了 1 次）`);
  const raceRecords = await settleLeftovers('file:// 同名竞争');
  ctx.step('确认后同名目录被其他客户端创建：命令被拒绝、提示目标已存在、无额外仓库提交', `${raceToasts.join('；')}；记录=${JSON.stringify(raceRecords)}`);

  /* ---- 全程无残留操作记录 ---- */
  const leftover = await records();
  ctx.check(leftover.length === 0, `仓库写检查结束时操作记录有残留：${JSON.stringify(leftover)}`);
  ctx.step('仓库写检查结束时操作记录无残留', 'loadAllRecords 为空');
  /* ---- 明确拒绝的结算：被服务器明确拒绝的提交没有产生修订，按未生效结算 ---- */
  // 这项放在最后：它失败时中止本模块，前面的证据（无残留记录）仍然保留。
  ctx.check(
    rejectedButUnsettled.length === 0,
    `被服务器明确拒绝的提交（同名竞争、补录取消）应按未生效结算并解除仓库写限制（实际：${JSON.stringify(rejectedButUnsettled.map((item) => ({ where: item.where, kind: item.record.kind, phase: item.record.phase })))}）`,
  );
};
