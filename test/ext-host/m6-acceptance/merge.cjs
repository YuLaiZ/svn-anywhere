'use strict';
/**
 * 领域检查：合并预览面板在真实宿主中的预览、确认、执行与冲突交接。
 *
 * 面板意图经编程驱动钩子注入，走与真实视图完全相同的入站处理；结论以
 * svn 命令回读的磁盘与属性现状为准。意图 kind、字段 id 与文案都来自源码：
 * - 意图：mergePreview / mergeConfirm / cancelMergeReview / openMergeConflicts
 *   （src/host/panel/protocol.ts 的意图白名单）；
 * - 字段：merge-source / merge-mode / merge-range（src/host/panel/mergeModel.ts）；
 * - 确认按钮文案写死自 src/host/i18n.ts 的 mergePanel.confirmButton（「确认合并」）。
 *
 * 入站消息处理会等待控制器意图完成，所以每次 send 返回时预览、复核与执行
 * 都已结束；只有「复核期间取消」需要不等待地发起确认，再在复核阶段取消。
 *
 * 附加夹具（本模块自建，目录在产物目录的 fixture/merge 下）：
 * - 分支上的四个修订：改同一行（rConflict）、只改一个文本文件（rText）、
 *   新增目录与文件并改目录属性（rMixed）、删除文件（rDelete）；
 * - trunk 上改同一行的修订（rTrunk），与 rConflict 构成文本冲突；
 * - 六份从 trunk 检出的目标副本（冲突、干净、内容已一致、树冲突、阻挡、
 *   取消复核各一份）、一份未合入过的副本与一份目录名含 @ 的目标副本；
 * - 顶替 svn 的包装脚本与挂起/到达/释放标志：把确认后的复核预览停住，
 *   用来核对复核运行期间取消；
 * - 无凭据缓存场景借用 HTTPv2 受限仓库：测试侧以可写账号从其 trunk 复制出
 *   临时分支并在分支上提交一个新修订（收尾删除分支），目标是提交前内容的
 *   trunk 副本。地址与账号经环境变量传入，未提供时该场景登记为跳过。
 */
module.exports = async function (ctx) {
  const fs = require('node:fs');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const { pathToFileURL } = require('node:url');
  const { vscode, fixture } = ctx;
  const PANEL = 'merge';
  const SOURCE_FIELD = 'merge-source';
  const MODE_FIELD = 'merge-mode';
  const RANGE_FIELD = 'merge-range';
  const CONFIRM_BUTTON = '确认合并';
  const send = (intent) => ctx.panel.send(PANEL, intent);
  const open = async (target, message) => {
    await vscode.commands.executeCommand('svnAnywhere.mergePreview', vscode.Uri.file(target));
    await ctx.panel.wait(PANEL, (state) => !!state && state.busy === false && !!state.form, message || `合并面板没有为目标 ${target} 完成加载`);
  };
  const state = () => ctx.panel.state(PANEL);
  const rowsOf = () => (state().table && state().table.rows) || [];
  const rowOf = (name) => rowsOf().find((row) => row.cells.path === name);
  const banners = (level) => (state().banners || []).filter((banner) => banner.level === level);
  const hasBanner = (id) => (state().banners || []).some((banner) => banner.id === id);
  const sectionsOf = (kind) => (state().detail && state().detail.sections || []).filter((section) => section.kind === kind);
  const kvOf = (heading) => {
    const section = sectionsOf('kv').find((item) => item.heading === heading);
    const map = {};
    for (const entry of (section && section.entries) || []) {
      map[entry.label] = entry.value;
    }
    return map;
  };
  const paragraphsOf = (heading) => {
    const section = sectionsOf('text').find((item) => item.heading === heading);
    return (section && section.paragraphs) || [];
  };
  const actionIds = () => sectionsOf('actions').flatMap((section) => section.actions.map((action) => action.id));
  const assertNoErrorBanner = (where) => {
    const errors = banners('error').map((banner) => banner.detail);
    ctx.check(errors.length === 0, `${where}出现错误横幅：${errors.join('；')}`);
  };
  const fill = async (source, mode, range) => {
    await send({ kind: 'syncInput', fieldId: SOURCE_FIELD, value: source });
    await send({ kind: 'syncInput', fieldId: MODE_FIELD, value: mode });
    if (range !== undefined) {
      await send({ kind: 'syncInput', fieldId: RANGE_FIELD, value: range });
    }
  };
  const footer = () => state().footer || {};
  const primaryDisabledReason = () => (footer().primary && footer().primary.disabledReason) || '';
  const previewDisabledReason = () => {
    const button = (footer().secondary || []).find((item) => item.id === 'mergePreview');
    return button ? button.disabledReason || '' : '(没有预览按钮)';
  };

  /* ------------------------------ svn 回读封装 ------------------------------ */

  /**
   * 提交并返回新修订号（提交后读仓库 HEAD；目录目标自身的 last-changed
   * 不随子节点内容变化，已删除的文件读不到 info，都不能用来取修订号）。
   * 提交前先把副本更新到最新：工作副本是混合修订的，上一轮只提交了子
   * 节点的目录自身仍停在旧修订，直接再提交会被服务器以目录过期拒绝。
   */
  const commit = (wc, targets, message) => {
    ctx.check(ctx.svn(['update', '--quiet', '--accept', 'postpone', '--', '.'], { cwd: wc }).rc === 0, `${wc} 提交前更新失败`);
    const out = ctx.svn(['commit', '--quiet', '-m', message, '--', ...targets], { cwd: wc });
    ctx.check(out.rc === 0, `提交「${message}」失败：rc=${out.rc} stderr=${out.stderr.trim()}`);
    const head = ctx.svn(['info', '--show-item', 'revision', '--', fixture.repoUrl]);
    ctx.check(head.rc === 0, `读取仓库修订失败：${head.stderr.trim()}`);
    return Number(head.stdout.trim());
  };
  const propget = (wc, name, target) => ctx.svn(['propget', name, '--', target], { cwd: wc }).stdout.replace(/^[^:]*: /, '').trim();
  /** 合并记录的递归原文（与面板结果区同一口径：`propget -R` 的文本，带「路径 - 值」前缀）。 */
  const mergeinfoText = (wc) => ctx.svn(['propget', 'svn:mergeinfo', '-R', '--', '.'], { cwd: wc }).stdout.trim();
  const checkout = (url, dir) => {
    const out = ctx.svn(['checkout', '--quiet', '--', url, dir]);
    ctx.check(out.rc === 0, `检出 ${dir} 失败：rc=${out.rc} stderr=${out.stderr.trim()}`);
  };
  /** 工作副本状态签名：逐条目的路径与状态（去掉 XML 属性顺序漂移的影响）。 */
  const statusSignature = (wc) => {
    const xml = ctx.svn(['status', '--xml', '--ignore-externals', '--', '.'], { cwd: wc }).stdout;
    const items = [];
    const entryPattern = /<entry\s+path="([^"]*)">([\s\S]*?)<\/entry>/g;
    let match;
    while ((match = entryPattern.exec(xml)) !== null) {
      const statuses = [...match[2].matchAll(/<wc-status\s+([^>]*)>/g)]
        .map((item) => item[1].split(/\s+/).filter((pair) => /^(item|props|tree-conflicted)=/.test(pair)).sort().join(' '))
        .join('|');
      items.push(`${match[1]} ${statuses}`);
    }
    return items.sort().join('\n');
  };
  const contentSignature = (dir) => {
    const parts = [];
    const walk = (current, rel) => {
      for (const name of fs.readdirSync(current).sort()) {
        if (name === '.svn') {
          continue;
        }
        const full = path.join(current, name);
        const childRel = rel === '' ? name : `${rel}/${name}`;
        if (fs.statSync(full).isDirectory()) {
          walk(full, childRel);
        } else {
          parts.push(`${childRel}\u0000${fs.readFileSync(full, 'utf8')}`);
        }
      }
    };
    walk(dir, '');
    return parts.join('\u0001');
  };
  const assertNoRecords = (where) => {
    return ctx.registry.loadAllRecords().then((records) => {
      ctx.check(
        Array.isArray(records) && records.length === 0,
        `${where}操作记录有残留：${JSON.stringify((records || []).map((record) => ({ kind: record.kind, phase: record.phase })))}`,
      );
    });
  };

  /* ------------------------------ 附加夹具 ------------------------------ */

  const root = path.join(ctx.scratch, 'merge');
  fs.mkdirSync(root, { recursive: true });
  const branchWc = fixture.branch;
  const trunkWc = fixture.trunkB;
  const devUrl = `${fixture.repoUrl}/branches/${fixture.branchName}`;

  // 分支副本与 trunk 副本更新到最新，修订号在模块内动态读取（不假设其他
  // 领域是否已在仓库里提交过）。
  for (const wc of [branchWc, trunkWc]) {
    ctx.check(ctx.svn(['update', '--quiet', '--accept', 'postpone', '--', '.'], { cwd: wc }).rc === 0, `${wc} 更新失败`);
  }

  fs.writeFileSync(path.join(branchWc, 'keep.txt'), 'branch\n');
  const rConflict = commit(branchWc, ['keep.txt'], 'acceptance merge: edit same line on branch');
  fs.writeFileSync(path.join(branchWc, '中文 目录', 'n.txt'), 'nested\nfrom-branch\n');
  const rText = commit(branchWc, ['中文 目录'], 'acceptance merge: text only');
  fs.mkdirSync(path.join(branchWc, 'extra'), { recursive: true });
  fs.writeFileSync(path.join(branchWc, 'extra', 'u.txt'), 'unrelated\n');
  ctx.check(ctx.svn(['add', '--', 'extra'], { cwd: branchWc }).rc === 0, '分支上新增 extra 失败');
  ctx.check(ctx.svn(['propset', 'p-merge', 'from-branch', '--', '中文 目录'], { cwd: branchWc }).rc === 0, '分支上设置目录属性失败');
  const rMixed = commit(branchWc, ['extra', '中文 目录'], 'acceptance merge: mixed revision');
  ctx.check(ctx.svn(['delete', '--', 'del.txt'], { cwd: branchWc }).rc === 0, '分支上删除 del.txt 失败');
  const rDelete = commit(branchWc, ['del.txt'], 'acceptance merge: delete file');
  ctx.check(
    rText === rConflict + 1 && rMixed === rText + 1 && rDelete === rMixed + 1,
    `分支修订号不连续：rConflict=${rConflict} rText=${rText} rMixed=${rMixed} rDelete=${rDelete}`,
  );

  fs.writeFileSync(path.join(trunkWc, 'keep.txt'), 'trunk\n');
  const rTrunk = commit(trunkWc, ['keep.txt'], 'acceptance merge: edit same line on trunk');
  ctx.check(rTrunk === rDelete + 1, `trunk 修订号不符：rTrunk=${rTrunk} rDelete=${rDelete}`);

  // 分支创建修订：分支历史里最早的修订（到复制点为止）。
  const branchLog = ctx.svn(['log', '--xml', '-q', '--stop-on-copy', '--', devUrl]).stdout;
  const branchRevisions = [...branchLog.matchAll(/<logentry\s+revision="(\d+)"/g)].map((item) => Number(item[1]));
  const branchCreated = Math.min(...branchRevisions);
  // 来源 peg：面板用 `svn info <来源 URL>@` 读到的修订固定，即仓库当前修订。
  const peg = Number(ctx.svn(['info', '--show-item', 'revision', '--', devUrl]).stdout.trim());
  ctx.check(peg === rTrunk, `仓库当前修订与 trunk 最后提交不符：peg=${peg} rTrunk=${rTrunk}`);

  const target = path.join(root, 'wc-target');
  const targetClean = path.join(root, 'wc-clean');
  const targetText = path.join(root, 'wc-text');
  const targetTree = path.join(root, 'wc-tree');
  const targetAt = path.join(root, 'tg@1');
  for (const dir of [target, targetClean, targetText, targetTree, targetAt]) {
    checkout(`${fixture.repoUrl}/trunk`, dir);
  }
  ctx.step(
    '合并夹具就绪（分支四个修订、trunk 同行修订、五份目标副本）',
    `分支创建 r${branchCreated}，冲突 r${rConflict}/r${rTrunk}，文本 r${rText}，混合 r${rMixed}，删除 r${rDelete}，来源 peg r${peg}`,
  );

  /* ---- 自动合并预览：来源 peg、段范围、预计路径与冲突 ---- */
  await open(target);
  const statusBefore = statusSignature(target);
  const contentBefore = contentSignature(target);
  await fill(`^/branches/${fixture.branchName}`, 'auto');
  ctx.check(previewDisabledReason() === '', `自动合并的预览按钮被禁用：${previewDisabledReason()}`);
  await send({ kind: 'mergePreview' });
  assertNoErrorBanner('自动合并预览');
  const autoParams = kvOf('合并参数');
  ctx.check(autoParams['来源'] === devUrl, `合并参数的来源不是分支 URL：${JSON.stringify(autoParams)}`);
  ctx.check(autoParams['来源 peg'] === `r${peg}`, `来源 peg 不是分支最新修订：${JSON.stringify(autoParams)}`);
  ctx.check(autoParams['方式与范围'] === '自动合并', `方式不是自动合并：${JSON.stringify(autoParams)}`);
  const autoNotes = paragraphsOf('预览说明').join('\n');
  ctx.check(
    autoNotes.includes(`正向合并 r${branchCreated}–r${peg} → .`),
    `预览说明没有给出段范围：${JSON.stringify(paragraphsOf('预览说明'))}`,
  );
  ctx.check(autoNotes.includes('文本冲突 1'), `预览说明没有给出冲突汇总：${autoNotes}`);
  const autoKeep = rowOf('keep.txt');
  ctx.check(autoKeep !== undefined && autoKeep.cells.content === 'C', `keep.txt 没有标为冲突：${JSON.stringify(rowsOf().map((row) => row.cells))}`);
  const autoDelete = rowOf('del.txt');
  ctx.check(autoDelete !== undefined && autoDelete.cells.content === 'D', `del.txt 没有标为删除：${JSON.stringify(rowsOf().map((row) => row.cells))}`);
  const autoAdded = rowOf('extra/u.txt');
  ctx.check(autoAdded !== undefined && autoAdded.cells.content === 'A', `extra/u.txt 没有标为新增：${JSON.stringify(rowsOf().map((row) => row.cells))}`);
  const autoProp = rowOf('中文 目录');
  ctx.check(
    autoProp !== undefined && autoProp.cells.properties === 'U' && autoProp.cells.content === '（仅属性）',
    `中文 目录的属性变更没有解析出来：${JSON.stringify(autoProp)}`,
  );
  ctx.check(
    rowsOf().every((row) => !row.cells.path.startsWith('/') && row.cells.path.indexOf(target) === -1),
    `预览路径不是相对目标目录：${JSON.stringify(rowsOf().map((row) => row.cells.path))}`,
  );
  // 页脚的变更数等于预计变更表格的行数，冲突数取汇总段。
  const autoRowPaths = rowsOf().map((row) => `${row.cells.path}[${row.cells.content === '（仅属性）' ? '' : row.cells.content}${row.cells.properties}]`).join('、');
  ctx.check(
    footer().summary === `预计变更 ${rowsOf().length} 处，预计冲突 1 处`,
    `页脚摘要与表格、汇总不符：${footer().summary}；行=${autoRowPaths}`,
  );
  ctx.step('自动合并预览给出 peg、段范围、预计路径与冲突', `${footer().summary}；行=${autoRowPaths}；${paragraphsOf('预览说明').join(' / ')}`);
  ctx.check(statusSignature(target) === statusBefore, '自动合并预览后工作副本状态发生变化');
  ctx.check(contentSignature(target) === contentBefore, '自动合并预览后文件内容发生变化');
  ctx.step('自动合并预览不改动工作副本（状态与内容前后一致）');

  /* ---- 起止值相同按无效范围拒绝 ---- */
  await fill(`^/branches/${fixture.branchName}`, 'range', `${rMixed}:${rMixed}`);
  const rangeField = state().form.fields.find((field) => field.id === RANGE_FIELD);
  ctx.check(rangeField !== undefined && rangeField.error === '起始值与结束值相同，没有可合并的修订', `起止相同没有给出字段错误：${JSON.stringify(rangeField)}`);
  ctx.check(previewDisabledReason() === '范围或修订号输入无效', `起止相同时预览按钮没有按无效范围禁用：${previewDisabledReason()}`);
  ctx.step('范围的起止值相同时按无效范围拒绝', rangeField.error);

  /* ---- 指定范围预览：段头是实际采用的端点，不含起始修订 ---- */
  await fill(`^/branches/${fixture.branchName}`, 'range', `${rConflict}:${rMixed}`);
  // 参数已偏离上一次预览固定的参数：重新预览之前旧预览保持失效。
  ctx.check(hasBanner('stale') === true, '参数偏离后重新预览之前没有出现失效横幅');
  await send({ kind: 'mergePreview' });
  ctx.check(hasBanner('stale') === false, '重新预览后失效横幅没有清除');
  assertNoErrorBanner('范围预览');
  const rangeParams = kvOf('合并参数');
  ctx.check(rangeParams['方式与范围'] === `指定范围 ${rConflict}:${rMixed}`, `方式与范围不符：${JSON.stringify(rangeParams)}`);
  const rangeNotes = paragraphsOf('预览说明').join('\n');
  ctx.check(rangeNotes.includes(`正向合并 r${rConflict + 1}–r${rMixed} → .`), `范围预览的段范围不是实际端点：${JSON.stringify(paragraphsOf('预览说明'))}`);
  ctx.check(rowOf('keep.txt') === undefined, `范围预览不应包含起始修订对 keep.txt 的修改：${JSON.stringify(rowsOf().map((row) => row.cells))}`);
  ctx.check(rowOf('extra/u.txt') !== undefined && rowOf('中文 目录/n.txt') !== undefined, `范围预览缺少 r${rText}–r${rMixed} 的变更：${JSON.stringify(rowsOf().map((row) => row.cells))}`);
  ctx.check(rowOf('del.txt') === undefined, `范围预览不应包含范围之外的 r${rDelete}：${JSON.stringify(rowsOf().map((row) => row.cells))}`);
  ctx.step('指定范围预览的段头取实际端点且不含起始修订', rangeNotes.split('\n')[0]);

  /* ---- 参数变化后旧预览失效，确认按钮禁用 ---- */
  ctx.check(primaryDisabledReason() === '', `有效预览之后确认按钮不应禁用：${primaryDisabledReason()}`);
  await send({ kind: 'syncInput', fieldId: RANGE_FIELD, value: `${rConflict}:${rText}` });
  ctx.check(hasBanner('stale') === true, '范围变化后没有出现「预览已失效」横幅');
  ctx.check(primaryDisabledReason() === '目标、来源或范围已变化，请重新预览', `范围变化后确认按钮的禁用原因不符：${primaryDisabledReason()}`);
  await send({ kind: 'syncInput', fieldId: RANGE_FIELD, value: `${rConflict}:${rMixed}` });
  ctx.check(hasBanner('stale') === true, '改回原输入不应解除失效（必须重新预览）');
  ctx.step('参数变化后旧确认失效，改回原输入也不解除', primaryDisabledReason());

  /* ---- 树冲突：本地修改后分支删除同一文件 ---- */
  fs.appendFileSync(path.join(targetTree, 'del.txt'), 'local edit\n');
  await open(targetTree);
  await fill(`^/branches/${fixture.branchName}`, 'revision', String(rDelete));
  await send({ kind: 'mergePreview' });
  assertNoErrorBanner('树冲突预览');
  // SVN 对这一行输出的是第四列 C、第一列为空；面板按第四列标出树冲突，
  // 内容列留空（第一列为空的另一种行——只有属性变更——才标注「仅属性」）。
  const treeRow = rowOf('del.txt');
  ctx.check(
    treeRow !== undefined && treeRow.cells.tree === '是' && treeRow.cells.content === '',
    `del.txt 没有标为树冲突，或内容列被误标为仅属性：${JSON.stringify(rowsOf().map((row) => row.cells))}`,
  );
  ctx.check(paragraphsOf('预览说明').join('\n').includes('树冲突 1'), `预览说明没有统计树冲突：${JSON.stringify(paragraphsOf('预览说明'))}`);
  ctx.step('本地修改后分支删除同一文件的预览标为树冲突', footer().summary);

  /* ---- 复核结果与原预览不一致：不执行，展示新预览 ---- */
  // 先预览一个可干净合入的文本修订，再在模态确认的瞬间改写目标里的同一
  // 文件：复核重跑的预览变成冲突，与原预览结构不一致。
  fs.copyFileSync(path.join(branchWc, '中文 目录', 'n.txt'), path.join(targetClean, 'acceptance-n.txt.bak'));
  await open(targetClean);
  await fill(`^/branches/${fixture.branchName}`, 'revision', String(rText));
  await send({ kind: 'mergePreview' });
  assertNoErrorBanner('复核不一致场景的首次预览');
  const cleanTextRow = rowOf('中文 目录/n.txt');
  ctx.check(cleanTextRow !== undefined && cleanTextRow.cells.content === 'U', `首次预览没有把 n.txt 列为更新：${JSON.stringify(rowsOf().map((row) => row.cells))}`);

  ctx.window.clear();
  ctx.window.enqueue((call) => {
    const message = String(call.args[0]);
    ctx.check(
      message.includes(devUrl) && message.includes(targetClean) && message.includes(`单修订 r${rText}`),
      `确认框正文缺少来源、目标或方式：${JSON.stringify(message)}`,
    );
    fs.writeFileSync(path.join(targetClean, '中文 目录', 'n.txt'), 'local edit\n');
    return { item: CONFIRM_BUTTON };
  });
  await send({ kind: 'mergeConfirm' });
  ctx.check(state().busy === false, '复核不一致后面板仍处于忙碌');
  const mismatchNotice = (state().banners || []).filter((banner) => banner.id === 'notice').map((banner) => banner.title).join('\n');
  ctx.check(mismatchNotice.includes('复核结果与原预览不一致'), `复核不一致没有提示：${mismatchNotice}`);
  const mismatchRow = rowOf('中文 目录/n.txt');
  ctx.check(mismatchRow !== undefined && mismatchRow.cells.content === 'C', `复核不一致后没有展示新预览（n.txt 应为冲突）：${JSON.stringify(rowsOf().map((row) => row.cells))}`);
  ctx.check(hasBanner('stale') === false, '复核不一致后展示的新预览不应是失效状态');
  ctx.check(fs.readFileSync(path.join(targetClean, '中文 目录', 'n.txt'), 'utf8') === 'local edit\n', '复核不一致后仍然发出了合并');
  ctx.check(propget(targetClean, 'svn:mergeinfo', '.') === '', '复核不一致后仍然写入了合并记录');
  await assertNoRecords('复核不一致后');
  ctx.check(state().writeLocked !== true, '复核不一致后同副本的写入口没有恢复');
  ctx.check(previewDisabledReason() === '', '复核不一致后同副本不能重新预览');
  ctx.step('复核结果与预览不一致时不执行，展示新预览并要求重新确认', `${mismatchNotice}；交互=${ctx.window.describe().join('；')}`);
  fs.unlinkSync(path.join(targetClean, 'acceptance-n.txt.bak'));
  ctx.check(ctx.svn(['revert', '--', '中文 目录/n.txt'], { cwd: targetClean }).rc === 0, '还原 n.txt 失败');

  /* ---- 单修订：可干净合入的修订，核对变更与合并记录 ---- */
  await fill(`^/branches/${fixture.branchName}`, 'revision', String(rMixed));
  await send({ kind: 'mergePreview' });
  assertNoErrorBanner('单修订预览');
  ctx.check(rowOf('extra/u.txt') !== undefined && rowOf('中文 目录') !== undefined, `单修订预览缺少新增文件与属性变更：${JSON.stringify(rowsOf().map((row) => row.cells))}`);
  ctx.step('可干净合入的单修订预览列出新增文件与属性变更', footer().summary);
  ctx.window.clear();
  ctx.window.enqueue({ item: CONFIRM_BUTTON });
  await send({ kind: 'mergeConfirm' });
  ctx.check(state().busy === false, '合并执行后面板仍处于忙碌');
  assertNoErrorBanner('单修订执行');
  const cleanResult = kvOf('合并结果（以回读为准）');
  const cleanMergeinfo = propget(targetClean, 'svn:mergeinfo', '.');
  const cleanMergeinfoText = mergeinfoText(targetClean);
  ctx.check(fs.readFileSync(path.join(targetClean, 'extra', 'u.txt'), 'utf8') === 'unrelated\n', '合并后 extra/u.txt 不存在或内容不符');
  ctx.check(propget(targetClean, 'p-merge', '中文 目录') === 'from-branch', '合并后目录属性没有写入');
  ctx.check(cleanMergeinfo === `/branches/${fixture.branchName}:${rMixed}`, `合并记录不符：${JSON.stringify(cleanMergeinfo)}`);
  ctx.check(cleanMergeinfoText.includes(`/branches/${fixture.branchName}:${rMixed}`), `合并记录的递归原文不符：${JSON.stringify(cleanMergeinfoText)}`);
  ctx.check(cleanResult['实际冲突数'] === '0' && cleanResult['实际 svn:mergeinfo'] === cleanMergeinfoText, `结果区与回读不一致：${JSON.stringify(cleanResult)}；回读=${JSON.stringify(cleanMergeinfoText)}`);
  ctx.check(cleanResult['实际执行段'] === `正向合并 r${rMixed} → .`, `结果区的实际段不符：${JSON.stringify(cleanResult)}`);
  ctx.step('单修订确认后执行，变更与合并记录与回读一致', JSON.stringify(cleanResult));

  /* ---- 预览看不到的阻挡：新增目录下的文件被未纳管文件挡住 ---- */
  // 源新增 extra/u.txt，目标里预先放好未纳管的 extra 目录与同名文件。
  // svn --dry-run 对这种阻挡仍输出 A，实际执行才报告跳过；被挡住的未纳管
  // 文件不能被覆盖，跳过行必须出现在实际输出的原始文本里。
  const targetObstruct = path.join(root, 'wc-obstruct');
  checkout(`${fixture.repoUrl}/trunk`, targetObstruct);
  fs.mkdirSync(path.join(targetObstruct, 'extra'), { recursive: true });
  fs.writeFileSync(path.join(targetObstruct, 'extra', 'u.txt'), 'keep me\n');
  await open(targetObstruct);
  await fill(`^/branches/${fixture.branchName}`, 'revision', String(rMixed));
  await send({ kind: 'mergePreview' });
  assertNoErrorBanner('阻挡场景的预览');
  const obstructPreview = rowOf('extra/u.txt');
  ctx.check(obstructPreview !== undefined && obstructPreview.cells.content === 'A', `预览对被未纳管文件阻挡的路径没有按 svn 的 dry-run 输出列为新增：${JSON.stringify(rowsOf().map((row) => row.cells))}`);
  ctx.window.clear();
  ctx.window.enqueue({ item: CONFIRM_BUTTON });
  await send({ kind: 'mergeConfirm' });
  assertNoErrorBanner('阻挡场景的合并执行');
  ctx.check(fs.readFileSync(path.join(targetObstruct, 'extra', 'u.txt'), 'utf8') === 'keep me\n', '合并覆盖了挡路的未纳管文件');
  const obstructRaw = sectionsOf('pre').map((section) => section.text).join('\n');
  ctx.check(obstructRaw.includes(`Skipped 'extra/u.txt' -- obstructed by unversioned node`), `实际输出的跳过行没有出现在结果区：${obstructRaw}`);
  // 预览看不到的跳过必须在结果区醒目列出，不能只留在原始输出里。
  const obstructResult = kvOf('合并结果（以回读为准）');
  ctx.check(obstructResult['跳过路径'] === `跳过：extra/u.txt（被未纳管节点阻挡）`, `结果区没有列出实际被跳过的路径：${JSON.stringify(obstructResult)}`);
  ctx.check(kvOf('合并结果（以回读为准）')['实际冲突数'] === '0', `阻挡场景的冲突数不符：${JSON.stringify(obstructResult)}`);
  const obstructStatus = statusSignature(targetObstruct);
  ctx.check(obstructStatus.includes('extra/u.txt') && obstructStatus.includes('unversioned'), `被挡住的文件应仍是未纳管：${obstructStatus}`);
  await assertNoRecords('阻挡场景的合并后');
  ctx.step('新增目录下的文件被未纳管文件挡住时预览不报告跳过，执行后结果区列出跳过路径且不覆盖该文件', `${obstructResult['跳过路径']}；${footer().summary}`);

  /* ---- 反向范围合并：已合入的修订被撤销 ---- */
  // 面板此刻停留在上一个场景的目标上：先切回已合入 rMixed 的副本。
  await open(targetClean);
  ctx.check(String(state().targetLabel).includes('wc-clean'), `反向合并的目标不是 wc-clean：${state().targetLabel}`);
  await fill(`^/branches/${fixture.branchName}`, 'range', `${rMixed}:${rMixed - 1}`);
  await send({ kind: 'mergePreview' });
  assertNoErrorBanner('反向预览');
  const reverseParams = kvOf('合并参数');
  ctx.check(reverseParams['方向'] === '反向（撤销已合入的变更）', `反向预览没有标明方向：${JSON.stringify(reverseParams)}`);
  ctx.check(reverseParams['方式与范围'].includes('反向'), `方式文案没有标明反向：${JSON.stringify(reverseParams)}`);
  const reverseNotes = paragraphsOf('预览说明').join('\n');
  const reverseRaw = sectionsOf('pre').map((section) => section.text).join('\n');
  // 反向 -r N:N-1 实际只涉及 rN，段头是单修订形态。
  ctx.check(reverseNotes.includes(`反向（撤销已合入的变更）合并 r${rMixed} → .`), `反向预览的段头不符：${JSON.stringify(paragraphsOf('预览说明'))}；原始输出=${JSON.stringify(reverseRaw)}`);
  // 交叉核对：面板预览之后立刻用同一组参数在测试侧执行 dry-run，输出必须与面板一致。
  const referenceDryRun = ctx.svn(['merge', '--dry-run', '--non-interactive', '-r', `${rMixed}:${rMixed - 1}`, '--', `${devUrl}@${peg}`, '.'], { cwd: targetClean });
  ctx.check(
    referenceDryRun.rc === 0 && referenceDryRun.stdout.trim() === reverseRaw.split('[stdout]\n')[1].trim(),
    `面板预览与同参数的对照 dry-run 输出不一致：面板=${JSON.stringify(reverseRaw)}；对照=${JSON.stringify(referenceDryRun.stdout)} stderr=${JSON.stringify(referenceDryRun.stderr)}`,
  );
  // svn 对反向删除的目录输出一行 D（目录本身），不逐个列出其中的文件。
  const reverseRow = rowOf('extra');
  ctx.check(reverseRow !== undefined && reverseRow.cells.content === 'D' && reverseRow.cells.tree === '', `反向预览没有把已合入的新增目录标为删除：${JSON.stringify(rowsOf().map((row) => row.cells))}；原始输出=${JSON.stringify(reverseRaw)}`);
  ctx.step('已合入的副本反向范围预览标明方向与范围，与同参数的 svn 预览一致', `${reverseNotes.split('\n')[0]}；${reverseRaw.split('[stdout]\n')[1].trim().replace(/\n/g, ' / ')}`);
  ctx.window.clear();
  ctx.window.enqueue({ item: CONFIRM_BUTTON });
  await send({ kind: 'mergeConfirm' });
  assertNoErrorBanner('反向合并执行');
  ctx.check(!fs.existsSync(path.join(targetClean, 'extra', 'u.txt')), '反向合并后 extra/u.txt 仍然存在');
  const afterReverse = propget(targetClean, 'svn:mergeinfo', '.');
  ctx.check(afterReverse !== cleanMergeinfo, `反向合并后合并记录没有变化：${JSON.stringify(afterReverse)}`);
  ctx.step('反向范围合并撤销已合入的修订并改变合并记录', `合并记录 ${JSON.stringify(cleanMergeinfo)} → ${JSON.stringify(afterReverse)}`);

  // 尚未合入过的副本：反向预览说明没有可撤销的变更。
  const targetReverse = path.join(root, 'wc-reverse');
  checkout(`${fixture.repoUrl}/trunk`, targetReverse);
  await open(targetReverse);
  await fill(`^/branches/${fixture.branchName}`, 'range', `${rMixed}:${rMixed - 1}`);
  await send({ kind: 'mergePreview' });
  assertNoErrorBanner('未合入副本的反向预览');
  ctx.check(rowsOf().length === 0, `未合入过的副本反向预览不应有变更行：${JSON.stringify(rowsOf())}`);
  ctx.check(paragraphsOf('预览说明').join('\n').includes('没有可撤销的变更。'), `未合入过的副本没有说明无可撤销变更：${JSON.stringify(paragraphsOf('预览说明'))}`);
  ctx.step('尚未合入过的副本反向预览说明没有可撤销的变更', footer().summary);

  /* ---- 单修订：内容已一致，预览不列文件变更但执行写入合并记录 ---- */
  fs.copyFileSync(path.join(branchWc, '中文 目录', 'n.txt'), path.join(targetText, '中文 目录', 'n.txt'));
  await open(targetText);
  await fill(`^/branches/${fixture.branchName}`, 'revision', String(rText));
  await send({ kind: 'mergePreview' });
  assertNoErrorBanner('内容已一致的预览');
  ctx.check(rowsOf().length === 0, `内容已一致时预览不应列出路径行：${JSON.stringify(rowsOf().map((row) => row.cells))}`);
  const consistentNotes = paragraphsOf('预览说明').join('\n');
  ctx.check(consistentNotes.includes('预览未列出文件变更，合并可能更新合并记录'), `内容已一致的预览没有给出合并记录提示：${JSON.stringify(paragraphsOf('预览说明'))}`);
  ctx.check(primaryDisabledReason() === '', `内容已一致的预览之后不应禁用确认：${primaryDisabledReason()}`);
  ctx.window.clear();
  ctx.window.enqueue({ item: CONFIRM_BUTTON });
  await send({ kind: 'mergeConfirm' });
  assertNoErrorBanner('内容已一致的合并执行');
  const textMergeinfo = propget(targetText, 'svn:mergeinfo', '.');
  ctx.check(textMergeinfo === `/branches/${fixture.branchName}:${rText}`, `内容已一致的合并没有写入合并记录：${JSON.stringify(textMergeinfo)}`);
  ctx.check(fs.readFileSync(path.join(targetText, '中文 目录', 'n.txt'), 'utf8') === 'nested\nfrom-branch\n', '合并改动了内容已一致的文件');
  ctx.step('内容已一致的修订预览不列文件变更，执行后写入合并记录', `${consistentNotes}；合并记录=${JSON.stringify(textMergeinfo)}`);

  /* ---- 复核运行期间取消：合并没有发出，预览保持原状，写入口恢复 ---- */
  // 用包装脚本顶替 svn：仅当挂起标志存在时，把 merge --dry-run 停在释放
  // 标志上（其余子命令原样透传）。预览先于挂起标志执行，确认后的复核
  // 预览被停住，此时取消复核；随后撤掉标志再确认一次，验证写入口恢复。
  const targetCancel = path.join(root, 'wc-cancel');
  checkout(`${fixture.repoUrl}/trunk`, targetCancel);
  const hold = path.join(root, 'review-hold');
  const reached = path.join(root, 'review-reached');
  const release = path.join(root, 'review-release');
  const wrapper = path.join(root, 'svn-hold-review.sh');
  fs.writeFileSync(wrapper, [
    '#!/bin/sh',
    `if [ -f "${hold}" ] && [ "$1" = merge ]; then`,
    '  for arg in "$@"; do',
    '    if [ "$arg" = --dry-run ]; then',
    `      : > "${reached}"`,
    '      n=0',
    `      while [ ! -f "${release}" ] && [ "$n" -lt 300 ]; do sleep 0.1; n=$((n + 1)); done`,
    '      break',
    '    fi',
    '  done',
    'fi',
    'exec svn "$@"',
    '',
  ].join('\n'), { mode: 0o755 });
  const configuration = vscode.workspace.getConfiguration();
  ctx.check(configuration.get('svnPath', '') === '', `验收开始前 svnPath 已被配置为 ${configuration.get('svnPath')}，无法安装包装脚本`);
  await open(targetCancel);
  await fill(`^/branches/${fixture.branchName}`, 'revision', String(rMixed));
  await send({ kind: 'mergePreview' });
  assertNoErrorBanner('取消场景的预览');
  const cancelPreviewRows = JSON.stringify(rowsOf().map((row) => row.cells));
  fs.writeFileSync(hold, '');
  await configuration.update('svnAnywhere.svnPath', wrapper, vscode.ConfigurationTarget.Global);
  try {
    ctx.window.clear();
    ctx.window.enqueue({ item: CONFIRM_BUTTON });
    const confirming = send({ kind: 'mergeConfirm' });
    confirming.catch(() => { /* 取消后的结算错误由断言核对 */ });
    await ctx.until(() => fs.existsSync(reached), '复核预览没有被停在挂起点上');
    ctx.check(
      state().busy === true && (footer().secondary || []).some((item) => item.id === 'cancelMergeReview'),
      `复核在途时面板没有进入复核阶段：${JSON.stringify({ busy: state().busy, summary: footer().summary })}`,
    );
    ctx.check(footer().summary === '正在复核合并（重跑预览比较）…', `复核阶段的页脚摘要不符：${footer().summary}`);
    ctx.step('确认后复核预览在途，面板处于可取消的复核阶段', footer().summary);
    await send({ kind: 'cancelMergeReview' });
    await confirming;
  } finally {
    fs.writeFileSync(release, '');
    fs.rmSync(hold, { force: true });
    await configuration.update('svnAnywhere.svnPath', '', vscode.ConfigurationTarget.Global);
  }
  ctx.check(state().busy === false, '取消复核后面板仍处于忙碌');
  const cancelNotice = (state().banners || []).filter((banner) => banner.id === 'notice').map((banner) => banner.title).join('\n');
  ctx.check(cancelNotice.includes('已取消复核，合并未执行'), `取消复核没有提示：${cancelNotice}`);
  assertNoErrorBanner('取消复核后');
  ctx.check(JSON.stringify(rowsOf().map((row) => row.cells)) === cancelPreviewRows, '取消复核后预览没有保持原状');
  ctx.check(hasBanner('stale') === false, '取消复核后预览不应失效');
  ctx.check(!fs.existsSync(path.join(targetCancel, 'extra', 'u.txt')), '取消复核后仍然发出了合并');
  ctx.check(propget(targetCancel, 'svn:mergeinfo', '.') === '', '取消复核后仍然写入了合并记录');
  await assertNoRecords('取消复核后');
  ctx.check(state().writeLocked !== true, '取消复核后同副本的写入口没有恢复');
  ctx.check(primaryDisabledReason() === '', `取消复核后不能重新确认：${primaryDisabledReason()}`);
  ctx.step('复核运行期间取消后合并没有发出，预览保持原状，写入口恢复', `${cancelNotice}；交互=${ctx.window.describe().join('；')}`);

  // 撤掉挂起标志后再确认一次：同一预览可直接确认并执行。
  ctx.window.clear();
  ctx.window.enqueue({ item: CONFIRM_BUTTON });
  await send({ kind: 'mergeConfirm' });
  assertNoErrorBanner('取消后再次确认执行');
  ctx.check(fs.readFileSync(path.join(targetCancel, 'extra', 'u.txt'), 'utf8') === 'unrelated\n', '取消后再次确认没有执行合并');
  ctx.check(propget(targetCancel, 'svn:mergeinfo', '.') === `/branches/${fixture.branchName}:${rMixed}`, '取消后再次确认的合并记录不符');
  await assertNoRecords('取消后再次确认执行');
  ctx.step('取消复核后同一预览可再次确认并执行', footer().summary);

  /* ---- 文本冲突：预览只显示预计冲突，确认后执行并交给冲突面板 ---- */
  await open(target);
  await fill(`^/branches/${fixture.branchName}`, 'revision', String(rConflict));
  await send({ kind: 'mergePreview' });
  assertNoErrorBanner('冲突预览');
  const conflictRow = rowOf('keep.txt');
  ctx.check(rowsOf().length === 1 && conflictRow !== undefined && conflictRow.cells.content === 'C', `冲突预览应只有 keep.txt 的冲突：${JSON.stringify(rowsOf().map((row) => row.cells))}`);
  ctx.check(footer().summary === '预计变更 1 处，预计冲突 1 处', `冲突预览的页脚摘要不符：${footer().summary}`);
  ctx.check(!fs.readdirSync(target).some((name) => name.startsWith('keep.txt.')), '预览阶段不应产生冲突辅助文件');
  ctx.step('文本冲突的预览只显示预计冲突，不产生辅助文件', footer().summary);

  ctx.window.clear();
  ctx.window.enqueue({ item: CONFIRM_BUTTON });
  await send({ kind: 'mergeConfirm' });
  assertNoErrorBanner('冲突合并执行');
  const conflictResult = kvOf('合并结果（以回读为准）');
  ctx.check(conflictResult['实际冲突数'] === '1', `实际发生冲突时结果区没有识别出冲突（退出码为 0）：${JSON.stringify(conflictResult)}`);
  const conflictStatusLines = statusSignature(target).split('\n');
  const conflictStatus = conflictStatusLines.find((line) => line === 'keep.txt' || line.startsWith('keep.txt ')) || '(没有 keep.txt 条目)';
  ctx.check(conflictStatus.includes('item="conflicted"'), `回读状态里 keep.txt 不是冲突：${conflictStatus}`);
  // 辅助文件按实际存在的文件识别，不按固定修订号推断。
  const artifacts = fs.readdirSync(target).filter((name) => name.startsWith('keep.txt.')).sort();
  ctx.check(artifacts.includes('keep.txt.working'), `缺少本地工作文件（实际：${artifacts.join('、')}）`);
  ctx.check(artifacts.filter((name) => name.startsWith('keep.txt.merge-')).length === 2, `冲突两侧的辅助文件不是各一份（实际：${artifacts.join('、')}）`);
  ctx.check(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8').includes('<<<<<<<'), '冲突文件内容没有冲突标记');
  ctx.check(actionIds().includes('openMergeConflicts') && (footer().secondary || []).some((item) => item.id === 'openMergeConflicts'), '有冲突时没有给出处理冲突入口');
  ctx.step('确认合并后实际冲突由回读识别，辅助文件与冲突标记落盘', `辅助文件=${artifacts.join('、')}；${footer().summary}`);

  await send({ kind: 'openMergeConflicts' });
  await ctx.panel.wait('conflicts', (s) => !!s && s.busy === false && (s.conflictList && s.conflictList.rows.length > 0), '冲突面板没有列出冲突');
  const conflictState = ctx.panel.state('conflicts');
  const badges = (conflictState.headerBadges || []).map((badge) => badge.text);
  for (const expected of [`合并来源 ${devUrl}`, `单修订 r${rConflict}`, `r${rConflict}`]) {
    ctx.check(badges.includes(expected), `冲突面板顶部缺少「${expected}」（实际：${badges.join('、')}）`);
  }
  const conflictRows = conflictState.conflictList.rows;
  ctx.check(conflictRows.length === 1 && conflictRows[0].path.endsWith('keep.txt') && conflictRows[0].kinds.includes('text'), `冲突面板的冲突集合不符：${JSON.stringify(conflictRows.map((row) => ({ path: row.path, kinds: row.kinds })))}`);
  ctx.step('冲突交接后冲突面板显示来源、方式、实际段与冲突节点', badges.join(' / '));

  /* ---- 目标副本有缺失子树时预览被拒绝 ---- */
  fs.rmSync(path.join(target, '中文 目录'), { recursive: true, force: true });
  await open(target);
  await fill(`^/branches/${fixture.branchName}`, 'revision', String(rDelete));
  await send({ kind: 'mergePreview' });
  const missingErrors = banners('error').map((banner) => banner.detail).join('\n');
  ctx.check(missingErrors.includes('E195016'), `缺失子树时预览没有以 E195016 拒绝：${missingErrors}`);
  // 预览失败保留上一次预览，且它对新范围仍是失效的：不能按失败的范围确认。
  ctx.check(primaryDisabledReason() === '目标、来源或范围已变化，请重新预览', `预览失败后确认按钮不应可用：${primaryDisabledReason()}`);
  ctx.step('目标副本有缺失子树时预览以 E195016 拒绝', missingErrors.split('\n').slice(-1)[0]);

  /* ---- 跨仓库来源与文件来源在预览前被面板拒绝 ---- */
  const otherRepo = path.join(root, 'other-repo');
  execFileSync('svnadmin', ['create', otherRepo]);
  const otherUrl = pathToFileURL(otherRepo).href;
  const otherImport = path.join(root, 'other-import');
  fs.mkdirSync(path.join(otherImport, 'trunk'), { recursive: true });
  fs.writeFileSync(path.join(otherImport, 'trunk', 'o.txt'), 'other\n');
  const imported = ctx.svn(['import', '--quiet', '-m', 'other repo', '--', otherImport, otherUrl]);
  ctx.check(imported.rc === 0, `导入另一个仓库失败：${imported.stderr}`);
  await fill(`${otherUrl}/trunk`, 'auto');
  await send({ kind: 'mergePreview' });
  const otherErrors = banners('error').map((banner) => banner.detail).join('\n');
  ctx.check(otherErrors.includes('来源属于另一个仓库'), `跨仓库来源没有被拒绝：${otherErrors}`);
  await fill('^/trunk/a.txt', 'auto');
  await send({ kind: 'mergePreview' });
  const fileErrors = banners('error').map((banner) => banner.detail).join('\n');
  ctx.check(fileErrors.includes('合并来源须是目录'), `文件来源没有被拒绝：${fileErrors}`);
  ctx.step('跨仓库来源与文件来源在预览阶段被拒绝', '来源属于另一个仓库；合并来源须是目录');

  /* ---- 目录名含 @ 的目标：预览与合并正常，路径相对目标目录 ---- */
  await open(targetAt);
  ctx.check(typeof state().targetLabel === 'string' && state().targetLabel.includes('tg@1'), `目标标签没有指向 tg@1：${state().targetLabel}`);
  await fill(`^/branches/${fixture.branchName}`, 'revision', String(rMixed));
  await send({ kind: 'mergePreview' });
  assertNoErrorBanner('含 @ 目标的预览');
  ctx.check(rowsOf().every((row) => row.cells.path.indexOf('@') !== 0 && !row.cells.path.startsWith('/')), `含 @ 目标的预览路径不符：${JSON.stringify(rowsOf().map((row) => row.cells.path))}`);
  ctx.window.clear();
  ctx.window.enqueue({ item: CONFIRM_BUTTON });
  await send({ kind: 'mergeConfirm' });
  assertNoErrorBanner('含 @ 目标的合并执行');
  ctx.check(fs.existsSync(path.join(targetAt, 'extra', 'u.txt')), '目录名含 @ 的目标合并后没有产生文件');
  ctx.check(!fs.existsSync(path.join(ctx.scratch, 'merge', 'tg')), '目录名含 @ 的目标合并时落到了少一个 @ 的目录');
  ctx.check(!fs.existsSync(path.join(ctx.scratch, 'merge', 'tg@1@')), '目录名含 @ 的目标合并时把 peg 转义符带进了目录名');
  ctx.check(propget(targetAt, 'svn:mergeinfo', '.') === `/branches/${fixture.branchName}:${rMixed}`, '目录名含 @ 的目标合并记录不符');
  ctx.step('目标目录名含 @ 时预览与合并正常，路径相对目标目录', `合并记录=${JSON.stringify(propget(targetAt, 'svn:mergeinfo', '.'))}`);

  /* ---- 无凭据缓存：预览、复核与执行的远端命令各弹补录，带可写账号重试后成功 ---- */
  // HTTPv2 受限仓库下隔离 HOME 没有凭据缓存：面板发起的每条远端命令都先认证
  // 失败、各弹一次补录——预览时读取来源节点一次、dry-run 一次，确认后复核的
  // dry-run 一次、执行一次，共 4 次。修订号全部动态读取，不依赖受限仓库已有的
  // 修订数。
  if (typeof ctx.urls.restricted !== 'string' || ctx.urls.restricted === ''
    || !ctx.accounts.rw.user || !ctx.accounts.rw.pass) {
    ctx.skip('无凭据缓存的合并预览与执行（HTTPv2）', '未提供 SVN_ANYWHERE_ACCEPTANCE_RESTRICTED 地址或可写账号环境变量');
  } else {
    const { urls, accounts } = ctx;
    /** 测试侧的远端调用显式带可写账号（ctx.svn 一律 --no-auth-cache，不写凭据缓存）。 */
    const asRW = (args) => [args[0], '--username', accounts.rw.user, '--password', accounts.rw.pass, ...args.slice(1)];
    const origin = urls.restricted.replace(/\/$/, '');
    const reachable = ctx.svn(asRW(['info', '--show-item', 'kind', '--', `${origin}/trunk`]));
    if (reachable.rc !== 0) {
      ctx.skip('无凭据缓存的合并预览与执行（HTTPv2）', `HTTP 夹具不可达：${reachable.stderr.trim()}`);
    } else {
      const MERGE_BRANCH = 'acc-merge-nocache';
      const MERGE_FILE = 'README.md';
      const branchUrl = `${origin}/branches/${MERGE_BRANCH}`;
      const COMMIT_MESSAGE = 'acceptance: merge without cached credentials';
      const simpleDir = path.join(ctx.isolatedHome, '.subversion', 'auth', 'svn.simple');
      /** 受限仓库 HTTP 认证域对应的明文缓存文件：认证域取自矩阵夹具的配置，文件名是其 md5。 */
      const cacheEntryOf = () => {
        const match = /^(https?|svn):\/\/([^:/]+):(\d+)\//.exec(origin);
        ctx.check(!!match, `无凭据缓存场景的地址无法解析出协议、主机与端口：${origin}`);
        return path.join(simpleDir, require('node:crypto').createHash('md5').update(`<${match[1]}://${match[2]}:${match[3]}> SVN Test`).digest('hex'));
      };
      /** 受限仓库的修订号：item 为 revision 时读到的是仓库当前修订（空 peg）。 */
      const revisionOf = (url, item) => {
        const out = ctx.svn(asRW(['info', '--show-item', item, '--', url]));
        ctx.check(out.rc === 0, `无凭据缓存场景：读取 ${url} 的 ${item} 失败：rc=${out.rc} stderr=${out.stderr.trim()}`);
        return Number(out.stdout.trim());
      };
      /** 测试侧删除临时分支（上一轮中断留下的残留与本次创建的都用它清掉；带锁节点要 force 才能删）。 */
      const removeBranch = (force) => ctx.svn(asRW(['delete', ...(force ? ['--force'] : []), '-m', 'cleanup acceptance branch', '--', branchUrl]));
      /** 按顺序排入 count 次补录的应答（每次补录 = 用户名框 + 密码框）。 */
      const enqueuePrompts = (count) => {
        for (let round = 0; round < count; round += 1) {
          ctx.window.enqueue({ text: accounts.rw.user }, { text: accounts.rw.pass });
        }
      };
      /** 一次补录先弹的用户名输入框说明（strings.auth.usernamePrompt）。 */
      const USERNAME_PROMPT = 'SVN 认证失败，请输入用户名';
      /**
       * 核对 calls 恰好由 count 次补录组成（每次补录是用户名框与密码框两个
       * showInputBox），返回各次补录用户名框的预填值。次数一律断言「恰好」：
       * 少弹说明该调用点没有走带补录的执行（无缓存时会直接认证失败）。
       */
      const checkPrompts = (what, count, calls) => {
        ctx.check(
          calls.length === count * 2 && calls.every((call) => call.method === 'showInputBox'),
          `${what}应恰好弹出 ${count} 次凭据补录（${count * 2} 次 showInputBox），实际 ${calls.length} 次：${ctx.window.describe().join('；')}`,
        );
        const values = [];
        for (let index = 0; index < calls.length; index += 2) {
          const usernameBox = calls[index].args[0];
          const passwordBox = calls[index + 1].args[0];
          ctx.check(
            !!usernameBox && usernameBox.prompt === USERNAME_PROMPT && usernameBox.password !== true,
            `${what}：第 ${index / 2 + 1} 次补录先弹出的不是用户名输入框：${JSON.stringify(usernameBox)}`,
          );
          ctx.check(
            !!passwordBox && passwordBox.password === true,
            `${what}：第 ${index / 2 + 1} 次补录随后弹出的不是密码输入框：${JSON.stringify(passwordBox)}`,
          );
          values.push(usernameBox.value);
        }
        return values;
      };

      // 夹具回到原状：上一轮验收中断时可能留下临时分支，按名字幂等清掉。
      if (ctx.svn(asRW(['info', '--show-item', 'kind', '--', branchUrl])).rc === 0) {
        const leftover = removeBranch(true);
        ctx.check(leftover.rc === 0, `无凭据缓存场景：清理上一轮留下的临时分支失败：${leftover.stderr.trim()}`);
      }
      // 隔离 HOME 里不预置凭据：同一认证域的明文缓存兜底删掉（配置已关闭凭据缓存）。
      fs.rmSync(cacheEntryOf(), { force: true });
      const sourceWc = path.join(root, 'wc-nocache-source');
      const targetNocache = path.join(root, 'wc-nocache-target');
      fs.rmSync(sourceWc, { recursive: true, force: true });
      fs.rmSync(targetNocache, { recursive: true, force: true });
      const created = ctx.svn(asRW(['cp', '-m', `create ${MERGE_BRANCH}`, '--', `${origin}/trunk`, branchUrl]));
      ctx.check(created.rc === 0, `无凭据缓存场景：从受限仓库 trunk 复制临时分支失败：rc=${created.rc} stderr=${created.stderr.trim()}`);
      let sourceLocked = false;
      try {
        const sourceCheckout = ctx.svn(asRW(['checkout', '--quiet', '--', branchUrl, sourceWc]));
        ctx.check(sourceCheckout.rc === 0, `无凭据缓存场景：检出临时分支失败：rc=${sourceCheckout.rc} stderr=${sourceCheckout.stderr.trim()}`);
        // README.md 若带 svn:needs-lock，未持锁时文件只读：先以可写账号加锁再修改。
        const needsLock = ctx.svn(['propget', 'svn:needs-lock', '--', MERGE_FILE], { cwd: sourceWc });
        sourceLocked = needsLock.rc === 0 && needsLock.stdout.trim() !== '';
        if (sourceLocked) {
          const taken = ctx.svn(asRW(['lock', '-m', COMMIT_MESSAGE, '--', MERGE_FILE]), { cwd: sourceWc });
          ctx.check(taken.rc === 0, `无凭据缓存场景：修改带 svn:needs-lock 的 ${MERGE_FILE} 前加锁失败：rc=${taken.rc} stderr=${taken.stderr.trim()}`);
        }
        const textBefore = fs.readFileSync(path.join(sourceWc, MERGE_FILE), 'utf8');
        const addedLine = `${textBefore.endsWith('\n') ? '' : '\n'}${COMMIT_MESSAGE}\n`;
        fs.appendFileSync(path.join(sourceWc, MERGE_FILE), addedLine);
        const committed = ctx.svn(asRW(['commit', '--quiet', '-m', COMMIT_MESSAGE, '--', MERGE_FILE]), { cwd: sourceWc });
        ctx.check(committed.rc === 0, `无凭据缓存场景：在临时分支上提交失败：rc=${committed.rc} stderr=${committed.stderr.trim()}`);
        const textAfter = fs.readFileSync(path.join(sourceWc, MERGE_FILE), 'utf8');
        ctx.check(textAfter === textBefore + addedLine, `无凭据缓存场景：提交后 ${MERGE_FILE} 的内容不是追加一行后的结果：${JSON.stringify(textAfter)}`);
        // 合并的是修改该文件的那个修订；来源 peg 是面板读到的仓库当前修订。
        const mergedRevision = revisionOf(`${branchUrl}/${MERGE_FILE}`, 'last-changed-revision');
        const sourcePeg = revisionOf(branchUrl, 'revision');
        const targetCheckout = ctx.svn(asRW(['checkout', '--quiet', '--', `${origin}/trunk`, targetNocache]));
        ctx.check(targetCheckout.rc === 0, `无凭据缓存场景：检出受限仓库 trunk 作为目标失败：rc=${targetCheckout.rc} stderr=${targetCheckout.stderr.trim()}`);
        ctx.check(fs.readFileSync(path.join(targetNocache, MERGE_FILE), 'utf8') === textBefore, `无凭据缓存场景：目标副本的 ${MERGE_FILE} 不是提交前的内容`);
        // 来源 URL 的期望值按目标副本读到的仓库根展开：面板把 `^/…` 展开到仓库
        // 报告的仓库根上，其写法可以与环境变量传入的地址不同。
        const rootOut = ctx.svn(['info', '--show-item', 'repos-root-url', '--', '.'], { cwd: targetNocache });
        ctx.check(rootOut.rc === 0 && rootOut.stdout.trim() !== '', `无凭据缓存场景：读取目标副本的仓库根失败：rc=${rootOut.rc} stderr=${rootOut.stderr.trim()}`);
        const expectedSourceUrl = `${rootOut.stdout.trim().replace(/\/$/, '')}/branches/${MERGE_BRANCH}`;

        /* ---- 预览：读取来源节点与 dry-run 各弹一次补录 ---- */
        await open(targetNocache, '无凭据缓存：合并面板没有为受限仓库的 trunk 副本完成加载');
        ctx.check(
          typeof state().targetLabel === 'string' && state().targetLabel.includes('wc-nocache-target'),
          `无凭据缓存场景：合并面板的目标不是 wc-nocache-target：${state().targetLabel}`,
        );
        const nocacheStatusBefore = statusSignature(targetNocache);
        const nocacheContentBefore = contentSignature(targetNocache);
        await fill(`^/branches/${MERGE_BRANCH}`, 'revision', String(mergedRevision));
        ctx.check(previewDisabledReason() === '', `无凭据缓存场景：单修订预览的按钮被禁用：${previewDisabledReason()}`);
        ctx.window.clear();
        enqueuePrompts(2);
        await send({ kind: 'mergePreview' });
        assertNoErrorBanner('无凭据缓存的预览');
        const previewCalls = ctx.window.calls;
        const previewValues = checkPrompts('无凭据缓存下的预览', 2, previewCalls.filter((call) => call.method === 'showInputBox'));
        ctx.check(
          previewCalls.length === 4,
          `无凭据缓存：预览除两次补录外不应有别的窗口交互（实际 ${previewCalls.length} 次）：${ctx.window.describe().join('；')}；面板 busy=${state().busy}`,
        );
        ctx.check(
          previewValues[1] === accounts.rw.user,
          `无凭据缓存：预览的第二次补录在第一次之后，用户名输入框应预填可写账号：${JSON.stringify(previewValues)}`,
        );
        const previewRow = rowOf(MERGE_FILE);
        ctx.check(
          previewRow !== undefined && previewRow.cells.content === 'U',
          `无凭据缓存：补录后的预览没有把 ${MERGE_FILE} 列为更新：${JSON.stringify(rowsOf().map((row) => row.cells))}；面板 busy=${state().busy}`,
        );
        const previewParams = kvOf('合并参数');
        ctx.check(
          previewParams['来源'] === expectedSourceUrl && previewParams['来源 peg'] === `r${sourcePeg}` && previewParams['方式与范围'] === `单修订 r${mergedRevision}`,
          `无凭据缓存：预览固定的合并参数不符：${JSON.stringify(previewParams)}`,
        );
        ctx.check(String(footer().summary).includes('预计冲突 0 处'), `无凭据缓存：预览的页脚摘要不符：${footer().summary}`);
        ctx.check(
          statusSignature(targetNocache) === nocacheStatusBefore && contentSignature(targetNocache) === nocacheContentBefore,
          '无凭据缓存：预览改动了工作副本（状态或内容前后不一致）',
        );
        ctx.check(propget(targetNocache, 'svn:mergeinfo', '.') === '', '无凭据缓存：预览后出现了合并记录');
        ctx.step('无凭据缓存：预览时读取来源节点与 dry-run 各弹出一次补录，补录后列出 README.md 且不改动工作副本', `${footer().summary}；来源 peg r${sourcePeg}`);

        /* ---- 确认：复核的 dry-run 与执行各弹一次补录 ---- */
        ctx.window.clear();
        ctx.window.enqueue({ item: CONFIRM_BUTTON });
        enqueuePrompts(2);
        await send({ kind: 'mergeConfirm' });
        ctx.check(state().busy === false, '无凭据缓存：合并执行后面板仍处于忙碌');
        assertNoErrorBanner('无凭据缓存的合并执行');
        const confirmCalls = ctx.window.calls;
        ctx.check(
          JSON.stringify(confirmCalls.map((call) => call.method)) === JSON.stringify(['showWarningMessage', 'showInputBox', 'showInputBox', 'showInputBox', 'showInputBox']),
          `无凭据缓存：确认后应恰好弹出一次模态确认与两次凭据补录（复核的 dry-run、执行），实际交互：${ctx.window.describe().join('；')}；面板 busy=${state().busy}`,
        );
        const confirmMessage = String(confirmCalls[0].args[0]);
        ctx.check(
          confirmMessage.includes(expectedSourceUrl) && confirmMessage.includes(targetNocache) && confirmMessage.includes(`单修订 r${mergedRevision}`),
          `无凭据缓存：确认框正文缺少来源、目标或方式：${JSON.stringify(confirmMessage)}`,
        );
        ctx.check(!!confirmCalls[0].args[1] && confirmCalls[0].args[1].modal === true, '无凭据缓存：合并确认不是模态框');
        const confirmValues = checkPrompts('无凭据缓存下的合并执行', 2, confirmCalls.slice(1));
        ctx.check(
          confirmValues.every((value) => value === accounts.rw.user),
          `无凭据缓存：复核与执行的两次补录，用户名输入框应全部预填可写账号：${JSON.stringify(confirmValues)}`,
        );
        const nocacheMergeinfo = propget(targetNocache, 'svn:mergeinfo', '.');
        const nocacheResult = kvOf('合并结果（以回读为准）');
        ctx.check(
          fs.readFileSync(path.join(targetNocache, MERGE_FILE), 'utf8') === textAfter,
          `无凭据缓存：合并后 ${MERGE_FILE} 的内容与来源提交后的内容不一致`,
        );
        ctx.check(nocacheMergeinfo === `/branches/${MERGE_BRANCH}:${mergedRevision}`, `无凭据缓存：合并记录不符：${JSON.stringify(nocacheMergeinfo)}`);
        ctx.check(
          nocacheResult['实际冲突数'] === '0' && nocacheResult['实际 svn:mergeinfo'] === mergeinfoText(targetNocache)
            && nocacheResult['实际执行段'] === `正向合并 r${mergedRevision} → .`,
          `无凭据缓存：结果区与回读不一致：${JSON.stringify(nocacheResult)}；回读=${JSON.stringify(mergeinfoText(targetNocache))}`,
        );
        ctx.check(state().writeLocked !== true, '无凭据缓存：合并后同副本的写入口没有恢复');
        await assertNoRecords('无凭据缓存的合并后');
        ctx.step('无凭据缓存：确认后复核的 dry-run 与执行各弹出一次补录，合并成功，文件内容与合并记录与回读一致', JSON.stringify(nocacheResult));
        ctx.step('无凭据缓存：合并面板全程补录 4 次（预览 2、复核 1、执行 1），操作记录无残留', `单修订 r${mergedRevision}；交互=${confirmCalls.map((call) => call.method).join(' → ')}`);
      } finally {
        // 临时分支由测试侧删掉，受限仓库回到原状。
        const removed = removeBranch(sourceLocked);
        ctx.check(removed.rc === 0, `无凭据缓存场景：收尾删除临时分支失败：${removed.stderr.trim()}`);
      }
    }
  }

  /* ---- 全程无残留操作记录 ---- */
  await assertNoRecords('合并领域检查结束时');
  ctx.step('合并写入全部按完成结算，操作记录无残留', 'loadAllRecords 为空');
};
